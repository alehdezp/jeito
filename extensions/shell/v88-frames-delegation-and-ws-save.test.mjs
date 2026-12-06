import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import shellExtension from "./index.ts";
import { createCodemodeAdapter, getCodemodeBridge, injectCodemodePrelude, registerShellBridgeOps, resolveBridgeHandler } from "./codemode-adapter.ts";
import {
  EvidenceStore,
  closeEvidenceStore,
  formatFoldedSubagentEnvelope,
  getEvidenceStore,
  parseMarkdownSectionAndTableIndex,
  queryEvidencePath,
} from "./codemode-evidence.ts";
import { CodemodeLibStore } from "./codemode-lib.ts";
import { peekSession, xraySession } from "./codemode-sessions.ts";
import { buildLiveSessionSnapshot, createV8ReplHostToolHandler } from "./codemode-v8-host.ts";
import { discoverWorkspaceLibs, formatWorkspaceLibsHint, projectToolsDir, saveWorkspaceTool } from "./codemode-ws-libs.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePi() {
  const handlers = new Map();
  const tools = [];
  return {
    handlers,
    tools,
    on(event, fn) {
      handlers.set(event, fn);
    },
    registerTool(def) {
      tools.push(def);
    },
    registerEntryRenderer() {},
    registerCommand() {},
    async emit(event, payload, ctx) {
      const fn = handlers.get(event);
      return fn ? await fn(payload, ctx) : undefined;
    },
  };
}

