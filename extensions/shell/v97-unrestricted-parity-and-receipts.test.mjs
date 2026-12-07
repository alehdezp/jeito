import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { EvidenceStore, computeChildFramesHostReceipt, computeSubagentHostReceipt, formatHostReceiptFooter, hasExplicitSelfEvalOrDoubts } from "./codemode-evidence.ts";
import { buildFailureFooter, expandCodemodePatch } from "./codemode-patch.ts";
import { digestSession, extractSessionErrors, peekSession, readSessionTurns, xraySession } from "./codemode-sessions.ts";
import { buildCodemodeHeader, buildCodemodeTextbook } from "./codemode-textbook.ts";
import registerShellExtension from "./index.ts";
import { ShellSession } from "./shell-session.ts";
import { formatPingReceipt } from "./template-pipe.ts";
import { V8FramesBridge } from "./v8-frames-bridge.ts";
import { runVerifyPerturb } from "./v8-fuzz-and-perturb.ts";
import { V8ReplClient } from "./v8-repl-client.ts";
import { shape } from "./v8-tool-decorators.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeNativeCodemode() {
  return {
    name: "codemode",
    description: "Run JS",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    async execute(_id, _params) {
      return { content: [{ type: "text", text: "native-noop" }], details: {} };
    },
  };
}