test("v88 #1: Live V8 sessionSnapshot wires s.runs/s.prompts/s.turns/s.errors/s.search, s1.* & frames.rank work on default v8, and 0-match grep() Pipe never throws", async (t) => {
  const work = makeTempDir("jeito-v88-v8-");
  const stateDir = join(work, ".state");
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const sessionKey = `v88_s_${Date.now()}`;
  const fakeBranch = [
    {
      type: "message",
      timestamp: "2026-12-06T12:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "Investigate why retry backoff failed under timeout" }] },
    },
    {
      type: "message",
      timestamp: "2026-12-06T12:00:05.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Wait, the retry budget might be clamped to 0." },
          { type: "text", text: "Checking retry backoff logic now." },
        ],
      },
    },
  ];
  const fakeCtx = {
    cwd: work,
    sessionManager: {
      getSessionId: () => sessionKey,
      getBranch: () => fakeBranch,
    },
    async executeTool(name, args) {
      if (name === "grep") {
        // Real codeweave-pi 0-match grep payload includes diagnostic `targets: [{ target: ".", status: "partial", matches: 0 }]`!
        return {
          isError: false,
          result: {
            content: [{ type: "text", text: `# Search: "${args?.pattern}" · 0 occurrences` }],
            structuredContent: {
              ok: true,
              status: "success",
              mode: "matches",
              totalMatches: 0,
              matches: [],
              groups: [],
              targets: [{ target: ".", status: "partial", matches: 0 }],
              complete: false,
            },
          },
        };
      }
      return { isError: false, result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } } };
    },
  };
  const evidenceStore = getEvidenceStore(fakeCtx);
  t.after(() => closeEvidenceStore(sessionKey));

  evidenceStore.record({
    kind: "prompt",
    trust: "user",
    payload: "Investigate why retry backoff failed under timeout",
    turn: 1,
  });
  evidenceStore.record({
    kind: "tool",
    tool: "bash",
    aliases: ["last:bash"],
    trust: "tool",
    payload: "FAIL: retry loop exhausted with ERR_CONN_REFUSED",
    isError: true,
    turn: 2,
  });
  const evSpill = evidenceStore.put(
    {
      rows: [
        { id: 1, status: "ok", msg: "healthy boot" },
        { id: 2, status: "error", msg: "retry timeout on db pool" },
        { id: 3, status: "error", msg: "oauth token expired" },
      ],
    },
    { label: "eval-rows" },
  );

  registerShellBridgeOps({});
  const libStore = new CodemodeLibStore(join(stateDir, "lib.json"));
  const repl = new V8ReplClient({ cwd: work, sessionDir: stateDir, defaultTimeoutMs: 15_000 });
  t.after(() => repl.dispose());

  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx: fakeCtx,
    cwd: work,
    resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
    libStore,
    evidenceStore,
  }));

  const snapshot = buildLiveSessionSnapshot(fakeCtx, evidenceStore, stateDir);
  const res = await repl.eval(`
    const runs = s.runs;
    const prompts = s.prompts;
    const turns = s.turns;
    const errs = s.errors;
    const sHits = s.search("retry");

    const s1Bool = await s1.bool("Retry failed due to connection timeout", "Does this describe a retry failure?");
    const s1Filtered = await s1.filter(["retry backoff timeout error", "css margin padding color"], "retry timeout error", { threshold: 0.3 });
    const s1Ranked = await s1.rank(["css theme colors", "retry backoff timeout error"], "retry timeout error", { topK: 1 });
    const frameRanked = await frames.rank(${JSON.stringify(evSpill.id)}, "retry timeout on db pool", { topK: 1 });

    // 0-match grep() Pipe MUST return empty array (0 undefined-text rows!)
    const zeroMapped = await grep("zzz_nonexistent_token_v88").map((m) => m.text.trim());
    const zeroRaw = await grep("zzz_nonexistent_token_v88");
    const zeroDirectMapped = zeroRaw.map((m) => m.text.trim());

    // spill.get predicate + column projection
    const errRows = await spill.get(${JSON.stringify(evSpill.id)}, "rows[status=error]{id,msg}");

    return {
      runsCount: runs.length,
      promptsCount: prompts.length,
      turnsCount: turns.length,
      errorsCount: errs.length,
      sSearchCount: sHits.length,
      s1Bool,
      s1Filtered,
      s1RankedTop: s1Ranked[0],
      frameRankedTop: frameRanked[0],
      zeroMapped,
      zeroDirectMapped,
      zeroLen: zeroRaw.length,
      errRows,
    };
  `, { cwd: work, sessionSnapshot: snapshot, timeoutMs: 15_000 });

  assert.equal(res.ok, true, `V8 eval failed: ${res.error}\n${res.stack ?? ""}`);
  assert.ok(res.value.runsCount >= 1, `s.runs must be populated, got ${res.value.runsCount}`);
  assert.ok(res.value.promptsCount >= 1, `s.prompts must be populated, got ${res.value.promptsCount}`);
  assert.ok(res.value.turnsCount >= 1, `s.turns must be populated, got ${res.value.turnsCount}`);
  assert.ok(res.value.errorsCount >= 1, `s.errors must be populated, got ${res.value.errorsCount}`);
  assert.ok(res.value.sSearchCount >= 1, `s.search("retry") must find live records`);

  assert.equal(res.value.s1Bool.answer, true);
  assert.deepEqual(res.value.s1Filtered, ["retry backoff timeout error"]);
  assert.equal(res.value.s1RankedTop.item, "retry backoff timeout error");
  assert.ok(res.value.frameRankedTop, "frames.rank must return ranked top item on default v8");

  assert.deepEqual(res.value.zeroMapped, []);
  assert.deepEqual(res.value.zeroDirectMapped, []);
  assert.equal(res.value.zeroLen, 0);

  assert.deepEqual(res.value.errRows, [
    { id: 2, msg: "retry timeout on db pool" },
    { id: 3, msg: "oauth token expired" },
  ]);

  // Also verify QuickJS prelude grep() 0-match fix directly
  const qjsScript = injectCodemodePrelude('return await grep("zzz_none").map(m => m.text.trim());');
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  const qjsRes = await new AsyncFn("tools", qjsScript)({
    async grep() {
      return {
        ok: true,
        mode: "matches",
        totalMatches: 0,
        matches: [],
        targets: [{ target: ".", status: "partial", matches: 0 }],
      };
    },
  });
  assert.deepEqual(qjsRes, [], "QuickJS grep() 0-match Pipe must return empty array");
});

test("v88 #2: frames.search Porter + Trigram RRF finds conceptual phrases AND exact substrings/paths, and queryEvidencePath slices predicates", async (t) => {
  const work = makeTempDir("jeito-v88-fts-");
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const store = new EvidenceStore(`v88_fts_${Date.now()}`, work);
  t.after(() => { try { store.close(); } catch {} });

  store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: [
      "booting worker pool",
      "Retrying upstream connection failed with ERR_CONN_REFUSED while rendering c.avatar-stack",
      "shutdown complete",
    ].join("\n"),
  });
  store.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    payload: "unrelated billing invoice table rendered cleanly",
  });

  // 1. Conceptual stopword-heavy query (previously returned 0 hits in strict FTS5 AND!)
  const conceptual = await store.searchAll("why retry failed");
  assert.ok(conceptual.hits.length >= 1, `expected conceptual hit for "why retry failed", got ${JSON.stringify(conceptual)}`);
  assert.match(conceptual.hits[0].matches[0].text, /Retrying upstream connection failed/);

  // 2. Exact error code substring via Trigram FTS5 RRF
  const errCode = await store.searchAll("ERR_CONN");
  assert.ok(errCode.hits.length >= 1, "Trigram FTS5 must match infix error code ERR_CONN");
  assert.match(errCode.hits[0].matches[0].text, /ERR_CONN_REFUSED/);

  // 3. CSS/dotted path substring via Trigram FTS5 RRF
  const cssPath = await store.searchAll("c.avatar-stack");
  assert.ok(cssPath.hits.length >= 1, "Trigram FTS5 must match dotted/dashed selector c.avatar-stack");
  assert.match(cssPath.hits[0].matches[0].text, /c\.avatar-stack/);

  // 4. Predicate + projection slicing directly in queryEvidencePath
  const sliced = queryEvidencePath(
    {
      rows: [
        { id: "a", status: "ok", latency: 12, msg: "fine" },
        { id: "b", status: "error", latency: 450, msg: "timeout" },
        { id: "c", status: "error", latency: 900, msg: "reset" },
      ],
    },
    "rows[status=error,latency>=500]{id,msg}",
  );
  assert.deepEqual(sliced, [{ id: "c", msg: "reset" }]);
});