function makeAdapterHarness(t, opts = {}) {
  const work = opts.work ?? makeTempDir("jeito-v97-work-");
  const sessionDir = makeTempDir("jeito-v97-sess-");
  const sessionKey = `v97_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const session = new ShellSession({ appendEntry() {} }, { root: sessionDir, binary: "/bin/sh" });
  const frames = new EvidenceStore(sessionKey, sessionDir, { cwd: work });
  registerShellBridgeOps({
    session,
    fallbackSessionKey: sessionKey,
    getActiveTools: opts.readOnly ? () => [{ name: "read" }, { name: "grep" }, { name: "refs" }, { name: "codemode" }] : undefined,
  });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, {
    sessionKey,
    defaultInterpreter: opts.defaultInterpreter ?? "v8",
    getActiveTools: opts.readOnly ? () => [{ name: "read" }, { name: "grep" }, { name: "refs" }, { name: "codemode" }] : undefined,
  });
  t.after(async () => {
    try { frames.close(); } catch {}
    try { await session.dispose(); } catch {}
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  const makeCtx = (toolCallId = `tc-${Date.now()}`) => ({
    cwd: work,
    toolCallId,
    readOnly: Boolean(opts.readOnly),
    sessionManager: { getSessionId: () => sessionKey },
    retainToolCalls() {
      const ac = new AbortController();
      return { signal: ac.signal, release() {}, collectUnreported() { return {}; } };
    },
    async executeTool(name, args) {
      if (name === "read") {
        const rawPath = String(args?.path ?? "");
        const bare = rawPath.split(/[:?#]/, 1)[0];
        if (typeof opts.mockRead === "function") {
          const mocked = opts.mockRead(rawPath, bare);
          if (mocked) return mocked;
        }
        const abs = bare.startsWith("/") ? bare : join(work, bare);
        if (!existsSync(abs)) {
          return { isError: true, result: { isError: true, content: [{ type: "text", text: `file not found: ${rawPath}` }], structuredContent: { ok: false, status: "error", path: rawPath, error: `file not found: ${rawPath}` } } };
        }
        const { readFileSync } = await import("node:fs");
        const content = readFileSync(abs, "utf8");
        return {
          isError: false,
          result: {
            isError: false,
            content: [{ type: "text", text: content }],
            structuredContent: { ok: true, status: "shown", path: bare, hash: "AABBCCDD", text: content, rawText: content, complete: true },
          },
        };
      }
      if (name === "web_fetch" && typeof opts.mockWebFetch === "function") {
        return opts.mockWebFetch(args);
      }
      if (name === "bash") {
        const cmd = String(args?.command ?? "");
        const res = await session.executeBash(cmd, { cwd: args?.cwd || work });
        return { isError: Boolean(res?.isError), result: res };
      }
      if (name === "git_status_mock") {
        return { isError: false, result: { isError: false, content: [{ type: "text", text: "{}" }], structuredContent: { modified: [{ path: "a.ts" }] } } };
      }
      return { isError: true, result: { isError: true, content: [{ type: "text", text: `Unknown mock tool: ${name}` }] } };
    },
  });

  return { work, sessionDir, sessionKey, session, frames, adapter, makeCtx };
}

function extractText(res) {
  return (res?.content ?? []).filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
}

// ============================================================================
// 1. Unrestricted /tmp & External Readable Paths + .jsonl .json()/.jsonl() + sessions.*
// ============================================================================

test("1. Read-only V8 REPL unblocks /tmp node:fs reads, .sql(), fs.exists/stat, .jsonl .json()/.jsonl(), while blocking writes & secrets", async (t) => {
  const work = makeTempDir("jeito-v97-ro-work-");
  const extDir = makeTempDir("jeito-v97-ro-ext-");
  t.after(() => {
    rmSync(extDir, { recursive: true, force: true });
  });

  const extJsonl = join(extDir, "events.jsonl");
  writeFileSync(
    extJsonl,
    [
      JSON.stringify({ id: "e1", status: "ok", ms: 12 }),
      JSON.stringify({ id: "e2", status: "error", ms: 420 }),
      JSON.stringify({ id: "e3", status: "error", ms: 910 }),
    ].join("\n") + "\n",
    "utf8",
  );
  writeFileSync(join(work, ".env"), "API_KEY=super_secret_token_999\n", "utf8");

  // Mock read() returning ShapeDigest prose (starting with `/`) for .jsonl to test automatic raw-file fallback!
  const h = makeAdapterHarness(t, {
    work,
    readOnly: true,
    mockRead: (rawPath, bare) => {
      if (bare === extJsonl) {
        const digestText = `${extJsonl} (ShapeDigest v2: 3 rows, keys: id, status, ms)`;
        return {
          isError: false,
          result: {
            isError: false,
            content: [{ type: "text", text: digestText }],
            structuredContent: {
              ok: true,
              status: "shown",
              path: extJsonl,
              text: digestText,
              rawText: digestText,
              complete: true,
            },
          },
        };
      }
      return undefined;
    },
  });

  // 1a. Read-only V8 REPL: node:fs read on /tmp, fs.exists/stat on /tmp, .sql() on /tmp JSONL, .json() & .jsonl() on ShapeDigest JSONL
  const res = await h.adapter.execute(
    "v97-ro-1",
    {
      code: [
        'import { readFileSync, writeFileSync } from "node:fs";',
        `const extPath = ${JSON.stringify(extJsonl)};`,
        "const rawDirect = readFileSync(extPath, 'utf8').trim().split('\\n').length;",
        "const existsExt = await fs.exists(extPath);",
        "const statExt = await fs.stat(extPath);",
        "const doc = await read(extPath);",
        "const rowsJson = doc.json();",
        "const rowsJsonl = doc.jsonl();",
        "const sqlRows = doc.sql(\"SELECT id, ms FROM t WHERE status = 'error' ORDER BY ms DESC\");",
        "let writeBlocked = false;",
        "try { writeFileSync(extPath + '.evil', 'x'); } catch (e) { writeBlocked = /blocked|read-only/i.test(String(e)); }",
        "let secretBlocked = false;",
        "try { readFileSync('.env', 'utf8'); } catch (e) { secretBlocked = /secret|blocked/i.test(String(e)); }",
        "return { rawDirect, existsExt, statFile: statExt.isFile, statSize: statExt.size, jsonLen: rowsJson.length, jsonlLen: rowsJsonl.length, topErrId: sqlRows[0]?.id, writeBlocked, secretBlocked };",
      ].join("\n"),
    },
    undefined,
    undefined,
    h.makeCtx("tc-ro-1"),
  );
  assert.equal(res.isError, false, `Expected read-only V8 REPL to succeed on /tmp:\n${extractText(res)}`);
  const out = JSON.parse(res.content[0].text);
  assert.equal(out.rawDirect, 3);
  assert.equal(out.existsExt, true, "fs.exists('/tmp/...') must truthfully return true in read-only mode");
  assert.equal(out.statFile, true);
  assert.ok(out.statSize > 20);
  assert.equal(out.jsonLen, 3, "(await read('x.jsonl')).json() must parse JSONL rows even when read() returned ShapeDigest prose");
  assert.equal(out.jsonlLen, 3, "(await read('x.jsonl')).jsonl() must parse JSONL rows");
  assert.equal(out.topErrId, "e3", "(await read('/tmp/x.jsonl')).sql() must query real JSONL rows");
  assert.equal(out.writeBlocked, true, "read-only V8 REPL must still block node:fs writes");
  assert.equal(out.secretBlocked, true, "read-only V8 REPL must still block .env reads");
});

test("2. sessions.{digest,errors,turns,peek,xray} work on /tmp .jsonl transcripts with >64KB lines while blocking secrets", async (t) => {
  const extDir = makeTempDir("jeito-v97-sess-ext-");
  t.after(() => rmSync(extDir, { recursive: true, force: true }));

  const bigTranscript = join(extDir, "oversized-run.jsonl");
  const bigPayload = "X".repeat(75_000);
  const lines = [
    JSON.stringify({ type: "session", id: "ext-sess-97", cwd: "/tmp/demo", timestamp: "2026-12-07T10:00:00Z" }),
    JSON.stringify({ type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-07T10:00:01Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: `Wait, this edge case might fail on empty payloads. ${bigPayload}` },
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "npm test" } },
          { type: "text", text: "Running verification now." },
        ],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-07T10:00:02Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        isError: true,
        details: { exitCode: 1 },
        content: [{ type: "text", text: `EXIT 1: AssertionError boom\n[guidepin reminder: check edge cases]\n${bigPayload}` }],
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-12-07T10:00:03Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Completed the task cleanly." }],
      },
    }),
  ];
  writeFileSync(bigTranscript, lines.join("\n") + "\n", "utf8");
  writeFileSync(join(extDir, ".env"), "SECRET=123\n", "utf8");
  writeFileSync(join(extDir, "auth.json"), '{"token":"abc"}\n', "utf8");

  const dig = digestSession(bigTranscript);
  assert.equal(dig.ok, true);
  assert.equal(dig.id, "ext-sess-97");
  assert.equal(dig.errorCount, 1);

  const errs = extractSessionErrors(bigTranscript);
  assert.equal(errs.totalErrors, 1);

  const turns = readSessionTurns(bigTranscript, { includeThinking: true });
  assert.equal(turns.ok, true);
  const t1 = turns.turns[0];
  assert.equal(t1.turn, 1);
  assert.match(t1.thinking, /Wait, this edge case might fail/);
  assert.equal(t1.toolCalls?.length, 1);
  assert.equal(t1.toolErrors?.length, 1, "assistant turn must aggregate associated toolErrors");
  assert.ok(t1.hookInjections?.some((h) => h.includes("[guidepin reminder")), "must extract hookInjections");
  assert.match(t1.finalText, /Running verification now/);

  const xray = xraySession(bigTranscript);
  assert.equal(xray.ok, true);
  assert.equal(xray.turns[0].turn, 1);
  assert.match(xray.turns[0].thinking, /Wait, this edge case might fail/);
  assert.equal(xray.turns[0].toolCalls?.length, 1);
  assert.equal(xray.turns[0].toolErrors.length, 1);
  assert.ok(xray.turns[0].hookInjections.some((h) => h.includes("[guidepin reminder")));
  assert.match(xray.turns[0].finalText, /Running verification now/);

  // peekSession must widen past 64KB tail when individual lines exceed 64KB
  const peeked = peekSession(bigTranscript);
  assert.equal(peeked.ok, true);
  assert.ok(peeked.turns >= 1, `peekSession must parse >64KB JSONL lines (got turns=${peeked.turns})`);

  // Secret files still refused!
  assert.throws(() => digestSession(join(extDir, ".env")), /Refused secret|outside allowed sessions/i);
  assert.throws(() => digestSession(join(extDir, "auth.json")), /Refused secret|outside allowed sessions/i);
});

// ============================================================================
// 2. V8 text() + shape() + CST Cross-Realm assert.deepEqual + Node Parity
// ============================================================================

test("3. V8 REPL exposes text() & shape(), CST .data/.toJSON()/.get() pass strict assert.deepEqual, and interpreter:'node' has full decorator + fc/Decimal/shape parity", async (t) => {
  const work = makeTempDir("jeito-v97-parity-");
  const tsconfigPath = join(work, "tsconfig.json");
  writeFileSync(
    tsconfigPath,
    [
      "{",
      "  // keep comment",
      '  "compilerOptions": {',
      '    "paths": { "@shared/*": ["./shared/*"] }',
      "  }",
      "}",
    ].join("\n") + "\n",
    "utf8",
  );
  const htmlPath = join(work, "page.html");
  writeFileSync(
    htmlPath,
    '<!doctype html><html><body><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Pro</td><td>$20</td></tr></table><script type="application/ld+json">{"@type":"Product","name":"Jeito"}</script><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"tier":"pro"}}}</script></body></html>',
    "utf8",
  );
  const jsonlPath = join(work, "metrics.jsonl");
  writeFileSync(jsonlPath, '{"id":"m1","val":10}\n{"id":"m2","val":25}\n', "utf8");

  const h = makeAdapterHarness(t, { work });

  // 3a. V8 REPL: text(), shape(), CST cross-realm assert.deepEqual, and .hydration()
  const v8Res = await h.adapter.execute(
    "v97-v8-parity",
    {
      code: [
        'text("hello-from-text");',
        'const cfg = (await read("tsconfig.json")).jsonc();',
        'assert.deepEqual(cfg.data.compilerOptions.paths["@shared/*"], ["./shared/*"]);',
        'assert.deepEqual(cfg.toJSON().compilerOptions.paths["@shared/*"], ["./shared/*"]);',
        'assert.deepEqual(cfg.get("compilerOptions.paths.@shared/*"), ["./shared/*"]);',
        'const page = await read("page.html");',
        'const hyd = page.hydration();',
        'const sk = shape({ benchmarks: Array.from({ length: 533 }, (_, i) => ({ id: "b" + i, rows: i + 1 })) });',
        'return { tier: hyd.__NEXT_DATA__.props.pageProps.tier, skLines: sk.split("\\n").length, sk };',
      ].join("\n"),
    },
    undefined,
    undefined,
    h.makeCtx("tc-v8-parity"),
  );
  assert.equal(v8Res.isError, false, `V8 parity failed:\n${extractText(v8Res)}`);
  const v8Text = extractText(v8Res);
  assert.match(v8Text, /hello-from-text/, "V8 REPL must emit text() output");
  assert.match(v8Text, /Array\(533\)<\{ id: string, rows: number \}>/, "shape() must format compact recursive Array(N)<{...}> skeleton");
  assert.match(v8Text, /"tier": "pro"/, ".hydration() must extract __NEXT_DATA__ payload");

  // 3b. interpreter: "node" full parity: .json()/.jsonl()/.jsonc()/.sql()/.tables()/.jsonLd()/.hydration() + fc + Decimal + shape
  const nodeRes = await h.adapter.execute(
    "v97-node-parity",
    {
      interpreter: "node",
      code: [
        'const cfg = (await read("tsconfig.json")).jsonc();',
        'const jl = (await read("metrics.jsonl")).jsonl();',
        'const sqlOut = (await read("metrics.jsonl")).sql("SELECT SUM(val) AS total FROM t");',
        'const page = await read("page.html");',
        'const decSum = new Decimal("0.1").plus("0.2").toString();',
        'const fcOk = typeof fc.integer === "function";',
        'const sk = shape({ items: [{ id: "a", count: 3 }] });',
        'return {',
        '  paths: cfg.toJSON().compilerOptions.paths["@shared/*"],',
        '  jlCount: jl.length,',
        '  sqlTotal: sqlOut[0].total,',
        '  tablePlan: page.tables()[0].objects[0].Plan,',
        '  ldName: page.jsonLd()[0].name,',
        '  hydTier: page.hydration().__NEXT_DATA__.props.pageProps.tier,',
        '  decSum,',
        '  fcOk,',
        '  sk,',
        '};',
      ].join("\n"),
    },
    undefined,
    undefined,
    h.makeCtx("tc-node-parity"),
  );
  assert.equal(nodeRes.isError, false, `Node parity failed:\n${extractText(nodeRes)}`);
  const nodeOut = JSON.parse(nodeRes.content[0].text);
  assert.deepEqual(nodeOut.paths, ["./shared/*"]);
  assert.equal(nodeOut.jlCount, 2);
  assert.equal(nodeOut.sqlTotal, 35);
  assert.equal(nodeOut.tablePlan, "Pro");
  assert.equal(nodeOut.ldName, "Jeito");
  assert.equal(nodeOut.hydTier, "pro");
  assert.equal(nodeOut.decSum, "0.3");
  assert.equal(nodeOut.fcOk, true);
  assert.match(nodeOut.sk, /Array\(1\)<\{ id: string, count: number \}>/);

  // 3c. shape() strictly respects <= 30 lines default cap on wide nested API objects
  const wideObj = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`field_${i}`, { nested: i, label: `v${i}` }]));
  const wideShape = shape(wideObj);
  assert.ok(wideShape.split("\n").length <= 30, `shape() must stay <= 30 lines, got ${wideShape.split("\n").length}`);
});

// ============================================================================
// 3. Turn-Boundary Snapshot Isolation on `last.<tool>`
// ============================================================================

test("4. last.<tool> pins to pre-turn frame when a parallel sibling tool writes mid-turn, emitting 1-line note", async (t) => {
  const work = makeTempDir("jeito-v97-last-");
  const stateHome = makeTempDir("jeito-v97-last-home-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  const store = new EvidenceStore(`v97-last-${Date.now()}`, stateHome, { cwd: work });
  t.after(() => store.close());

  // Turn 1: web_fetch records page A
  const t1Frame = store.record({
    kind: "tool",
    tool: "web_fetch",
    trust: "untrusted_web",
    payload: "Page A body",
    structuredJson: { status: "ok", pages: [{ url: "https://example.test/a", title: "Turn-1 Page A" }] },
  });

  // Turn 2 starts -> mark turn boundary BEFORE parallel sibling web_fetch(B) finishes
  const boundaryRowId = store.markTurnBoundary();
  assert.ok(boundaryRowId >= 1);

  // Parallel sibling in Turn 2 finishes first and writes page B!
  const t2SiblingFrame = store.record({
    kind: "tool",
    tool: "web_fetch",
    trust: "untrusted_web",
    payload: "Page B body",
    structuredJson: { status: "ok", pages: [{ url: "https://example.test/b", title: "Turn-2 Sibling Page B" }] },
  });

  const notices = [];
  const bridge = new V8FramesBridge({
    dbPath: store.dbPath,
    getCwd: () => work,
    onStaleNotice: (n) => notices.push(n),
  });
  t.after(() => bridge.close());

  bridge.beginEvalSnapshot(store.getTurnBoundaryRowId());
  const lastProxy = bridge.buildLastGlobal();
  const pinned = lastProxy.web_fetch;
  assert.equal(pinned.pages[0].title, "Turn-1 Page A", "last.web_fetch must stay pinned to Turn 1's pre-turn frame");
  assert.equal(notices.length, 1);
  assert.match(notices[0], new RegExp(`last\\.web_fetch pinned to pre-turn frame ${t1Frame.canonicalId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(notices[0], new RegExp(`in-turn parallel sibling ${t2SiblingFrame.canonicalId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

  // Meanwhile, a tool called INSIDE the same cell advances last.<tool> normally
  bridge.markInCellToolCompleted("web_fetch");
  const afterInCell = lastProxy.web_fetch;
  assert.equal(afterInCell.pages[0].title, "Turn-2 Sibling Page B");
});

// ============================================================================
// 4. Error Diagnostics: Non-Promise TypeError Silence, verify.perturb 0/0,
//    // @patch Excerpt & Unhandled Non-Zero sh() Excerpt
// ============================================================================

test("5. Non-Promise TypeError suppresses bogus Promise hint; verify.perturb reports 0/0 reopen honestly; // @patch & non-zero sh() attach numbered 1..K cell source", async (t) => {
  const work = makeTempDir("jeito-v97-diag-");
  writeFileSync(join(work, "pure.ts"), "export function add(a: number, b: number) { return a + b; }\n", "utf8");
  const h = makeAdapterHarness(t, { work });

  // 5a. Awaited git.status() / object array `.filter(f => f.startsWith(...))` MUST NOT trigger unawaited Promise hint!
  const nonPromiseRes = await h.adapter.execute(
    "v97-nonpromise",
    {
      code: [
        'const status = await git.status();',
        'const items = [{ path: "a.ts" }];',
        'return items.filter((f) => f.startsWith("a"));',
      ].join("\n"),
    },
    undefined,
    undefined,
    h.makeCtx("tc-nonpromise"),
  );
  assert.equal(nonPromiseRes.isError, true);
  const nonPromiseTxt = extractText(nonPromiseRes);
  assert.doesNotMatch(nonPromiseTxt, /Hint: receiver is an unawaited Promise/, `Must NOT emit bogus Promise hint:\n${nonPromiseTxt}`);

  // 5b. Unawaited async call STILL emits the helpful Promise hint
  const realPromiseRes = await h.adapter.execute(
    "v97-realpromise",
    {
      code: 'const s = git.status(); return s.filter((x) => x);',
    },
    undefined,
    undefined,
    h.makeCtx("tc-realpromise"),
  );
  assert.equal(realPromiseRes.isError, true);
  assert.match(extractText(realPromiseRes), /Hint: receiver is an unawaited Promise/);

  // 5c. verify.perturb 0/0 reopen reports "reopen: 0 targets matched (skipped)" (NOT [CLEAN] reopen:0/0)
  const pert = await runVerifyPerturb({ cwd: work, files: ["pure.ts"], sweeps: ["reopen"] });
  assert.match(pert.summary, /reopen: 0 targets matched \(skipped\)/);
  assert.doesNotMatch(pert.summary, /\[verify\.perturb CLEAN.*reopen:0\/0/);

  // 5d. buildFailureFooter omits bogus REPLACE 1: when no user line number exists
  const footerNoLine = buildFailureFooter("cm-9", "const a = 1;\nconst b = 2;", "Opaque runtime failure without line");
  assert.doesNotMatch(footerNoLine, /REPLACE 1:/);
  assert.match(footerNoLine, /REPLACE MATCH:/);

  // 5e. // @patch failure attaches numbered 1..K cell source excerpt
  const cellSrc = "const a = 1;\nconst b = 2;\nreturn a + b;";
  assert.throws(
    () => expandCodemodePatch("// @patch cm-1\nBOGUS DIRECTIVE", () => cellSrc),
    /1: const a = 1;\n2: const b = 2;\n3: return a \+ b;/,
  );

  // 5f. Unhandled non-zero sh() result attaches numbered 1..K cell source excerpt for // @patch
  const shFailRes = await h.adapter.execute(
    "v97-sh-nonzero",
    {
      code: [
        'const r = await sh("exit 7");',
        "return { exitCode: r.exitCode };",
      ].join("\n"),
    },
    undefined,
    undefined,
    h.makeCtx("tc-sh-nonzero"),
  );
  assert.equal(shFailRes.isError, false);
  const shFailTxt = extractText(shFailRes);
  assert.match(shFailTxt, /non-zero shell exit \(7:/);
  assert.match(shFailTxt, /1: const r = await sh\("exit 7"\);/);
  assert.match(shFailTxt, /2: return \{ exitCode: r\.exitCode \};/);

  // 5g. Textbook & header include shape() + live fetch(url) + shape(api) card without dropping triggers
  assert.match(buildCodemodeHeader("cards"), /`shape\(\)`/);
  const tb = buildCodemodeTextbook("cards", { egoActive: true });
  assert.match(tb, /const api = await \(await fetch\(url\)\)\.json\(\); return shape\(api\);/);
});

// ============================================================================
// 5. Un-Smoothed Subagent Coverage & Self-Evaluation Host Receipts
// ============================================================================

test("6. Subagent Host Receipts show filesRead/diffs/toolErrors and flag toolErrors>0 or missing self-eval (>1.5KB) instead of '| ok]'", async (t) => {
  const work = makeTempDir("jeito-v97-receipt-");
  const stateHome = makeTempDir("jeito-v97-receipt-home-");
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  // 6a. Child FrameStore coverage (`computeChildFramesHostReceipt`) tracks filesRead, diffs, toolErrors
  const parentStore = new EvidenceStore(`parent-${Date.now()}`, stateHome, { cwd: work });
  const childStore = new EvidenceStore(`child-${Date.now()}`, stateHome, { cwd: work, parentSessionId: parentStore.sessionKey });
  t.after(() => {
    parentStore.close();
    childStore.close();
  });
  childStore.record({ kind: "tool", tool: "read", trust: "tool", payload: "[src/a.ts#11111111]\n1: const a = 1;" });
  childStore.record({ kind: "tool", tool: "read", trust: "tool", payload: "[src/b.ts#22222222]\n1: const b = 2;" });
  childStore.record({ kind: "tool", tool: "diff", trust: "tool", payload: "diff --git a/src/a.ts b/src/a.ts" });
  childStore.record({ kind: "tool", tool: "bash", trust: "tool", payload: "EXIT 1: fail", isError: true });

  const childReceipt = computeChildFramesHostReceipt(parentStore, { childSessionId: childStore.sessionKey });
  assert.ok(childReceipt);
  assert.equal(childReceipt.filesRead, 2);
  assert.equal(childReceipt.diffs, 1);
  assert.equal(childReceipt.toolErrors, 1);

  const meta = { canonicalId: "sa:worker#1", slug: "worker", blobPath: join(work, "worker.md"), bytes: 2200 };
  const glossyReport = "Everything went smoothly and all checks look great!\n" + "Detailed victory summary paragraph.\n".repeat(60);
  assert.equal(hasExplicitSelfEvalOrDoubts(glossyReport), false);

  // Glossy >1.5KB report with toolErrors=1 -> MUST NOT emit `| ok]`, MUST show coverage + warning banner!
  const glossyFooter = formatHostReceiptFooter(childReceipt, meta, { reportText: glossyReport });
  assert.match(glossyFooter, /filesRead=2 \| diffs=1 \| toolErrors=1/);
  assert.doesNotMatch(glossyFooter, /\| ok\]/);
  assert.match(glossyFooter, /\[⚠ toolErrors=1 \| self-eval or doubts missing — verify raw claims \/ resume child before trusting\]/);

  // Ping receipt ALSO flags toolErrors>0 / missing self-eval instead of rubber-stamping done
  const nonBashErrReceipt = { ...childReceipt, nonZeroBashExits: [], toolErrors: 1 };
  const pingWarn = formatPingReceipt({
    slug: "worker",
    meta,
    reportBytes: Buffer.byteLength(glossyReport, "utf8"),
    receipt: nonBashErrReceipt,
    reportText: glossyReport,
  });
  assert.match(pingWarn, /filesRead=2 \| diffs=1 \| toolErrors=1/);
  assert.match(pingWarn, /\[⚠ toolErrors=1 \| self-eval or doubts missing — verify raw claims \/ resume child before trusting\]/);
  assert.doesNotMatch(pingWarn, /\| ok\]/);
  // Bash failure ping still escalates as ✗ FAILED with coverage telemetry
  const pingFail = formatPingReceipt({
    slug: "worker",
    meta,
    reportBytes: Buffer.byteLength(glossyReport, "utf8"),
    receipt: childReceipt,
    reportText: glossyReport,
  });
  assert.match(pingFail, /✗ FAILED/);
  assert.match(pingFail, /filesRead=2 \| diffs=1 \| toolErrors=1/);

  // Clean report WITH explicit Self-Honest section & 0 toolErrors -> cleanly emits `| ok]`!
  const candidReport = glossyReport + "\n## Self-Honest Execution & Open Doubts\n- Did not test Windows symlinks.\n";
  assert.equal(hasExplicitSelfEvalOrDoubts(candidReport), true);
  const cleanReceipt = { ...childReceipt, toolErrors: 0, nonZeroBashExits: [] };
  const candidFooter = formatHostReceiptFooter(cleanReceipt, meta, { reportText: candidReport });
  assert.match(candidFooter, /filesRead=2 \| diffs=1 \| toolErrors=0/);
  assert.match(candidFooter, /\| ok\]/);
  assert.doesNotMatch(candidFooter, /\[⚠/);

  // 6b. End-to-end Herdr `message_end` subagent_result via extensions/shell/index.ts with child sessionFile
  const childSessionFile = join(work, "child-run.jsonl");
  writeFileSync(
    childSessionFile,
    [
      JSON.stringify({ type: "session", id: "herdr-child-1", cwd: work }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/x.ts" } }, { type: "toolCall", id: "d1", name: "diff", arguments: {} }] } }),
      JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "r1", toolName: "read", isError: false, content: [{ type: "text", text: "[src/x.ts#12345678]\n1: ok" }] } }),
      JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "d1", toolName: "diff", isError: true, content: [{ type: "text", text: "Error: diff failed" }] } }),
    ].join("\n") + "\n",
    "utf8",
  );
  const herdrComputed = computeSubagentHostReceipt(childSessionFile, glossyReport, work, { sessionsDir: work });
  assert.equal(herdrComputed.receipt.filesRead, 1);
  assert.equal(herdrComputed.receipt.diffs, 1);
  assert.equal(herdrComputed.receipt.toolErrors, 1);

  const handlers = new Map();
  const fakePi = {
    on(evt, fn) { handlers.set(evt, fn); },
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    registerFlag() {},
    getFlag() { return undefined; },
    appendEntry() {},
  };
  registerShellExtension(fakePi, { sessionsDir: work });
  const onMessageEnd = handlers.get("message_end");
  const subMsg = {
    role: "custom",
    customType: "subagent_result",
    content: glossyReport.slice(0, 2200), // > 1.5KB, < 3.5KB (non-folded path!)
    details: { name: "scout-glossy", sessionFile: childSessionFile },
  };
  await onMessageEnd({ message: subMsg }, { cwd: work, sessionManager: { getSessionId: () => `host-${Date.now()}` } });
  assert.doesNotMatch(subMsg.content, /\| ok\]/, "Non-folded >1.5KB report with missing self-eval must NOT rubber-stamp | ok]");
  assert.match(subMsg.content, /filesRead=1 \| diffs=1 \| toolErrors=1/);
  assert.match(subMsg.content, /\[⚠ toolErrors=1 \| self-eval or doubts missing — verify raw claims \/ resume child before trusting\]/);
});