test("v88 #3: >3.5 KB inline subagent_result auto-folds with table-safe <brief>, Section/Table TOC, 3-state verification receipt, missing-doubts warning, & 6-archetype prepareLoadout", async (t) => {
  const work = makeTempDir("jeito-v88-sa-");
  const sessionsDir = join(work, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const pi = makeFakePi();
  const prevSessDir = process.env.JEITO_SESSIONS_DIR;
  process.env.JEITO_SESSIONS_DIR = sessionsDir;
  t.after(() => {
    if (prevSessDir === undefined) delete process.env.JEITO_SESSIONS_DIR;
    else process.env.JEITO_SESSIONS_DIR = prevSessDir;
  });

  shellExtension(pi, { sessionsDir });
  t.after(async () => { await pi.emit("session_shutdown"); });

  // 3a. Verify 6-archetype parent prompting guidelines injected via prepareLoadout on `subagent` (idempotent!)
  const bashTool = pi.tools.find((tl) => tl.name === "bash");
  const fakeSubagent = {
    name: "subagent",
    parameters: { type: "object", properties: { task: { type: "string" } } },
    promptGuidelines: ["existing rule"],
  };
  bashTool.prepareLoadout({ declared: [fakeSubagent] });
  bashTool.prepareLoadout({ declared: [fakeSubagent] }); // second call must not duplicate
  assert.equal(fakeSubagent.parameters.properties.delivery.enum.includes("ping"), true);
  const archetypeMatches = fakeSubagent.promptGuidelines.filter((g) => g.includes("Subagent 6-Archetype Prompting"));
  assert.equal(archetypeMatches.length, 1, "6-archetype guidelines must be injected exactly once");
  assert.ok(fakeSubagent.promptGuidelines.some((g) => g.includes("Blind Validation")));
  assert.ok(fakeSubagent.promptGuidelines.some((g) => g.includes("<brief>")));

  // 3b. >3.5 KB report WITH <brief>, table, and Open Doubts + verified child session .jsonl
  const childJsonl = join(sessionsDir, "child-ok.jsonl");
  const tableRows = Array.from({ length: 6 }, (_, i) => `| case_${i + 1} | pass | ${10 + i}ms |`).join("\n");
  const bigReportWithBrief = [
    "<brief>",
    "- Verdict: Shipped Porter+Trigram RRF cleanly.",
    "- Open Doubts / Fragile Seams: Large >512 KB frames skip trigram index by design.",
    "</brief>",
    "",
    "# Full Benchmark Report",
    "",
    "## Results Table",
    "| Case | Status | Latency |",
    "| --- | --- | --- |",
    tableRows,
    "",
    "## Open Doubts / Fragile Seams",
    "- Trigram index caps at 512 KB per frame.",
    "",
    "## Detailed Notes",
    "Long appendix paragraph. ".repeat(180),
  ].join("\n");

  writeFileSync(
    childJsonl,
    [
      JSON.stringify({ type: "session", id: "child-ok", cwd: work, timestamp: "2026-12-06T10:00:00.000Z" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c1", name: "edit", arguments: { input: "[src/a.ts#12345678]\nREPLACE 1:\n+ok" } },
            { type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolCallId: "c1", toolName: "edit", isError: false, content: [{ type: "text", text: "edited" }] },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", toolCallId: "c2", toolName: "bash", isError: false, details: { exitCode: 0 }, content: [{ type: "text", text: "all pass" }] },
      }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: bigReportWithBrief }] },
      }),
    ].join("\n") + "\n",
  );

  const sessionId = `v88_sa_${Date.now()}`;
  const ctx = { cwd: work, sessionManager: { getSessionId: () => sessionId } };
  t.after(() => closeEvidenceStore(sessionId));

  const msg1 = {
    role: "custom",
    customType: "subagent_result",
    content: bigReportWithBrief,
    details: { name: "builder-ok", sessionFile: childJsonl },
  };
  const res1 = await pi.emit("message_end", { message: msg1 }, ctx);
  const folded1 = String(res1.message.content);
  assert.match(folded1, /auto-folded/);
  assert.match(folded1, /### Brief \(<brief>\)/);
  assert.match(folded1, /Shipped Porter\+Trigram RRF cleanly/);
  assert.match(folded1, /## Results Table \[L\d+\.\.\d+\] · Table \(6 rows\) \[L\d+\.\.\d+\]/);
  assert.match(folded1, /\[Verification: mutations=\[holds\] \| tests=\[holds\] \| exits=\[holds\]\]/);
  assert.equal(folded1.includes("no explicit Doubts/Fragile-Seams"), false, "must NOT warn when Doubts/Fragile Seams section exists");
  assert.equal(res1.message.details.autoFolded, true);
  assert.equal(res1.message.details.resultContent, bigReportWithBrief);

  // 3c. >3.5 KB pure sales-pitch report (NO <brief>, NO Doubts section, huge table right near top -> NEVER sliced mid-row!)
  const hugeTableRows = Array.from({ length: 18 }, (_, i) => `| row_${i + 1} | value_${i + 1} | extra_${i + 1} |`).join("\n");
  const pitchReport = [
    "# Summary",
    "Everything worked great and shipped cleanly.",
    "",
    "| ColA | ColB | ColC |",
    "| --- | --- | --- |",
    hugeTableRows,
    "",
    "## Appendix",
    "More filler text. ".repeat(220),
  ].join("\n");
  const msg2 = {
    role: "custom",
    customType: "subagent_result",
    content: pitchReport,
    details: { name: "sales-pitch" },
  };
  const res2 = await pi.emit("message_end", { message: msg2 }, ctx);
  const folded2 = String(res2.message.content);
  assert.match(folded2, /Table \(18 rows\)/);
  assert.equal(folded2.includes("| row_5 |"), false, "18-row table must NOT be sliced mid-row inside lead brief");
  assert.match(folded2, /⚠ Note: no explicit Doubts\/Fragile-Seams section in report/);
  assert.match(folded2, /\[Verification: mutations=\[UNVERIFIED\] \| tests=\[UNVERIFIED\] \| exits=\[UNVERIFIED\]\]/);
});

test("v88 #4: sessions.peek (<15ms 64KB tail) and sessions.xray (thinking shifts, omitted caveats, errors, mutated files)", async (t) => {
  const work = makeTempDir("jeito-v88-sess-");
  const sessionsDir = join(work, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const sessPath = join(sessionsDir, "2026-12-06_v88-demo.jsonl");
  writeFileSync(
    sessPath,
    [
      JSON.stringify({ type: "session", id: "v88-demo-id", cwd: work, timestamp: "2026-12-06T12:00:00.000Z" }),
      JSON.stringify({ type: "model_change", provider: "antigravity", modelId: "gemini-4-neon" }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T12:00:02.000Z",
        message: { role: "user", content: [{ type: "text", text: "Fix cache invalidation" }] },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T12:00:10.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Actually, concurrency lock eviction during cold restart is untested and might break multi-process writes. Let me edit cache.ts first.",
            },
            { type: "toolCall", id: "tc1", name: "edit", arguments: { input: "[src/cache.ts#AABBCCDD]\nREPLACE 1:\n+export const x = 1;" } },
            { type: "toolCall", id: "tc2", name: "bash", arguments: { command: "npm test" } },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T12:00:14.000Z",
        message: { role: "toolResult", toolCallId: "tc1", toolName: "edit", isError: false, content: [{ type: "text", text: "edited src/cache.ts" }] },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T12:00:18.000Z",
        message: { role: "toolResult", toolCallId: "tc2", toolName: "bash", isError: true, details: { exitCode: 1 }, content: [{ type: "text", text: "EXIT 1: cache test failed" }] },
      }),
      JSON.stringify({
        type: "message",
        timestamp: "2026-12-06T12:00:25.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Updated src/cache.ts cleanly!" }],
        },
      }),
    ].join("\n") + "\n",
  );

  const peeked = peekSession("v88-demo", { rootDir: sessionsDir, cwd: work });
  assert.equal(peeked.ok, true);
  assert.equal(peeked.id, "v88-demo-id");
  assert.ok(peeked.mutatedFiles.includes("src/cache.ts"));
  assert.equal(peeked.recentErrorCount, 1);
  assert.equal(peeked.recentErrors[0].exitCode, 1);
  assert.match(peeked.recentThinkingSummary, /concurrency lock eviction/);
  assert.match(peeked.note, /never call in a polling loop/i);

  const xray = xraySession("v88-demo", { rootDir: sessionsDir, cwd: work });
  assert.equal(xray.ok, true);
  assert.ok(xray.mutatedFiles.includes("src/cache.ts"));
  assert.equal(xray.toolErrors.length, 1);
  assert.ok(xray.thinkingShifts.length >= 1, "xray must extract thinking shift/hesitation");
  assert.ok(xray.omittedCaveats.length >= 1, "xray must flag caveat voiced in <thinking> but omitted from final reply");
  assert.match(xray.omittedCaveats[0].thinkingExcerpt, /concurrency lock eviction/);
});

test("v88 #5: Live V8 fs.transform validates syntax atomically with full rollback on error & seeds SnapshotStore #HASHes on success", async (t) => {
  const work = makeTempDir("jeito-v88-transform-");
  const stateDir = join(work, ".state");
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const aPath = join(work, "src/a.ts");
  const bPath = join(work, "src/b.ts");
  writeFileSync(aPath, "export const a = 'OLD';\n");
  writeFileSync(bPath, "export const b = 'OLD';\n");

  const seededReadCalls = [];
  const fakeExecCtx = {
    cwd: work,
    async executeTool(name, args) {
      if (name === "read") {
        seededReadCalls.push(args?.path);
        return { isError: false, result: { content: [{ type: "text", text: "[src/a.ts#DEADBEEF]\n1:ok" }], structuredContent: { hash: "DEADBEEF" } } };
      }
      return { isError: false, result: { content: [], structuredContent: { ok: true } } };
    },
  };

  registerShellBridgeOps({});
  const libStore = new CodemodeLibStore(join(stateDir, "lib.json"));
  const repl = new V8ReplClient({ cwd: work, sessionDir: stateDir, defaultTimeoutMs: 15_000 });
  t.after(() => repl.dispose());

  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx: fakeExecCtx,
    cwd: work,
    resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
    libStore,
  }));

  // 5a. Syntax error in 2nd file MUST refuse atomically with 0 files written!
  const badRes = await repl.eval(`
    return await fs.transform(["src/a.ts", "src/b.ts"], (raw, p) => {
      if (p.endsWith("a.ts")) return raw.replace("OLD", "NEW_A");
      return "export const b = ((("; // syntax error!
    });
  `, { cwd: work });
  assert.equal(badRes.ok, true);
  assert.equal(badRes.value.ok, false);
  assert.equal(badRes.value.rolledBack, true);
  assert.match(badRes.value.error, /syntax error/i);
  assert.equal(readFileSync(aPath, "utf8"), "export const a = 'OLD';\n", "file a.ts MUST stay untouched on atomic syntax rollback");
  assert.equal(readFileSync(bPath, "utf8"), "export const b = 'OLD';\n", "file b.ts MUST stay untouched on atomic syntax rollback");

  // 5b. Valid transform writes both files atomically and seeds SnapshotStore #HASHes!
  const goodRes = await repl.eval(`
    return await fs.transform(["src/a.ts", "src/b.ts"], (raw) => raw.replace("OLD", "NEW"));
  `, { cwd: work });
  assert.equal(goodRes.ok, true, goodRes.error);
  assert.equal(goodRes.value.ok, true);
  assert.equal(goodRes.value.modified, 2);
  assert.equal(readFileSync(aPath, "utf8"), "export const a = 'NEW';\n");
  assert.equal(readFileSync(bPath, "utf8"), "export const b = 'NEW';\n");
  assert.equal(goodRes.value.files.length, 2);
  assert.ok(goodRes.value.files.every((f) => /^[0-9A-F]{8}$/.test(f.hash)));
  assert.ok(seededReadCalls.includes("src/a.ts:1..5"), "SnapshotStore must be seeded via read");
  assert.ok(seededReadCalls.includes("src/b.ts:1..5"), "SnapshotStore must be seeded via read");
});

test("v88 #6: ws.$save persists zero-repo-pollution project tools, hot-loads immediately, and auto-advertises on Turn 1 of future sessions", async (t) => {
  const work = makeTempDir("jeito-v88-ws-save-");
  const stateDir1 = join(work, ".state1");
  const stateDir2 = join(work, ".state2");
  mkdirSync(stateDir1, { recursive: true });
  mkdirSync(stateDir2, { recursive: true });

  const toolsDir = projectToolsDir(work);
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(toolsDir, { recursive: true, force: true });
  });

  registerShellBridgeOps({});
  const libStore = new CodemodeLibStore(join(stateDir1, "lib.json"));

  // Session 1: Save via ws.$save and immediately call ws.parseMetric(...) in the same session!
  const repl1 = new V8ReplClient({ cwd: work, sessionDir: stateDir1, defaultTimeoutMs: 15_000 });
  t.after(() => repl1.dispose());
  repl1.setToolHandler(createV8ReplHostToolHandler({
    execCtx: { cwd: work },
    cwd: work,
    resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
    libStore,
  }));

  const saveRes = await repl1.eval(`
    const saved = await ws.$save(
      "parseMetric",
      "export function parseMetric(line: string): number { return Number(line.split(':')[1] ?? 0); }",
      "Parse key:value numeric metrics"
    );
    const immediate = ws.parseMetric("latency:42");
    return { saved, immediate };
  `, { cwd: work });

  assert.equal(saveRes.ok, true, `ws.$save failed: ${saveRes.error}\n${saveRes.stack ?? ""}`);
  assert.equal(saveRes.value.saved.ok, true);
  assert.equal(saveRes.value.immediate, 42);
  assert.equal(existsSync(join(toolsDir, "parseMetric.ts")), true, "saved tool must live under ~/.pi/navigation/projects/<slug>-<hash>/tools/");
  assert.equal(existsSync(join(work, "parseMetric.ts")), false, "must NOT pollute git workspace");

  // Session 2 (brand-new future session): before_agent_start advertises ws.parseMetric(line: string) on Turn 1!
  const pi2 = makeFakePi();
  shellExtension(pi2);
  t.after(async () => { await pi2.emit("session_shutdown"); });
  const sid2 = `v88_future_${Date.now()}`;
  t.after(() => closeEvidenceStore(sid2));
  const turn1 = await pi2.emit("before_agent_start", { prompt: "Analyze metrics" }, {
    cwd: work,
    sessionManager: { getSessionId: () => sid2 },
  });
  assert.ok(turn1?.message?.content, "Future session Turn 1 must auto-advertise saved ws.* tools");
  assert.match(turn1.message.content, /ws\.parseMetric\(line: string\)/);
  assert.match(turn1.message.content, /Parse key:value numeric metrics/);

  // Brand-new V8 worker in Session 2 discovers & executes ws.parseMetric("mem:99") directly on Turn 1!
  const repl2 = new V8ReplClient({ cwd: work, sessionDir: stateDir2, defaultTimeoutMs: 15_000 });
  t.after(() => repl2.dispose());
  repl2.setToolHandler(createV8ReplHostToolHandler({
    execCtx: { cwd: work },
    cwd: work,
    resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
    libStore,
  }));
  const futureRes = await repl2.eval(`
    return { val: ws.parseMetric("mem:99"), sigs: ws.$signatures };
  `, { cwd: work });
  assert.equal(futureRes.ok, true, `Future session V8 eval failed: ${futureRes.error}`);
  assert.equal(futureRes.value.val, 99);
  assert.ok(futureRes.value.sigs.parseMetric?.parseMetric?.includes("line: string"));
});
