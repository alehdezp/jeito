import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  CODEMODE_MAX_OUTPUT_BYTES,
  CODEMODE_PRELUDE,
  EvidenceStore,
  createCodemodeAdapter,
  enforceCodemodeOutputCap,
  getCodemodeBridge,
  getEvidenceStore,
  getSharedCodemodeStore,
  prepareNodeSource,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { formatEvidenceManifest } from "./codemode-evidence.ts";
import { detectEgoBrowserBin, runEgoActSequence, runEgoBrowser, runEgoInspect, runEgoSnapshot } from "./codemode-ego.ts";
import { extractNodeTapSummaryLines, preserveNodeTapSummary } from "./shell-output.mjs";
import { LAST_STRUCTURED_BY_CALL_KEY } from "./codemode-node-bridge.ts";
import { codemodePatchCellId, computeCellHash, expandCodemodePatch } from "./codemode-patch.ts";
import { NOTEBOOK_GLOBAL_DENYLIST } from "./codemode-precompile.ts";
import { normalizeBashArgs, normalizeCodemodeArgs, normalizeJobsArgs } from "./intent-normalizer.ts";
import shellExtension from "./index.ts";
import { ShellSession } from "./shell-session.ts";

async function loadRealQuickJsNative() {
  try {
    const globalPiIndex = join(
      dirname(dirname(process.execPath)),
      "lib",
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "index.js",
    );
    const piSdk = existsSync(globalPiIndex)
      ? await import(pathToFileURL(globalPiIndex).href)
      : await import("@earendil-works/pi-coding-agent");
    if (typeof piSdk?.createCodemodeExtension !== "function") return null;
    let captured;
    piSdk.createCodemodeExtension()({
      registerTool(def) { captured = def; },
      on() {},
      registerCommand() {},
      getThinkingLevel() { return "medium"; },
      getAllTools() { return []; },
      getPendingNamespaces() { return []; },
    });
    return captured ?? null;
  } catch {
    return null;
  }
}

function makeStubNative() {
  return {
    name: "codemode",
    label: "Codemode",
    description: "Stub codemode",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    async execute() { return { content: [{ type: "text", text: "{}" }], details: {} }; },
    reachesTools() { return "all"; },
  };
}

function makeHarness(t, opts = {}) {
  const work = mkdtempSync(join(tmpdir(), "jeito-p1a-"));
  const navHome = mkdtempSync(join(tmpdir(), "jeito-p1a-nav-"));
  const prevNav = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = navHome;
  const sessionId = `p1a-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  session.setSessionId(sessionId);
  t.after(async () => {
    await session.dispose();
    if (prevNav === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNav;
    rmSync(work, { recursive: true, force: true });
    rmSync(navHome, { recursive: true, force: true });
  });
  registerShellBridgeOps({ session, fallbackSessionKey: sessionId });
  const native = opts.native ?? makeStubNative();
  const adapter = createCodemodeAdapter(native, session, { sessionKey: sessionId });
  const makeCtx = (overrides = {}) => {
    const toolList = overrides.tools ?? [
      { name: "read" },
      { name: "refs" },
      { name: "grep" },
      { name: "edit" },
      { name: "write" },
      { name: "bash" },
      { name: "jobs" },
      { name: "subagent" },
    ];
    return {
      cwd: overrides.cwd ?? work,
      toolCallId: overrides.toolCallId ?? `tc-${Math.random().toString(36).slice(2, 8)}`,
      tools: toolList,
      sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
      modelRegistry: { getModelsOfType: () => [], getAvailableOfType: async () => [], getModelOfType: () => undefined },
      retainToolCalls() {
        const ac = new AbortController();
        return { signal: ac.signal, collectUnreported: (u) => ({ usage: u }), release: async () => {} };
      },
      executeTool: overrides.executeTool ?? (async (name, args) => {
        if (name === "jobs") {
          const res = await session.executeJobs(args ?? {});
          return { toolCall: { id: "j", name: "jobs", arguments: args }, result: res, isError: Boolean(res.isError) };
        }
        return { toolCall: { id: "t", name, arguments: args }, result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
      }),
    };
  };
  return { work, navHome, sessionId, session, adapter, makeCtx };
}

test("Piece 1A #1: Node 24 & Python 3 structured tool parity (read/refs restore details/__codemodeStructuredId; string tools stay strings) + Python notebook carry-forward", async (t) => {
  const { adapter, makeCtx, work } = makeHarness(t);
  writeFileSync(join(work, "demo.ts"), "export const answer = 42;\n");

  const structuredCache = (globalThis[LAST_STRUCTURED_BY_CALL_KEY] ??= new Map());

  const executeTool = async (name, args) => {
    if (name === "read") {
      // Simulate external guardrail stripping structuredContent while leaving details.__codemodeStructuredId
      const sid = `sid-read-${Date.now()}`;
      structuredCache.set(sid, {
        id: sid,
        tool: "read",
        at: Date.now(),
        structured: {
          ok: true,
          status: "success",
          path: "demo.ts",
          hash: "DEADBEEF",
          text: "[demo.ts#DEADBEEF]\n1:export const answer = 42;",
          raw: false,
          full: true,
          complete: true,
        },
      });
      return {
        toolCall: { id: "r1", name: "read", arguments: args },
        result: {
          content: [{ type: "text", text: "[demo.ts#DEADBEEF]\n1:export const answer = 42;" }],
          details: { __codemodeStructuredId: sid },
        },
        isError: false,
      };
    }
    if (name === "refs") {
      // Simulate stripped structuredContent with structured details fields
      return {
        toolCall: { id: "ref1", name: "refs", arguments: args },
        result: {
          content: [{ type: "text", text: "imports: [a.ts]\ncallers: [main.ts:10]" }],
          details: {
            target: "demo.ts:answer",
            imports: [{ path: "a.ts" }],
            callers: [{ path: "main.ts", line: 10 }],
            docs: [],
            complete: true,
          },
        },
        isError: false,
      };
    }
    if (name === "subagent") {
      // Plain-string tool without structured payload must remain a plain string
      return {
        toolCall: { id: "sa1", name: "subagent", arguments: args },
        result: {
          content: [{ type: "text", text: "Subagent finished cleanly" }],
          details: {},
        },
        isError: false,
      };
    }
    return { toolCall: { id: "x", name, arguments: args }, result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
  };

  // 1a. Node 24 structured parity
  const nodeRes = await adapter.execute(
    "p1a-node-struct",
    {
      interpreter: "node",
      code: [
        'const r = await tools.read({ path: "demo.ts" });',
        'const rf = await tools.refs({ target: "demo.ts:answer" });',
        'const sa = await tools.subagent({ task: "hi" });',
        'return { readType: typeof r, hash: r.hash, hasText: typeof r.text === "string" && r.text.includes("answer = 42"), rawFirst: r.rawText, refsImports: rf.imports?.length, refsCallers: rf.callers?.length, saType: typeof sa, saVal: sa };',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const nodeOut = JSON.parse(nodeRes.content[0].text.trim());
  assert.equal(nodeOut.readType, "object");
  assert.equal(nodeOut.hash, "DEADBEEF");
  assert.equal(nodeOut.hasText, true);
  assert.equal(nodeOut.rawFirst, "export const answer = 42;");
  assert.equal(nodeOut.refsImports, 1);
  assert.equal(nodeOut.refsCallers, 1);
  assert.equal(nodeOut.saType, "string");
  assert.equal(nodeOut.saVal, "Subagent finished cleanly");

  // 1b. Python 3 structured parity + Python notebook carry-forward (<=8MB, secret exclusion)
  const py1 = await adapter.execute(
    "p1a-py-struct",
    {
      interpreter: "python3",
      code: [
        "import json",
        'r = jeito.read("demo.ts")',
        'rf = jeito.refs("demo.ts:answer")',
        'sa = jeito.tools("subagent", task="hi")',
        'py_count = 21',
        'py_meta = {"source": "python3", "hash": r["hash"]}',
        'api_token = "ghp_SHOULD_NOT_CARRY_1234567890"',
        'print(json.dumps({"readIsDict": isinstance(r, dict), "hash": r["hash"], "hasText": "answer = 42" in r["text"], "imports": len(rf["imports"]), "callers": len(rf["callers"]), "saIsStr": isinstance(sa, str), "saVal": sa}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(py1.isError, true, py1.content.map((b) => b.text).join("\n"));
  const py1Out = JSON.parse(py1.content[0].text.trim());
  assert.equal(py1Out.readIsDict, true);
  assert.equal(py1Out.hash, "DEADBEEF");
  assert.equal(py1Out.hasText, true);
  assert.equal(py1Out.imports, 1);
  assert.equal(py1Out.callers, 1);
  assert.equal(py1Out.saIsStr, true);
  assert.equal(py1Out.saVal, "Subagent finished cleanly");

  // Cell 2 (Python 3) reads carried bindings via both jeito.nb and bare global fallback; secret api_token absent!
  const py2 = await adapter.execute(
    "p1a-py-nb",
    {
      interpreter: "python3",
      code: [
        "import json",
        'print(json.dumps({"bare": py_count * 2, "nbAttr": jeito.nb.py_meta["hash"], "nbDict": jeito.nb["py_count"], "hasSecret": "api_token" in jeito.nb}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(py2.isError, true, py2.content.map((b) => b.text).join("\n"));
  const py2Raw = py2.content[0].text;
  const py2Idx = py2Raw.lastIndexOf("\n{");
  const py2Out = JSON.parse(py2Idx >= 0 ? py2Raw.slice(py2Idx + 1) : py2Raw.slice(py2Raw.indexOf("{")));
  assert.equal(py2Out.bare, 42);
  assert.equal(py2Out.nbAttr, "DEADBEEF");
  assert.equal(py2Out.nbDict, 21);
  assert.equal(py2Out.hasSecret, false, "secret-like variable api_token must never carry forward");

  // Cell 3 (Node 24) also sees Python's carried binding!
  const node3 = await adapter.execute(
    "p1a-node-nb-from-py",
    {
      interpreter: "node",
      code: 'return { fromPy: py_count + 9, metaHash: py_meta.hash };',
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(node3.isError, true, node3.content.map((b) => b.text).join("\n"));
  const node3Raw = node3.content[0].text;
  const node3Idx = node3Raw.lastIndexOf("\n{");
  assert.deepEqual(JSON.parse(node3Idx >= 0 ? node3Raw.slice(node3Idx + 1) : node3Raw.slice(node3Raw.indexOf("{"))), { fromPy: 30, metaHash: "DEADBEEF" });
});

test("Piece 1A #2: cm-21 raw literal early-close skips hoisting + r##''' hint, B2 >320-char excerpt clipping, Playwright TimeoutError hint, & git_query cwd/maxCount/files cap", async (t) => {
  const { adapter, makeCtx, work } = makeHarness(t);

  // 2a. cm-21 regression: premature r#''' close containing inner `r#'''...'''#` + Markdown `import ...` line
  const cm21Code = [
    "const doc = r#'''",
    "Example: `r#'''foo'''#`",
    "import fake from markdown",
    "'''#;",
    "return { len: doc.length };",
  ].join("\n");
  // Unit check: prepareNodeSource MUST NOT hoist `import fake from markdown` above line 1!
  const prepared = prepareNodeSource(cm21Code);
  assert.equal(prepared.startsWith("import fake"), false, `prepareNodeSource must skip import hoisting on parse error:\n${prepared}`);

  const cm21Res = await adapter.execute("p1a-cm21", { interpreter: "node", code: cm21Code }, undefined, undefined, makeCtx());
  assert.equal(cm21Res.isError, true);
  const cm21Text = cm21Res.content.map((b) => b.text).join("\n");
  assert.match(cm21Text, /SyntaxError/);
  assert.match(cm21Text, /\[Hint: raw literal closed early around line \d+ — wrap with more hashes r##'''\.\.\.'''## or pass large text via codemode\(\{ data \}\)\]/);

  // 2b. B2 regression: huge (>320 char) single-line source clipped while preserving exception & stack trace
  const giantPadding = "a".repeat(2500);
  const b2Code = `const huge = "${giantPadding}"; throw new ReferenceError("B2_UNIQUE_ERR_MSG");`;
  const b2Res = await adapter.execute("p1a-b2", { interpreter: "node", code: b2Code }, undefined, undefined, makeCtx());
  assert.equal(b2Res.isError, true);
  const b2Text = b2Res.content.map((b) => b.text).join("\n");
  assert.match(b2Text, /ReferenceError: B2_UNIQUE_ERR_MSG/);
  assert.match(b2Text, /\.\.\. \[\d+ chars clipped\]/);
  assert.ok(b2Text.length < 3000, `clipped error output must stay compact, got ${b2Text.length} chars`);

  // 2c. Playwright TimeoutError JIT hint
  const pwCode = [
    "// playwright test script",
    'const err = new Error("locator.click: Timeout 30000ms exceeded");',
    'err.name = "TimeoutError";',
    "throw err;",
  ].join("\n");
  const pwRes = await adapter.execute("p1a-pw-hint", { interpreter: "node", code: pwCode }, undefined, undefined, makeCtx());
  assert.equal(pwRes.isError, true);
  const pwText = pwRes.content.map((b) => b.text).join("\n");
  assert.match(pwText, /\[Hint: prefer ego\.snapshot\(\) \+ ego\.actSequence\(\) \+ ego\.inspect\(\) over raw Playwright locators\]/);

  // 2d. git_query: honors cwd, maxCount/n alias, and caps files[] <= 20 unless files: true
  const subRepo = join(work, "sub-repo");
  mkdirSync(subRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: subRepo });
  execFileSync("git", ["config", "user.email", "test@jeito.dev"], { cwd: subRepo });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: subRepo });
  for (let i = 1; i <= 25; i++) {
    writeFileSync(join(subRepo, `file-${String(i).padStart(2, "0")}.txt`), `content ${i}\n`);
  }
  execFileSync("git", ["add", "."], { cwd: subRepo });
  execFileSync("git", ["commit", "-q", "-m", "squashed root commit"], { cwd: subRepo });
  writeFileSync(join(subRepo, "second.txt"), "second\n");
  execFileSync("git", ["add", "second.txt"], { cwd: subRepo });
  execFileSync("git", ["commit", "-q", "-m", "second commit"], { cwd: subRepo });

  const gitRes = await adapter.execute(
    "p1a-git-log",
    {
      interpreter: "node",
      code: [
        'const capped = await git.log({ cwd: "sub-repo", maxCount: 2 });',
        'const single = await git.log({ cwd: "sub-repo", n: 1 });',
        'const full = await git.log({ cwd: "sub-repo", maxCount: 2, files: true });',
        'return {',
        '  cappedCount: capped.commits.length,',
        '  rootFilesLen: capped.commits[1].files.length,',
        '  rootFilesTotal: capped.commits[1].filesTotal,',
        '  rootTruncated: capped.commits[1].filesTruncated,',
        '  singleCount: single.commits.length,',
        '  fullRootFilesLen: full.commits[1].files.length,',
        '  fullRootTruncated: Boolean(full.commits[1].filesTruncated),',
        '};',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(gitRes.isError, true, gitRes.content.map((b) => b.text).join("\n"));
  const gitOut = JSON.parse(gitRes.content[0].text.trim());
  assert.equal(gitOut.cappedCount, 2);
  assert.equal(gitOut.rootFilesLen, 20);
  assert.equal(gitOut.rootFilesTotal, 25);
  assert.equal(gitOut.rootTruncated, true);
  assert.equal(gitOut.singleCount, 1);
  assert.equal(gitOut.fullRootFilesLen, 25);
  assert.equal(gitOut.fullRootTruncated, false);
});

test("Piece 1A #3: Polymorphic all(), batch({ settle: true }), tools.jobs across QuickJS/Node/Python, wait <= 2 spin coalescing, and [cm-N#HASH · frame: cm:N] receipts", async (t) => {
  const realNative = await loadRealQuickJsNative();
  const { adapter, makeCtx, session, work, sessionId } = makeHarness(t, { native: realNative ?? makeStubNative() });

  // 3a. Node 24: polymorphic all(), batch({ settle: true }), tools.jobs, sh.jobs
  const polyNodeCode = [
    "const arr = await all([Promise.resolve(1), Promise.resolve(2)]);",
    "const obj = await all({ a: Promise.resolve(10), b: Promise.resolve(20) });",
    "const paged = await all(async (cursor) => cursor ? { items: [3, 4], hasMore: false } : { items: [1, 2], nextCursor: 'p2' });",
    'const settled = await batch({ good: Promise.resolve("ok"), bad: Promise.reject(new Error("BRANCH_FAIL")) }, { settle: true });',
    "const jobsRes = await tools.jobs({});",
    "const shJobsRes = await sh.jobs({});",
    "return { arr, obj, pagedItems: paged.items, settled, hasJobs: jobsRes !== undefined, hasShJobs: shJobsRes !== undefined };",
  ].join("\n");
  const nodeRes = await adapter.execute("p1a-poly-node", { interpreter: "node", code: polyNodeCode }, undefined, undefined, makeCtx());
  assert.notEqual(nodeRes.isError, true, nodeRes.content.map((b) => b.text).join("\n"));
  const nodeOut = JSON.parse(nodeRes.content[0].text.trim());
  assert.deepEqual(nodeOut.arr, [1, 2]);
  assert.deepEqual(nodeOut.obj, { a: 10, b: 20 });
  assert.deepEqual(nodeOut.pagedItems, [1, 2, 3, 4]);
  assert.deepEqual(nodeOut.settled, { good: { ok: true, value: "ok" }, bad: { ok: false, error: "BRANCH_FAIL" } });
  assert.equal(nodeOut.hasJobs, true);
  assert.equal(nodeOut.hasShJobs, true);

  // Verify [cm-1#HASH · frame: cm:1] receipt + cm:1 recorded in FrameStore
  const nodeAllText = nodeRes.content.map((b) => b.text).join("\n");
  assert.match(nodeAllText, /\[cm-1#[0-9A-F]{8} · \d+L · frame: cm:1\]/);
  const frames = getEvidenceStore(undefined, sessionId);
  assert.ok(frames.resolve("cm:1"), "cm:1 must be recorded in FrameStore");

  // 3b. QuickJS parity (real Pi QuickJS) + Line-1 [cm-N#HASH · frame: cm:N] receipt
  if (realNative) {
    const qjsRes = await adapter.execute("p1a-poly-qjs", { code: polyNodeCode }, undefined, undefined, makeCtx());
    assert.notEqual(qjsRes.isError, true, qjsRes.content.map((b) => b.text).join("\n"));
    const qjsText = qjsRes.content.map((b) => b.text).join("\n");
    const firstLine = qjsText.split("\n")[0];
    assert.match(firstLine, /^\[cm-2#[0-9A-F]{8} · \d+L · frame: cm:2\]$/);
    const qjsOut = JSON.parse(qjsText.slice(qjsText.indexOf("{")));
    assert.deepEqual(qjsOut.arr, [1, 2]);
    assert.deepEqual(qjsOut.obj, { a: 10, b: 20 });
    assert.deepEqual(qjsOut.pagedItems, [1, 2, 3, 4]);
    assert.deepEqual(qjsOut.settled, { good: { ok: true, value: "ok" }, bad: { ok: false, error: "BRANCH_FAIL" } });
    assert.equal(qjsOut.hasJobs, true);
    assert.equal(qjsOut.hasShJobs, true);
  }

  // 3c. Python 3 jeito.jobs() & jeito.sh.jobs()
  const pyJobsRes = await adapter.execute(
    "p1a-py-jobs",
    {
      interpreter: "python3",
      code: [
        "import json",
        "j1 = jeito.jobs()",
        "j2 = jeito.sh.jobs()",
        'print(json.dumps({"j1Ok": j1 is not None, "j2Ok": j2 is not None}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(pyJobsRes.isError, true, pyJobsRes.content.map((b) => b.text).join("\n"));
  assert.deepEqual(JSON.parse(pyJobsRes.content[0].text.trim()), { j1Ok: true, j2Ok: true });

  // 3d. wait <= 2 consecutive spin-poll coalescing into 15s wait + hint
  const bg = await session.executeBash(
    { command: `node -e 'setTimeout(() => { process.stdout.write("SPIN_WAKE_OK\\n"); }, 500); setTimeout(() => {}, 4000);'`, background: true, mode: "raw" },
    undefined,
    { cwd: work },
  );
  const bgId = bg.details.jobId;
  const poll1 = await session.executeJobs({ id: bgId, wait: 0 });
  assert.equal(poll1.content[0].text.includes("coalesced 15s soft-wait"), false);
  const t0 = Date.now();
  const poll2 = await session.executeJobs({ id: bgId, wait: 2 });
  const elapsed = Date.now() - t0;
  assert.match(poll2.content[0].text, /\(coalesced 15s soft-wait on running job\)/);
  assert.match(poll2.content[0].text, /\[Hint: pass wait: 60, untilMatch: "PASS\|FAIL\|Listening" instead of polling wait: 0\]/);
  assert.match(poll2.structuredContent.output, /SPIN_WAKE_OK/);
  assert.ok(elapsed >= 250 && elapsed < 3500, `coalesced wait should wake on output, took ${elapsed}ms`);
  await session.executeJobs({ id: bgId, signal: "term" });
});

test("Piece 1A #4: Universal 100% FrameStore capture (failed bash, multi-page web_fetch, grep/refs, secret tombstone), named ev_xxx spill sections, & frames.pipe guards", async (t) => {
  const { adapter, makeCtx, work, navHome, sessionId } = makeHarness(t);

  // 4a. Exercise extensions/shell/index.ts tool_result hook directly
  const handlers = new Map();
  const stubPi = {
    on(evt, fn) {
      const list = handlers.get(evt) ?? [];
      list.push(fn);
      handlers.set(evt, list);
    },
    registerTool() {},
    registerMessageRenderer() {},
    registerCommand() {},
    appendEntry() {},
  };
  shellExtension(stubPi);
  t.after(async () => {
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn({}, { cwd: work, sessionManager: { getSessionId: () => sessionId } });
    }
  });
  const toolResultHandlers = handlers.get("tool_result") ?? [];
  assert.ok(toolResultHandlers.length > 0, "shellExtension must register tool_result hook");

  const hookCtx = { cwd: work, sessionManager: { getSessionId: () => sessionId } };
  const fireToolResult = async (event) => {
    let out;
    for (const fn of toolResultHandlers) {
      const res = await fn(event, hookCtx);
      if (res !== undefined) out = res;
    }
    return out;
  };

  // Failed bash run MUST be recorded in last:bash & tool:K and emit [frame: tool:K · last:bash]
  const failBashOut = await fireToolResult({
    toolCallId: "b-fail",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text: "EXIT 2\nTypeError: broken pipeline" }],
    details: { exitCode: 2 },
  });
  assert.ok(failBashOut, "failed bash should attach frame badge");
  const badgeText = failBashOut.content.map((b) => b.text).join("\n");
  assert.match(badgeText, /\[frame: tool:\d+ · last:bash\]/);

  // Multi-page web_fetch MUST record BOTH pages[0] and pages[1]
  const page0Path = join(work, "page0.txt");
  const page1Path = join(work, "page1.txt");
  writeFileSync(page0Path, "PAGE_ZERO_BODY\n");
  writeFileSync(page1Path, "PAGE_ONE_BODY\n");
  await fireToolResult({
    toolCallId: "wf-1",
    toolName: "web_fetch",
    isError: false,
    content: [{ type: "text", text: "fetched 2 pages" }],
    structuredContent: {
      pages: [
        { url: "https://a.example", title: "Page A", cachePath: page0Path },
        { url: "https://b.example", title: "Page B", cachePath: page1Path },
      ],
    },
  });

  // grep, refs, and secret .env read
  await fireToolResult({
    toolCallId: "g-1",
    toolName: "grep",
    isError: false,
    content: [{ type: "text", text: "src/app.ts:12: const token = 1;" }],
  });
  await fireToolResult({
    toolCallId: "r-1",
    toolName: "refs",
    isError: false,
    content: [{ type: "text", text: "callers: src/main.ts:4" }],
  });
  await fireToolResult({
    toolCallId: "rd-sec",
    toolName: "read",
    isError: false,
    content: [{ type: "text", text: "API_KEY=super-secret-value-123" }],
    details: { path: ".env" },
  });

  const frames = getEvidenceStore(hookCtx, sessionId);
  const failedBashFrame = await frames.slice("last:bash", 1, 20);
  assert.match(failedBashFrame.text, /broken pipeline/);
  const web1 = await frames.slice("web:1", 1, 20);
  const web2 = await frames.slice("web:2", 1, 20);
  assert.match(web1.text, /PAGE_ZERO_BODY/);
  assert.match(web2.text, /PAGE_ONE_BODY/);
  assert.match((await frames.slice("last:grep", 1, 20)).text, /src\/app\.ts:12/);
  assert.match((await frames.slice("last:refs", 1, 20)).text, /src\/main\.ts:4/);
  const secFrame = await frames.slice("last:read", 1, 20);
  assert.match(secFrame.text, /REDACTED: secret workspace path/);
  assert.equal(secFrame.text.includes("super-secret-value-123"), false);

  // 4b. Named ev_xxx spill section summary + spill.slice("ev_xxx", "orderContainer") + frames.pipe
  const bigSectioned = [
    "==> text 1/3 <==",
    "### headerSec",
    "line-a\n".repeat(400),
    "==> text 2/3 <==",
    "### orderContainer",
    "ORDER_CONTAINER_MARKER_1\n" + "order-row\n".repeat(4500) + "ORDER_CONTAINER_MARKER_END",
    "==> text 3/3 <==",
    "### tailSec",
    "tail-row\n".repeat(400),
  ].join("\n");
  assert.ok(Buffer.byteLength(bigSectioned, "utf8") > CODEMODE_MAX_OUTPUT_BYTES);
  const capped = enforceCodemodeOutputCap(
    { content: [{ type: "text", text: bigSectioned }], details: {} },
    frames,
    { hasBridge: true },
  );
  const evId = capped.details.evidenceId;
  assert.ok(evId, "oversized sectioned text must spill to ev_xxx");
  const capText = capped.content[0].text;
  assert.match(capText, /2\/3 orderContainer \[L\d+\.\.\d+, /);

  // Slice named section by key AND pipe via frames.pipe in Node 24
  const pipeRes = await adapter.execute(
    "p1a-frames-pipe",
    {
      interpreter: "node",
      code: [
        `const sec = await spill.slice(${JSON.stringify(evId)}, "orderContainer");`,
        `const piped = await frames.pipe([${JSON.stringify(`${evId}:orderContainer`)}, "last:refs"], "out/piped.txt");`,
        `let envErr = "";`,
        `try { await frames.pipe("last:refs", ".env"); } catch (e) { envErr = e.message; }`,
        `return { secKey: sec.sectionKey, hasMarker: sec.text.includes("ORDER_CONTAINER_MARKER_1"), piped, envErr };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(pipeRes.isError, true, pipeRes.content.map((b) => b.text).join("\n"));
  const pipeOut = JSON.parse(pipeRes.content[0].text.trim());
  assert.equal(pipeOut.secKey, "orderContainer");
  assert.equal(pipeOut.hasMarker, true);
  assert.equal(pipeOut.piped.ok, true);
  assert.equal(pipeOut.piped.path, "out/piped.txt");
  assert.match(pipeOut.piped.hash, /^[0-9A-F]{8}$/);
  assert.match(pipeOut.envErr, /Refused secret/i);
  const diskPiped = readFileSync(join(work, "out/piped.txt"), "utf8");
  assert.ok(diskPiped.includes("ORDER_CONTAINER_MARKER_1"));
  assert.ok(diskPiped.includes("callers: src/main.ts:4"));

  // Read-only subagent profile MUST refuse frames.pipe
  const roPipeRes = await adapter.execute(
    "p1a-frames-pipe-ro",
    {
      interpreter: "node",
      code: [
        `let roErr = "";`,
        `try { await frames.pipe("last:refs", "out/denied.txt"); } catch (e) { roErr = e.message; }`,
        `return { roErr };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ tools: [{ name: "read" }, { name: "codemode" }] }),
  );
  assert.notEqual(roPipeRes.isError, true, roPipeRes.content.map((b) => b.text).join("\n"));
  const roPipeOut = JSON.parse(roPipeRes.content[0].text.trim());
  assert.match(roPipeOut.roErr, /requires 'edit' or 'write'/i);
  assert.equal(existsSync(join(work, "out/denied.txt")), false);
});

test("Piece 1A #5: Stateful probe.test({ id }) -> probe.edit(id, 'REPLACE MATCH:...') -> probe.promote(id, dest) returning #HASH + read-only guard", async (t) => {
  const { adapter, makeCtx, work, sessionId } = makeHarness(t);
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "cart.mjs"), "export function add(a, b) { return a + b; }\n");

  const readCalls = [];
  const executeTool = async (name, args) => {
    if (name === "read") {
      readCalls.push(args);
      return {
        toolCall: { id: "rd-prom", name: "read", arguments: args },
        result: {
          content: [{ type: "text", text: `[${String(args.path).split(":")[0]}#CAFEBABE]\n1:import test from "node:test";` }],
          structuredContent: { ok: true, path: String(args.path).split(":")[0], hash: "CAFEBABE" },
          details: { path: String(args.path).split(":")[0], hash: "CAFEBABE" },
        },
        isError: false,
      };
    }
    return { toolCall: { id: "x", name, arguments: args }, result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
  };

  const specV1 = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'import { add } from "./cart.mjs";',
    'test("adds", () => {',
    "  assert.equal(add(2, 2), 5);",
    "});",
  ].join("\n");

  const lifecycleRes = await adapter.execute(
    "p1a-probe-lifecycle",
    {
      interpreter: "node",
      code: [
        `const r1 = await probe.test(${JSON.stringify(specV1)}, { id: "cart", near: "src/cart.mjs", baseDiff: false });`,
        `const r2 = await probe.edit("cart", "REPLACE MATCH:\\n-  assert.equal(add(2, 2), 5);\\n+  assert.equal(add(2, 2), 4);", { run: true });`,
        `const r2b = await probe.edit("cart", "REPLACE MATCH:\\n-  assert.equal(add(2, 2), 4);\\n+  assert.equal(add(2, 2), 4);");`,
        `const r3 = await probe.promote("cart", "specs/cart.test.mjs");`,
        `return { r1Ok: r1.ok, r1Id: r1.probeId, r1Hint: r1.graduateHint, r2Ok: r2.ok, r2Edited: r2.edited, r2Hint: r2.graduateHint, r2bHint: r2b.graduateHint, r3 };`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(lifecycleRes.isError, true, lifecycleRes.content.map((b) => b.text).join("\n"));
  const lc = JSON.parse(lifecycleRes.content[0].text.trim());
  assert.equal(lc.r1Ok, false, "initial assertion 2+2===5 must fail");
  assert.equal(lc.r1Id, "cart");
  assert.equal(lc.r1Hint, 'Graduate: probe.promote("cart", "<new-spec>") or probe.promote("cart", "<existing-spec>", { append: true })');
  assert.equal(lc.r2Ok, true, "patched probe must pass");
  assert.equal(lc.r2Edited, true);
  assert.equal(lc.r2Hint, 'Graduate: probe.promote("cart", "<new-spec>") or probe.promote("cart", "<existing-spec>", { append: true })');
  assert.equal(lc.r2bHint, 'Graduate: probe.promote("cart", "<new-spec>") or probe.promote("cart", "<existing-spec>", { append: true })');
  assert.equal(lc.r3.ok, true);
  assert.equal(lc.r3.path, "specs/cart.test.mjs");
  assert.equal(lc.r3.hash, "CAFEBABE");
  assert.ok(readCalls.some((c) => c.path === "specs/cart.test.mjs:1..5"), "probe.promote must register promoted file via read tool");
  const promotedDisk = readFileSync(join(work, "specs/cart.test.mjs"), "utf8");
  assert.ok(promotedDisk.includes("assert.equal(add(2, 2), 4);"));

  // probe:cart frame exists in FrameStore
  const frames = getEvidenceStore(undefined, sessionId);
  assert.ok(frames.resolve("probe:cart"), "probe:cart must be persisted in FrameStore");

  // Read-only subagent MUST NOT promote
  const roPromote = await adapter.execute(
    "p1a-probe-promote-ro",
    {
      interpreter: "node",
      code: [
        'let err = "";',
        'try { const r = await probe.promote("cart", "specs/blocked.test.mjs"); if (r && r.ok === false) err = r.error; } catch (e) { err = e.message; }',
        "return { err };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ tools: [{ name: "read" }, { name: "codemode" }], executeTool }),
  );
  assert.notEqual(roPromote.isError, true);
  const roOut = JSON.parse(roPromote.content[0].text.trim());
  assert.match(roOut.err, /requires 'edit' or 'write'/i);
  assert.equal(existsSync(join(work, "specs/blocked.test.mjs")), false);

  // Python 3 probe.edit ({ replaceAll }) + probe.promote parity
  const pyProbe = await adapter.execute(
    "p1a-probe-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        'ed = jeito.probe.edit("cart", {"replaceAll": [["adds", "adds numbers"]]})',
        'pr = jeito.probe.promote("cart", "specs/cart-py.test.mjs")',
        'print(json.dumps({"edOk": ed.get("ok"), "prOk": pr.get("ok"), "hash": pr.get("hash")}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(pyProbe.isError, true, pyProbe.content.map((b) => b.text).join("\n"));
  const pyOut = JSON.parse(pyProbe.content[0].text.trim());
  assert.equal(pyOut.edOk, true);
  assert.equal(pyOut.prOk, true);
  assert.equal(pyOut.hash, "CAFEBABE");
  assert.ok(readFileSync(join(work, "specs/cart-py.test.mjs"), "utf8").includes("adds numbers"));
});

test("Piece 1A #6 (REAL ego-browser L3): ego.inspect (tokens, stateExpr, secret/password/textarea/contenteditable scrubbing, layoutCollisions) + destructive-rerender-safe ego.actSequence", async (t) => {
  const realBin = detectEgoBrowserBin();
  if (!realBin) {
    t.skip("ego-browser CLI not installed");
    return;
  }

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root { --color-accent: #2563eb; --radius-card: 12px; }
  body { font-family: system-ui, sans-serif; margin: 20px; }
  .card { border-radius: var(--radius-card); padding: 12px; border: 1px solid #cbd5e1; }
  .overlap-wrap { position: relative; width: 220px; height: 60px; margin-top: 12px; }
  .overlap-a { position: absolute; left: 0; top: 0; width: 120px; height: 40px; }
  .overlap-b { position: absolute; left: 20px; top: 5px; width: 120px; height: 40px; }
  [role="tab"][aria-selected="true"] { background: var(--color-accent); color: #fff; }
</style>
</head>
<body>
  <div id="search-host" class="card"></div>
  <div role="tablist" id="tabs">
    <button id="tab-0" role="tab" aria-selected="true" tabindex="0">Overview</button>
    <button id="tab-1" role="tab" aria-selected="false" tabindex="-1">Orders</button>
    <button id="tab-2" role="tab" aria-selected="false" tabindex="-1">Settings</button>
  </div>
  <div id="form-wrap">
    <label for="notes">Safe Form Heading</label>
    <input id="pwd" type="password" name="password" value="TOP_SECRET_PASS_999" />
    <input id="cc1" type="text" name="credit_card" value="4242-4242-4242-4242" />
    <input id="cc2" type="text" name="cardNumber" value="5500-1111-2222-3333" />
    <textarea id="notes">PRIVATE_TEXTAREA_BODY_888</textarea>
    <div id="ce" contenteditable="true">PRIVATE_CE_BODY_777</div>
  </div>
  <div class="overlap-wrap">
    <button id="btn-a" class="overlap-a">Primary Action</button>
    <button id="btn-b" class="overlap-b">Overlapping Action</button>
  </div>
  <script>
    window.__APP_STATE__ = {
      query: "",
      activeTab: 0,
      apiKey: "sk-ant-api03-SECRETKEY1234567890abcdef1234567890"
    };
    const host = document.getElementById("search-host");
    function renderSearch() {
      // Destructive synchronous rerender (tiny-jsx innerHTML = "" style) on every input event!
      host.innerHTML = "";
      const inp = document.createElement("input");
      inp.id = "search";
      inp.type = "text";
      inp.value = window.__APP_STATE__.query;
      inp.addEventListener("input", (e) => {
        window.__APP_STATE__.query = e.target.value;
        renderSearch();
      });
      host.appendChild(inp);
    }
    renderSearch();
    const tabs = [document.getElementById("tab-0"), document.getElementById("tab-1"), document.getElementById("tab-2")];
    document.getElementById("tabs").addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") {
        const next = (window.__APP_STATE__.activeTab + 1) % tabs.length;
        window.__APP_STATE__.activeTab = next;
        tabs.forEach((btn, i) => {
          btn.setAttribute("aria-selected", i === next ? "true" : "false");
          btn.setAttribute("tabindex", i === next ? "0" : "-1");
        });
        tabs[next].focus();
      }
    });
  </script>
</body>
</html>`;

  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  const { work, session, sessionId } = makeHarness(t);
  const sharedStore = getSharedCodemodeStore(session, undefined, sessionId);

  // 6a. ego.inspect
  const insp = await runEgoInspect(
    {
      url,
      tokens: ["--color-accent", "--radius-card"],
      selectors: ["#form-wrap", "#pwd", "#cc1", "#cc2", "#notes", "#ce", "#search", ".card"],
      styles: ["borderRadius"],
      stateExpr: "window.__APP_STATE__",
      checkLayout: true,
      cwd: work,
    },
    sharedStore,
  );
  assert.equal(insp.ok, true, insp.error || insp.stderr || insp.output);
  assert.equal(insp.tokens["--color-accent"], "#2563eb");
  assert.equal(insp.tokens["--radius-card"], "12px");
  assert.ok(insp.elements.some((e) => e.id === "search-host" && e.styles?.borderRadius === "12px"));
  assert.ok(insp.layoutCollisions.length > 0, `expected overlapping buttons to produce layoutCollisions, got: ${JSON.stringify(insp.layoutCollisions)}`);

  const serializedInspect = JSON.stringify(insp);
  const formWrapEl = insp.elements.find((e) => e.id === "form-wrap");
  assert.ok(formWrapEl, "ego.inspect must return #form-wrap container");
  assert.match(formWrapEl.text || "", /Safe Form Heading/);
  assert.match(formWrapEl.text || "", /\[REDACTED_SENSITIVE_FIELD\]/);
  assert.equal(serializedInspect.includes("TOP_SECRET_PASS_999"), false, "password value MUST be scrubbed");
  assert.equal(serializedInspect.includes("4242-4242-4242-4242"), false, "credit_card input value MUST be scrubbed without autocomplete=cc-number");
  assert.equal(serializedInspect.includes("5500-1111-2222-3333"), false, "cardNumber input value MUST be scrubbed without autocomplete=cc-number");
  assert.equal(serializedInspect.includes("PRIVATE_TEXTAREA_BODY_888"), false, "textarea content MUST be scrubbed (including inside #form-wrap)");
  assert.equal(serializedInspect.includes("PRIVATE_CE_BODY_777"), false, "contenteditable content MUST be scrubbed (including inside #form-wrap)");
  assert.equal(serializedInspect.includes("sk-ant-api03-SECRETKEY"), false, "stateExpr secret API key MUST be redacted");

  // NEW-BLOCKER-4: ego.snapshot() also scrubs credit_card & cardNumber values
  const snap = await runEgoSnapshot({ cwd: work }, sharedStore);
  assert.equal(snap.ok, true, snap.error || snap.stderr || snap.output);
  const serializedSnap = JSON.stringify(snap);
  assert.equal(serializedSnap.includes("4242-4242-4242-4242"), false, "ego.snapshot MUST scrub credit_card input");
  assert.equal(serializedSnap.includes("5500-1111-2222-3333"), false, "ego.snapshot MUST scrub cardNumber input");

  // 6b. ego.actSequence: destructive innerHTML="" rerender on fill + ArrowRight keyboard focus tracking
  const seq = await runEgoActSequence(
    [
      { selector: "#search", action: "fill", value: "osaka" },
      { selector: "#tab-0", action: "focus" },
      { action: "press", key: "ArrowRight" },
    ],
    {
      stateExpr: "window.__APP_STATE__",
      checkLayout: false,
      cwd: work,
    },
    sharedStore,
  );
  assert.equal(seq.ok, true, seq.error || JSON.stringify(seq.steps));
  assert.equal(seq.steps.length, 3);
  assert.equal(seq.steps[0].ok, true, "fill on synchronous innerHTML='' rerender must succeed");
  assert.equal(seq.steps[0].stateDelta?.query?.to, "osaka");
  assert.equal(seq.steps[2].ok, true, "ArrowRight keyboard step must succeed");
  assert.equal(seq.steps[2].activeElement?.id, "tab-1");
  assert.equal(seq.steps[2].stateDelta?.activeTab?.to, 1);
  assert.equal(JSON.stringify(seq).includes("sk-ant-api03-SECRETKEY"), false, "actSequence state must stay redacted");
});

test("Piece 1A #7 (BLOCKER-1 & BLOCKER-2): frames.pipe & probe.promote refuse symlinks (dangling, .env, outside, .ssh dir) across write & append", async (t) => {
  const { adapter, makeCtx, work, sessionId } = makeHarness(t);
  const outsideDir = mkdtempSync(join(tmpdir(), "jeito-p1a-out-"));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));

  const outsideSecret = join(outsideDir, "secret.txt");
  writeFileSync(outsideSecret, "OUTSIDE_SECRET_LINE\n");
  const outsideDangling = join(outsideDir, "does-not-exist.txt");

  writeFileSync(join(work, ".env"), "SECRET_KEY=ORIGINAL_ENV_VALUE\n");
  mkdirSync(join(work, ".ssh"), { recursive: true });

  symlinkSync(join(work, ".env"), join(work, "sym_append_env"));
  symlinkSync(join(work, ".env.local"), join(work, "sym_dangling_env"));
  symlinkSync(outsideSecret, join(work, "sym_append_outside"));
  symlinkSync(outsideDangling, join(work, "sym_dangling_outside"));
  symlinkSync(join(work, ".ssh"), join(work, "sym_ssh_dir"));

  const frames = getEvidenceStore(undefined, sessionId);
  frames.record("last:refs", { tool: "refs", text: "INJECTED_PAYLOAD_LINE" });

  // Seed a probe draft so we can test probe.promote against the same symlink traps
  writeFileSync(join(work, "demo.mjs"), "export const v = 1;\n");
  const seedCode = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("ok", () => assert.equal(1, 1));',
  ].join("\n");

  const res = await adapter.execute(
    "p1a-blocker12",
    {
      interpreter: "node",
      code: [
        `await probe.test(${JSON.stringify(seedCode)}, { id: "sec", near: "demo.mjs", baseDiff: false });`,
        `const tryPipe = async (dest, mode) => { try { const r = await frames.pipe("last:refs", dest, { mode }); return { ok: true, r }; } catch (e) { return { ok: false, err: e.message }; } };`,
        `const tryPromote = async (dest) => { try { const r = await probe.promote("sec", dest); return r && r.ok === false ? { ok: false, err: r.error } : { ok: true, r }; } catch (e) { return { ok: false, err: e.message }; } };`,
        `return {`,
        `  pipeEnvAppend: await tryPipe("sym_append_env", "append"),`,
        `  pipeEnvWrite: await tryPipe("sym_append_env", "write"),`,
        `  pipeDanglingEnvAppend: await tryPipe("sym_dangling_env", "append"),`,
        `  pipeOutAppend: await tryPipe("sym_append_outside", "append"),`,
        `  pipeOutWrite: await tryPipe("sym_append_outside", "write"),`,
        `  pipeDanglingOutWrite: await tryPipe("sym_dangling_outside", "write"),`,
        `  pipeSshDir: await tryPipe("sym_ssh_dir/authorized_keys", "write"),`,
        `  promEnv: await tryPromote("sym_append_env"),`,
        `  promDanglingEnv: await tryPromote("sym_dangling_env"),`,
        `  promOut: await tryPromote("sym_append_outside"),`,
        `  promDanglingOut: await tryPromote("sym_dangling_outside"),`,
        `  promSshDir: await tryPromote("sym_ssh_dir/authorized_keys"),`,
        `};`,
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  const out = JSON.parse(res.content[0].text.trim());
  for (const [k, v] of Object.entries(out)) {
    assert.equal(v.ok, false, `${k} MUST be refused, got: ${JSON.stringify(v)}`);
    assert.match(v.err, /symlink|secret|escapes/i, `${k} error should explain refusal, got: ${v.err}`);
  }
  assert.equal(readFileSync(join(work, ".env"), "utf8"), "SECRET_KEY=ORIGINAL_ENV_VALUE\n");
  assert.equal(readFileSync(outsideSecret, "utf8"), "OUTSIDE_SECRET_LINE\n");
  assert.equal(existsSync(join(work, ".env.local")), false);
  assert.equal(existsSync(outsideDangling), false);
  assert.equal(existsSync(join(work, ".ssh", "authorized_keys")), false);
});

test("Piece 1A #8 (BLOCKER-3, BLOCKER-4, Non-Blocker #2): Python shell.jobs self-deadlock guard, Python read rawText parity, & QuickJS/Node/Python tools.jobs({}) structured parity", async (t) => {
  const realNative = await loadRealQuickJsNative();
  const { adapter, makeCtx, session, work } = makeHarness(t, { native: realNative ?? makeStubNative() });
  writeFileSync(join(work, "main.ts"), "export const x = 1;\nexport const y = 2;\n");

  const executeTool = async (name, args) => {
    if (name === "read") {
      if (Array.isArray(args?.paths)) {
        return {
          toolCall: { id: "rd-batch", name: "read", arguments: args },
          result: {
            content: [{ type: "text", text: "batch" }],
            structuredContent: {
              ok: true,
              status: "success",
              files: [
                { ok: true, status: "success", path: "main.ts", hash: "1111AAAA", text: "[main.ts#1111AAAA]\n1:export const x = 1;\n2:export const y = 2;", raw: false },
                { ok: true, status: "success", path: "raw.txt", hash: "2222BBBB", text: "raw body line", raw: true },
              ],
            },
            details: {},
          },
          isError: false,
        };
      }
      const isRaw = typeof args?.path === "string" && args.path.endsWith(":raw");
      return {
        toolCall: { id: "rd-one", name: "read", arguments: args },
        result: {
          content: [{ type: "text", text: isRaw ? "export const x = 1;\nexport const y = 2;" : "[main.ts#1111AAAA]\n1:export const x = 1;\n2:export const y = 2;" }],
          structuredContent: isRaw
            ? { ok: true, status: "success", path: "main.ts", hash: "1111AAAA", text: "export const x = 1;\nexport const y = 2;", raw: true }
            : { ok: true, status: "success", path: "main.ts", hash: "1111AAAA", text: "[main.ts#1111AAAA]\n1:export const x = 1;\n2:export const y = 2;", raw: false },
          details: {},
        },
        isError: false,
      };
    }
    if (name === "jobs") {
      const res = await session.executeJobs(args ?? {});
      return { toolCall: { id: "j", name: "jobs", arguments: args }, result: res, isError: Boolean(res.isError) };
    }
    return { toolCall: { id: "x", name, arguments: args }, result: { content: [{ type: "text", text: "ok" }], details: {} }, isError: false };
  };

  // 8a. BLOCKER-4: Python read/tools("read")/batch/:raw rawText parity
  const pyRead = await adapter.execute(
    "p1a-py-rawtext",
    {
      interpreter: "python3",
      code: [
        "import json",
        'r1 = jeito.read("main.ts")',
        'r2 = jeito.tools("read", path="main.ts")',
        'r3 = jeito.read("main.ts:raw")',
        'rb = jeito.read(["main.ts", "raw.txt"])',
        'print(json.dumps({"r1": r1.get("rawText"), "r2": r2.get("rawText"), "r3": r3.get("rawText"), "b0": rb["files"][0].get("rawText"), "b1": rb["files"][1].get("rawText")}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  assert.notEqual(pyRead.isError, true, pyRead.content.map((b) => b.text).join("\n"));
  assert.deepEqual(JSON.parse(pyRead.content[0].text.trim()), {
    r1: "export const x = 1;\nexport const y = 2;",
    r2: "export const x = 1;\nexport const y = 2;",
    r3: "export const x = 1;\nexport const y = 2;",
    b0: "export const x = 1;\nexport const y = 2;",
    b1: "raw body line",
  });

  // 8b. BLOCKER-3 + NEW-BLOCKER-1: Python self-deadlock guard catches id, jobId, job, jobIds, and string ids BEFORE normalizeJobsArgs
  const t0 = Date.now();
  const bgPy = await adapter.execute(
    "p1a-py-self-deadlock",
    {
      interpreter: "python3",
      background: true,
      code: [
        "import json",
        "listing = jeito.jobs()",
        'self_id = listing["jobs"][0]["jobId"]',
        "def capture(fn):",
        "    try:",
        "        fn()",
        '        return ""',
        "    except Exception as e:",
        "        return str(e)",
        'errs = {',
        '    "bridgeId": capture(lambda: jeito.bridge("shell.jobs", {"id": self_id, "wait": 2})),',
        '    "bridgeJobId": capture(lambda: jeito.bridge("shell.jobs", {"jobId": self_id, "wait": 2})),',
        '    "jobId": capture(lambda: jeito.jobs(jobId=self_id, wait=2)),',
        '    "job": capture(lambda: jeito.jobs(job=self_id, wait=2)),',
        '    "jobIds": capture(lambda: jeito.jobs(jobIds=[self_id], wait=2)),',
        '    "idsStr": capture(lambda: jeito.jobs(ids=self_id, wait=2)),',
        "}",
        'print(json.dumps({"selfId": self_id, "errs": errs}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx({ executeTool }),
  );
  const bgJobId = bgPy.structuredContent?.jobId ?? bgPy.details?.jobId;
  assert.ok(bgJobId, `expected background Python job id, got: ${JSON.stringify(bgPy)}`);
  const settled = await session.executeJobs({ id: bgJobId, wait: 10 });
  const elapsedMs = Date.now() - t0;
  const pyOutText = settled.structuredContent?.nativeResult?.content?.[0]?.text ?? settled.structuredContent?.output ?? "";
  const pySelfOut = JSON.parse(pyOutText.slice(pyOutText.indexOf("{"), pyOutText.lastIndexOf("}") + 1));
  assert.equal(pySelfOut.selfId, bgJobId);
  for (const [variant, errMsg] of Object.entries(pySelfOut.errs)) {
    assert.match(errMsg, /Self-referential jobs wait.*disallowed/i, `Python variant ${variant} must reject self-deadlock, got: ${errMsg}`);
  }
  assert.ok(elapsedMs < 1900, `self-referential shell.jobs/jobs aliases must reject immediately without waiting 2s, took ${elapsedMs}ms`);

  // NEW-BLOCKER-1 (QuickJS): tools.jobs and __jeito_rt shell.jobs reject jobId/job/jobIds/string ids self-deadlock
  let hostSawSelfJob = false;
  const qjsSelfNative = {
    ...makeStubNative(),
    async execute(_id, _p, _sig, _upd, execCtx) {
      const listing = await execCtx.executeTool("jobs", {});
      const selfId = listing.result.structuredContent.jobs[0].jobId;
      const checks = {
        toolJobId: await execCtx.executeTool("jobs", { jobId: selfId, wait: 2 }),
        toolJob: await execCtx.executeTool("jobs", { job: selfId, wait: 2 }),
        toolJobIds: await execCtx.executeTool("jobs", { jobIds: [selfId], wait: 2 }),
        toolIdsStr: await execCtx.executeTool("jobs", { ids: selfId, wait: 2 }),
        rtJobId: await execCtx.executeTool("__jeito_rt", { op: "shell.jobs", args: { jobId: selfId, wait: 2 } }),
        rtJob: await execCtx.executeTool("__jeito_rt", { op: "shell.jobs", args: { job: selfId, wait: 2 } }),
        rtJobIds: await execCtx.executeTool("__jeito_rt", { op: "shell.jobs", args: { jobIds: [selfId], wait: 2 } }),
        rtIdsStr: await execCtx.executeTool("__jeito_rt", { op: "shell.jobs", args: { ids: selfId, wait: 2 } }),
      };
      const summary = Object.fromEntries(
        Object.entries(checks).map(([k, v]) => [k, { isError: Boolean(v.isError), text: v.result?.content?.[0]?.text ?? "" }]),
      );
      return { content: [{ type: "text", text: JSON.stringify({ selfId, summary }) }], details: {} };
    },
  };
  const qjsSelfAdapter = createCodemodeAdapter(qjsSelfNative, session, { sessionKey: `qjs-self-${Date.now()}` });
  const qjsSelfBg = await qjsSelfAdapter.execute(
    "p1a-qjs-self-deadlock",
    { background: true, code: "return 1;" },
    undefined,
    undefined,
    makeCtx({
      executeTool: async (name, args) => {
        if (name === "jobs" && args && Object.keys(args).length > 0) hostSawSelfJob = true;
        return executeTool(name, args);
      },
    }),
  );
  const qjsSelfJobId = qjsSelfBg.structuredContent?.jobId ?? qjsSelfBg.details?.jobId;
  assert.ok(qjsSelfJobId);
  const qjsSelfSettled = await session.executeJobs({ id: qjsSelfJobId, wait: 10 });
  assert.equal(hostSawSelfJob, false, "QuickJS self-deadlock aliases must reject before reaching host executeTool");
  const qjsSelfOut = JSON.parse(qjsSelfSettled.structuredContent.nativeResult.content[0].text);
  assert.equal(qjsSelfOut.selfId, qjsSelfJobId);
  for (const [variant, res] of Object.entries(qjsSelfOut.summary)) {
    assert.equal(res.isError, true, `QuickJS variant ${variant} must be isError:true`);
    assert.match(res.text, /Self-referential jobs wait.*disallowed/i, `QuickJS variant ${variant} must reject self-deadlock, got: ${res.text}`);
  }

  // 8c. Non-Blocker #2: tools.jobs({}) returns structured { ok, status, jobs, text } in QuickJS, Node 24, and Python 3
  const checkJobsShape = (obj, label) => {
    assert.equal(typeof obj, "object", `${label}: tools.jobs({}) must return an object, got ${typeof obj}: ${JSON.stringify(obj)}`);
    assert.equal(obj.ok, true, `${label}: ok must be true`);
    assert.equal(typeof obj.status, "string", `${label}: status must be string`);
    assert.ok(Array.isArray(obj.jobs), `${label}: jobs must be array`);
    assert.equal(typeof obj.text, "string", `${label}: text must be string`);
  };

  const nodeJobsRes = await adapter.execute("p1a-jobs-node", { interpreter: "node", code: "return await tools.jobs({});" }, undefined, undefined, makeCtx({ executeTool }));
  assert.notEqual(nodeJobsRes.isError, true);
  checkJobsShape(JSON.parse(nodeJobsRes.content[0].text.trim()), "Node 24");

  const pyJobsRes = await adapter.execute("p1a-jobs-py", { interpreter: "python3", code: "import json\nprint(json.dumps(jeito.jobs()))" }, undefined, undefined, makeCtx({ executeTool }));
  assert.notEqual(pyJobsRes.isError, true);
  checkJobsShape(JSON.parse(pyJobsRes.content[0].text.trim()), "Python 3");

  if (realNative) {
    const qjsJobsRes = await adapter.execute("p1a-jobs-qjs", { code: "return await tools.jobs({});" }, undefined, undefined, makeCtx({ executeTool }));
    assert.notEqual(qjsJobsRes.isError, true, qjsJobsRes.content.map((b) => b.text).join("\n"));
    const qjsText = qjsJobsRes.content.map((b) => b.text).join("\n");
    checkJobsShape(JSON.parse(qjsText.slice(qjsText.indexOf("{"))), "QuickJS");
  }
});

test("Piece 1A #9 (F6): sessions.errors ignores read/grep ERROR EXIT text, sessions.turns includeThinking + thinkingChars + redaction, & fs.readJsonl on sessions path", async (t) => {
  const { adapter, makeCtx } = makeHarness(t);
  const piAgentDir = mkdtempSync(join(tmpdir(), "jeito-p1a-agent-"));
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piAgentDir;
  t.after(() => {
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    rmSync(piAgentDir, { recursive: true, force: true });
  });

  const sessDir = join(piAgentDir, "sessions", "--demo-proj--");
  mkdirSync(sessDir, { recursive: true });
  const sessPath = join(sessDir, "2026-12-01T10-00-00-000Z_f6-telemetry.jsonl");
  const rows = [
    { type: "session", id: "f6-telemetry", cwd: "/tmp/demo", timestamp: "2026-12-01T10:00:00.000Z" },
    { type: "message", timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: "inspect errors" } },
    {
      type: "message",
      timestamp: "2026-12-01T10:00:02.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspecting logs with secret sk-ant-api03-THINKINGSECRET1234567890abcdef and planning the clean fix." },
          { type: "text", text: "Reading fixtures now." },
          { type: "toolCall", id: "tc-read-ok", name: "read", arguments: { path: "fixture.log" } },
          { type: "toolCall", id: "tc-grep-ok", name: "grep", arguments: { pattern: "EXIT" } },
          { type: "toolCall", id: "tc-bash-err", name: "bash", arguments: { command: "node fail.js" } },
          { type: "toolCall", id: "tc-read-err", name: "read", arguments: { path: "missing.ts" } },
        ],
      },
    },
    // False-positive trap 1: read returning "ERROR EXIT 7" and "TypeError:" with isError: false
    { type: "message", message: { role: "toolResult", toolCallId: "tc-read-ok", toolName: "read", isError: false, content: [{ type: "text", text: "1:ERROR EXIT 7\n2:TypeError: fixture line\n3:FAIL fake" }] } },
    // False-positive trap 2: grep returning "Error: boom" and "EXIT 2" with isError: false
    { type: "message", message: { role: "toolResult", toolCallId: "tc-grep-ok", toolName: "grep", isError: false, content: [{ type: "text", text: "src/a.ts:10: Error: boom EXIT 2" }] } },
    // Real error 1: bash with TypeError text even when isError is falsy
    { type: "message", message: { role: "toolResult", toolCallId: "tc-bash-err", toolName: "bash", isError: false, content: [{ type: "text", text: "TypeError: real bash failure" }] } },
    // Real error 2: read with explicit isError: true
    { type: "message", message: { role: "toolResult", toolCallId: "tc-read-err", toolName: "read", isError: true, content: [{ type: "text", text: "File not found: missing.ts" }] } },
  ];
  writeFileSync(sessPath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);

  const res = await adapter.execute(
    "p1a-f6-telemetry",
    {
      interpreter: "node",
      code: [
        'const dig = await sessions.digest("f6-telemetry");',
        'const errs = await sessions.errors("f6-telemetry");',
        'const turnsDefault = await sessions.turns("f6-telemetry", { from: 1, to: 10 });',
        'const turnsThinking = await sessions.turns("f6-telemetry", { from: 1, to: 10, includeThinking: true, maxChars: 90 });',
        `const jsonlAbs = await fs.readJsonl(${JSON.stringify(sessPath)});`,
        `const jsonlObj = await fs.readJsonl({ path: ${JSON.stringify(sessPath)} }, { limit: 2 });`,
        `const existsOk = await fs.exists(${JSON.stringify(sessPath)});`,
        "return { dig, errs, turnsDefault, turnsThinking, jsonlAbsCount: jsonlAbs.rows.length, jsonlObjCount: jsonlObj.rows.length, existsOk };",
      ].join("\n"),
    },
    undefined,
    undefined,
    makeCtx(),
  );
  assert.notEqual(res.isError, true, res.content.map((b) => b.text).join("\n"));
  const out = JSON.parse(res.content[0].text.trim());

  // sessions.errors & sessions.digest must ignore read/grep ERROR EXIT text
  assert.equal(out.errs.totalErrors, 2, `expected exactly 2 real errors, got: ${JSON.stringify(out.errs.errors)}`);
  assert.deepEqual(out.errs.errors.map((e) => e.toolName), ["bash", "read"]);
  assert.equal(out.errs.errors[1].isError, true);
  assert.equal(out.dig.errorCount, 2);
  assert.equal(out.dig.nonZeroExitCount, 0, "EXIT 7 inside read content must not increment nonZeroExitCount");

  // sessions.turns default vs includeThinking: true
  const defAsst = out.turnsDefault.turns.find((t) => t.role === "assistant");
  const thAsst = out.turnsThinking.turns.find((t) => t.role === "assistant");
  assert.ok(defAsst && typeof defAsst.thinkingChars === "number" && defAsst.thinkingChars > 20);
  assert.equal(defAsst.thinkingPreview, undefined, "thinkingPreview must be omitted when includeThinking is false/default");
  assert.ok(thAsst && typeof thAsst.thinkingChars === "number" && thAsst.thinkingChars === defAsst.thinkingChars);
  assert.equal(typeof thAsst.thinkingPreview, "string");
  assert.ok(thAsst.thinkingPreview.length <= 90, `thinkingPreview must respect maxChars=90, got ${thAsst.thinkingPreview.length}`);
  assert.match(thAsst.thinkingPreview, /Inspecting logs/);
  assert.equal(thAsst.thinkingPreview.includes("sk-ant-api03-THINKINGSECRET"), false, "thinkingPreview MUST be redacted via redactSecretsText");

  // fs.readJsonl & fs.exists on sessions path resolve deterministically on first call
  assert.equal(out.jsonlAbsCount, rows.length);
  assert.equal(out.jsonlObjCount, 2);
  assert.equal(out.existsOk, true);
});

test("Piece 1A #10: ego.run host-boundary secret redaction, __egoWrapPage (audit/styles/rerender-safe fill/native bind), & auto consoleErrors/failedRequests", async (t) => {
  const work = mkdtempSync(join(tmpdir(), "jeito-p1a-ego-wrap-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Build an executable fake ego-browser binary that runs the real buildEgoWrapperScript
  // against a class-with-private-fields Page/Task mock (proving fn.bind(target) prevents Illegal invocation)
  // and a DOM-like in-page evaluator for audit/styles/fill testing!
  const fakeEgoBin = join(work, "fake-ego-bin.mjs");
  const fakeEgoSrc = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import vm from "node:vm";

const stdinScript = readFileSync(0, "utf8");

// Minimal DOM fixture supporting audit(), styles(), and rerender-safe fill()
function makeDomEnv() {
  let inputEvents = 0;
  let changeEvents = 0;
  const makeEl = (spec) => {
    const attrs = { ...(spec.attrs || {}) };
    const el = {
      nodeType: 1,
      tagName: (spec.tag || "div").toUpperCase(),
      id: spec.id || "",
      type: spec.type || attrs.type || "",
      value: spec.value ?? "",
      textContent: spec.text || "",
      disabled: Boolean(spec.disabled),
      isContentEditable: Boolean(spec.contenteditable),
      children: [],
      childNodes: spec.text ? [{ nodeType: 3, nodeValue: spec.text }] : [],
      attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : (k === "id" ? el.id : null); },
      setAttribute(k, v) { attrs[k] = String(v); },
      getBoundingClientRect() { return spec.rect || { x: 10, y: 10, left: 10, top: 10, width: 120, height: 32, right: 130, bottom: 42 }; },
      contains(other) { return other === el; },
      closest() { return null; },
      matches() { return false; },
      dispatchEvent(ev) {
        if (ev?.type === "input") inputEvents++;
        if (ev?.type === "change") changeEvents++;
        return true;
      },
      _styles: {
        display: "block", visibility: "visible", opacity: "1", position: "relative",
        width: "120px", height: "32px", color: "rgb(17, 24, 39)", backgroundColor: "rgb(255, 255, 255)",
        borderColor: "rgb(209, 213, 219)", borderRadius: "8px", padding: "8px", gap: "12px",
        fontSize: "14px", zIndex: "1",
        ...(spec.styles || {}),
      },
    };
    return el;
  };

  const rootStyles = { "--brand": "#2563eb", "--surface": "#ffffff", length: 2, 0: "--brand", 1: "--surface" };
  const docEl = {
    tagName: "HTML",
    clientWidth: 1280,
    clientHeight: 800,
    style: rootStyles,
    getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 }; },
    _styles: rootStyles,
  };

  const pwdInput = makeEl({ tag: "input", id: "pwd", type: "password", value: "my-top-secret-password", attrs: { type: "password", name: "password" } });
  const ccInput = makeEl({ tag: "input", id: "cc", type: "text", value: "4111-1111-1111-1111", attrs: { autocomplete: "cc-number", name: "card" } });
  const otpInput = makeEl({ tag: "input", id: "otp", type: "text", value: "998877", attrs: { autocomplete: "one-time-code" } });
  const apiKeyInput = makeEl({ tag: "input", id: "key", type: "text", value: "sk-proj-HIDDEN1234567890abcdef", attrs: { name: "api_key" } });
  const notesArea = makeEl({ tag: "textarea", id: "notes", value: "private journal text", attrs: { name: "notes" } });
  const richDiv = makeEl({ tag: "div", id: "rich", text: "sensitive editable body", contenteditable: true, attrs: { contenteditable: "true" } });
  const nameInput = makeEl({ tag: "input", id: "name", type: "text", value: "Alice", attrs: { name: "displayName" } });
  const tinyInput = makeEl({ tag: "input", id: "tiny-rerender", type: "text", value: "initial", attrs: { name: "tiny" } });
  const reactInput = makeEl({ tag: "input", id: "react-controlled", type: "text", value: "old-val", attrs: { name: "react" } });
  const btn = makeEl({ tag: "button", id: "save-btn", text: "Save", styles: { backgroundColor: "rgb(37, 99, 235)" } });
  const allEls = [pwdInput, ccInput, otpInput, apiKeyInput, notesArea, richDiv, nameInput, tinyInput, reactInput, btn];

  const bySelector = {
    "#pwd": pwdInput,
    "#cc": ccInput,
    "#otp": otpInput,
    "#key": apiKeyInput,
    "#notes": notesArea,
    "#rich": richDiv,
    "#name": nameInput,
    "#tiny-rerender": tinyInput,
    "#react-controlled": reactInput,
    "#save-btn": btn,
    "button": btn,
  };

  const document = {
    title: "Audit Demo",
    documentElement: docEl,
    activeElement: pwdInput,
    styleSheets: [],
    body: {
      tagName: "BODY",
      style: { length: 0 },
      querySelectorAll(sel) {
        if (sel === ".card") return [btn, nameInput];
        if (sel.includes("button")) return allEls;
        return [];
      },
    },
    querySelector(sel) { return bySelector[sel] || null; },
    querySelectorAll(sel) {
      if (sel === ".card") return [btn, nameInput];
      if (bySelector[sel]) return [bySelector[sel]];
      return allEls;
    },
    elementFromPoint() { return null; },
  };
  const toCamel = (p) => String(p).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const getComputedStyle = (el) => {
    const map = el?._styles || {};
    return new Proxy(map, {
      get(t, prop) {
        if (prop === "getPropertyValue") return (k) => String(t[k] ?? t[toCamel(k)] ?? "");
        return t[prop] ?? "";
      },
    });
  };
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle,
    addEventListener() {},
    console: { error() {} },
  };
  class MockInputEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  class MockEvent { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  return {
    document,
    window: windowObj,
    location: { href: "http://127.0.0.1:4173/demo" },
    getComputedStyle,
    InputEvent: MockInputEvent,
    Event: MockEvent,
    getCounters: () => ({ inputEvents, changeEvents }),
    incInput: () => { inputEvents++; },
    tinyInput,
    reactInput,
  };
}

class NativePage {
  #secretSlot = "native-slot-ok";
  #listeners = new Map();
  #dom;
  label;
  constructor(label, dom) { this.label = label; this.#dom = dom; }
  on(ev, fn) {
    if (!this.#listeners.has(ev)) this.#listeners.set(ev, []);
    this.#listeners.get(ev).push(fn);
  }
  emit(ev, payload) { for (const fn of this.#listeners.get(ev) || []) fn(payload); }
  pingPrivate() { return this.#secretSlot; }
  async addInitScript() {}
  async evaluate(fn, arg) {
    const src = "(" + fn.toString() + ")(__arg__)";
    const ctx = vm.createContext({
      __arg__: arg,
      document: this.#dom.document,
      window: this.#dom.window,
      location: this.#dom.location,
      getComputedStyle: this.#dom.getComputedStyle,
      InputEvent: this.#dom.InputEvent,
      Event: this.#dom.Event,
      console,
    });
    return vm.runInContext(src, ctx);
  }
  async fill(sel, val) {
    if (sel === "#missing") {
      throw new Error("TimeoutError: waiting for selector '#missing' failed");
    }
    if (sel === "#tiny-rerender") {
      // Simulate synchronous tiny-jsx rerender: input fires once, new DOM node already has val, then Playwright throws verifyFillOutcome
      this.#dom.tinyInput.value = String(val);
      this.#dom.incInput();
      throw new Error("verifyFillOutcome: element detached from DOM");
    }
    if (sel === "#react-controlled") {
      // Detached BEFORE value applied -> recovery must set value & dispatch input + change!
      throw new Error("Element is not connected");
    }
    if (sel === "#vanished") {
      throw new Error("Element is not connected");
    }
    const el = this.#dom.document.querySelector(sel);
    if (!el) throw new Error("No node found for selector: " + sel);
    el.value = String(val);
  }
  getFillMetrics() {
    return {
      ...this.#dom.getCounters(),
      tinyValue: this.#dom.tinyInput.value,
      reactValue: this.#dom.reactInput.value,
    };
  }
}

class NativeTask {
  #spaceId = 42;
  #pages = new Map();
  constructor() {
    this.#pages.set("p1", new NativePage("p1", makeDomEnv()));
  }
  get spaceId() { return this.#spaceId; }
  async pages() { return [...this.#pages.keys()]; }
  page(label) { return this.#pages.get(label); }
  async newPage() {
    const p = new NativePage("p2", makeDomEnv());
    this.#pages.set("p2", p);
    return p;
  }
  async adopt(p) { return p; }
}

const taskInst = new NativeTask();
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runner = new AsyncFunction("listTaskSpaces", "taskSpace", stdinScript);
await runner(
  async () => [{ id: 42, name: "jeito-codemode-task", ownership: "agent" }],
  async () => taskInst,
);
`;
  writeFileSync(fakeEgoBin, fakeEgoSrc, "utf8");
  chmodSync(fakeEgoBin, 0o755);

  const { session } = makeHarness(t);
  const sharedStore = getSharedCodemodeStore(session, { cwd: work });

  // 10a. Security redaction + audit() + styles() + rerender-safe fill() + native private-field binding + auto consoleErrors/failedRequests
  const res = await runEgoBrowser(
    `
      const slot = page.pingPrivate();
      const p2 = await task.newPage();
      const p2HasHelpers = typeof p2.audit === "function" && typeof p2.styles === "function" && p2.pingPrivate() === "native-slot-ok";
      const p1ViaTask = task.page("p1");
      const p1HasHelpers = typeof p1ViaTask.audit === "function";

      // Emit console.error, HTTP 500 response, and requestfailed on page
      page.emit("console", { type: () => "error", text: () => "boom with Bearer topsecretconsole12345" });
      page.emit("response", { status: () => 502, url: () => "https://api.example.test/v1?api_key=leak123", request: () => ({ method: () => "POST" }) });
      page.emit("requestfailed", { url: () => "https://cdn.example.test/app.js", method: () => "GET", failure: () => ({ errorText: "net::ERR_CONNECTION_REFUSED" }) });

      const auditRes = await page.audit();
      const defaultStyles = await page.styles("#save-btn");
      const rootTokens = await page.styles(":root", ["--brand", "--surface"]);
      const allCards = await page.styles(".card", ["display"], { all: true });
      const missingStyle = await page.styles("#does-not-exist");

      // Rerender-safe fill tests:
      // (1) Missing selector TimeoutError MUST re-throw!
      let missingThrew = "";
      try { await page.fill("#missing", "abc"); } catch (e) { missingThrew = String(e.message || e); }
      // (2) Detached & truly vanished from DOM MUST re-throw!
      let vanishedThrew = "";
      try { await page.fill("#vanished", "abc"); } catch (e) { vanishedThrew = String(e.message || e); }
      // (3) tiny-jsx synchronous rerender: value already matches -> NO double-firing!
      await page.fill("#tiny-rerender", "hello-tiny");
      const afterTiny = page.getFillMetrics();
      // (4) React detached before value applied -> native setter + input/change dispatched!
      await page.fill("#react-controlled", "hello-react");
      const afterReact = page.getFillMetrics();

      console.log("stdout leak sk-ant-api03-STDOUTSECRET1234567890abcd");
      console.error("stderr leak Bearer STDERRSECRET1234567890");

      return {
        slot,
        p2HasHelpers,
        p1HasHelpers,
        auditRes,
        defaultStyles,
        rootTokens,
        allCardsCount: Array.isArray(allCards) ? allCards.length : -1,
        missingStyle,
        missingThrew,
        vanishedThrew,
        afterTiny,
        afterReact,
        leakedSecrets: {
          apiKey: "sk-proj-" + "SUPERSECRETVALUE1234567890abcd",
          token: "ghp_" + "1234567890abcdefghij123456",
          header: "Bearer " + "HEADERSECRETVALUE12345678",
        },
      };
    `,
    { bin: fakeEgoBin, cwd: work },
    sharedStore,
  );

  assert.equal(res.ok, true, `ego.run failed: ${res.error}\nstderr=${res.stderr}`);
  // Critical host-boundary redaction on value, output, and stderr!
  const valJson = JSON.stringify(res.value);
  assert.equal(valJson.includes("SUPERSECRETVALUE"), false, "value must redact apiKey secret");
  assert.equal(valJson.includes("ghp_1234567890"), false, "value must redact ghp token");
  assert.equal(valJson.includes("HEADERSECRETVALUE"), false, "value must redact Bearer header");
  assert.equal(res.output.includes("STDOUTSECRET"), false, "output must redact stdout secrets");
  assert.equal((res.stderr || "").includes("STDERRSECRET"), false, "stderr must redact stderr secrets");

  const v = res.value;
  assert.equal(v.slot, "native-slot-ok");
  assert.equal(v.p2HasHelpers, true);
  assert.equal(v.p1HasHelpers, true);

  // page.audit() scrubbing verification
  assert.equal(v.auditRes.ok, true);
  assert.equal(v.auditRes.tokens["--brand"], "#2563eb");
  const byId = Object.fromEntries(v.auditRes.elements.map((e) => [e.id, e]));
  assert.equal(byId.pwd.value, "[REDACTED]");
  assert.equal(byId.cc.value, "[REDACTED]", "autocomplete=cc-number must be scrubbed");
  assert.equal(byId.otp.value, "[REDACTED]", "autocomplete=one-time-code must be scrubbed");
  assert.equal(byId.key.value, "[REDACTED]", "name=api_key must be scrubbed");
  assert.equal(byId.notes.value, "[REDACTED]", "textarea must be scrubbed");
  assert.equal(byId.rich.text, "[REDACTED]", "contenteditable must be scrubbed");
  assert.equal(byId.name.value, "Alice", "non-sensitive input stays visible");
  assert.equal(v.auditRes.activeElement?.value, "[REDACTED]", "activeElement password must be scrubbed");
  assert.ok(Array.isArray(v.auditRes.consoleErrors) && v.auditRes.consoleErrors.length >= 1);
  assert.ok(Array.isArray(v.auditRes.failedRequests) && v.auditRes.failedRequests.length >= 2);

  // page.styles() verification (14 default keys, :root CSS vars, opts.all, unmatched)
  assert.equal(v.defaultStyles.matched, true);
  assert.equal(v.defaultStyles.hidden, false);
  assert.equal(Object.keys(v.defaultStyles.styles).length, 14);
  assert.equal(v.defaultStyles.styles.backgroundColor, "rgb(37, 99, 235)");
  assert.equal(v.rootTokens.styles["--brand"], "#2563eb");
  assert.equal(v.rootTokens.styles["--surface"], "#ffffff");
  assert.equal(v.allCardsCount, 2);
  assert.equal(v.missingStyle.matched, false);

  // Rerender-safe page.fill() verification
  assert.match(v.missingThrew, /TimeoutError/, "TimeoutError on missing selector must re-throw");
  assert.match(v.vanishedThrew, /not connected/, "detached selector missing from DOM must re-throw");
  assert.equal(v.afterTiny.tinyValue, "hello-tiny");
  assert.equal(v.afterTiny.inputEvents, 1, "tiny-jsx synchronous rerender must NOT double-fire input event");
  assert.equal(v.afterTiny.changeEvents, 0, "tiny-jsx synchronous rerender must NOT fire redundant change event");
  assert.equal(v.afterReact.reactValue, "hello-react", "React detached fill must recover via native setter");
  assert.equal(v.afterReact.inputEvents, 2, "React recovery must dispatch input event");
  assert.equal(v.afterReact.changeEvents, 1, "React recovery must dispatch change event");

  // Auto error/network capture on EgoRunResult
  assert.equal(res.consoleErrors.length, 1);
  assert.equal(res.consoleErrors[0].includes("topsecretconsole"), false, "consoleErrors must be secret-redacted");
  assert.equal(res.failedRequests.length, 2);
  assert.ok(res.failedRequests.some((r) => r.status === 502 && r.method === "POST" && !String(r.url).includes("leak123")));
  assert.ok(res.failedRequests.some((r) => r.failure === "net::ERR_CONNECTION_REFUSED" && r.url?.includes("cdn.example.test")));

  // 10b. Clean run returns consoleErrors: [], failedRequests: [], and preserves pageErrors === undefined
  const cleanRes = await runEgoBrowser(`return { ok: true };`, { bin: fakeEgoBin, cwd: work }, sharedStore);
  assert.equal(cleanRes.ok, true);
  assert.deepEqual(cleanRes.consoleErrors, []);
  assert.deepEqual(cleanRes.failedRequests, []);
  assert.equal(cleanRes.pageErrors, undefined);
});

test("Piece 1A #11: Bare // @patch + inline #HASH context, 1-arg probe.promote, frames.last + $last, verify.race, probe.diff(:), probe.why({at,cmd}), top-level edit/write/lsp_validate/jobs, smart diff(), docs_search(q,scope), s1.rank(xs,r,topK), & ev_xxx Keys manifest", async (t) => {
  const realNative = await loadRealQuickJsNative();
  const { adapter, session, work, makeCtx } = makeHarness(t, { native: realNative ?? makeStubNative() });

  // 11a. Bare // @patch, //@patch, // @patch last, // @patch cm-3 #HASH, & inline [cm-N#HASH] ±5 lines on failure
  const cellSrc = Array.from({ length: 12 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n");
  const cellHash = computeCellHash(cellSrc);
  assert.equal(codemodePatchCellId("// @patch\n-const v2 = 2;\n+const v2 = 20;"), "_last");
  assert.equal(codemodePatchCellId("//@patch\n-const v2 = 2;\n+const v2 = 20;"), "_last");
  assert.equal(codemodePatchCellId("// @patch last\n-const v2 = 2;\n+const v2 = 20;"), "_last");
  assert.equal(codemodePatchCellId(`// @patch cm-3 #${cellHash}\n-const v2 = 2;\n+const v2 = 20;`), "cm-3");
  assert.equal(
    expandCodemodePatch("// @patch\n-const v2 = 2;\n+const v2 = 20;", (id) => (id === "_last" ? cellSrc : undefined)).split("\n")[1],
    "const v2 = 20;",
  );
  assert.equal(
    expandCodemodePatch(`// @patch cm-3 #${cellHash}\nREPLACE 2:\n+const v2 = 99;`, (id) => (id === "cm-3" ? cellSrc : undefined)).split("\n")[1],
    "const v2 = 99;",
  );
  assert.throws(
    () => expandCodemodePatch("// @patch cm-3 #DEADBEEF\nREPLACE 7:\n+const v7 = 77;", () => cellSrc),
    (err) => err.message.includes(`[cm-3#${cellHash}]`) && err.message.includes("7: const v7 = 7;"),
  );
  assert.throws(
    () => expandCodemodePatch("// @patch cm-3\nREPLACE MATCH:\n-const nonexistent = 0;\n+const ok = 1;", () => cellSrc),
    (err) => err.message.includes(`[cm-3#${cellHash}]`) && err.message.includes("1: const v1 = 1;"),
  );

  // Bare # @patch in bash
  const b1 = await session.executeBash({ command: "echo alpha\necho beta" }, undefined, { cwd: work });
  assert.notEqual(b1.isError, true);
  const b2 = await session.executeBash({ command: "# @patch\n-echo beta\n+echo gamma" }, undefined, { cwd: work });
  assert.notEqual(b2.isError, true);
  assert.match(b2.content[0].text, /gamma/);
  // 11b. NOTEBOOK_GLOBAL_DENYLIST includes edit, write, lsp_validate, jobs, $last
  for (const sym of ["edit", "write", "lsp_validate", "jobs", "$last"]) {
    assert.equal(NOTEBOOK_GLOBAL_DENYLIST.has(sym), true, `NOTEBOOK_GLOBAL_DENYLIST must include ${sym}`);
  }

  // 11c. NEW-BLOCKER-3: ev_xxx spill manifest merges item/key counts into _keyBytes line and stays strictly 3-4 lines
  const evStore = new EvidenceStore(`p1a-keys-${Date.now()}`);
  const evMeta = evStore.put({
    matches: Array.from({ length: 42 }, (_, i) => ({ line: i + 1, text: `hit-${i}` })),
    summary: "ok",
    meta: { a: 1, b: 2, c: 3 },
  }, { label: "grep-spill" });
  const manifest = formatEvidenceManifest(evMeta, false, { hasBridge: true });
  const manifestLines = manifest.split("\n");
  assert.ok(manifestLines.length >= 3 && manifestLines.length <= 4, `manifest must stay 3-4 lines, got ${manifestLines.length}:\n${manifest}`);
  assert.doesNotMatch(manifest, /^Keys:/m, "must not emit a separate 5th Keys: line");
  assert.match(manifest, /^_keyBytes:.*matches=\d+B\(42 items\)/m, `expected merged item count in _keyBytes line:\n${manifest}`);
  assert.match(manifest, /meta=\d+B\(3 keys\)/, `expected merged key count in _keyBytes line:\n${manifest}`);
  const textEvMeta = evStore.put("plain text spill body\nline 2\n", { label: "text-spill" });
  assert.equal(formatEvidenceManifest(textEvMeta, false, { hasBridge: true }).split("\n").length, 3);

  // 11d. End-to-end Node 24 + Python 3 execution for:
  // 1-arg probe.promote, frames.last + $last/jeito.last, verify.race, probe.diff(:), probe.why({at,cmd}),
  // top-level edit/write/lsp_validate/jobs, smart diff(), docs_search(q, scope), s1.rank(xs, r, topK)
  writeFileSync(join(work, "existing-file.txt"), "hello\n", "utf8");
  writeFileSync(join(work, "calc.mjs"), "export function addOne(n) { return n + 1; }\n", "utf8");
  writeFileSync(join(work, "gate.mjs"), "export function runGate(x) {\n  const doubled = x * 2;\n  return doubled > 5;\n}\n", "utf8");
  writeFileSync(join(work, "run-gate.mjs"), 'import { runGate } from "./gate.mjs";\nconsole.log(runGate(4));\n', "utf8");
  execFileSync("git", ["init", "-q"], { cwd: work });
  execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: work });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: work });
  execFileSync("git", ["add", "."], { cwd: work });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: work });
  writeFileSync(join(work, "calc.mjs"), "export function addOne(n) { return n + 2; }\n", "utf8");

  // Seed a recorded bash frame in FrameStore so frames.last("bash") and frames.last() resolve
  const fStore = getEvidenceStore(makeCtx());
  fStore.record({ kind: "tool", tool: "bash", trust: "tool", payload: "last-bash-output-token-77" });

  const capturedCalls = [];
  const makeToolRes = (name, args, text, structuredContent) => ({
    toolCall: { id: `tc-${capturedCalls.length}`, name, arguments: args },
    result: { content: [{ type: "text", text }], structuredContent },
    isError: false,
  });
  const executeTool = async (name, args) => {
    capturedCalls.push({ name, args });
    if (name === "edit") return makeToolRes(name, args, "edited", { ok: true, edited: args.input, verify: args.verify });
    if (name === "write") return makeToolRes(name, args, "written", { ok: true, path: args.path, overwrite: args.overwrite });
    if (name === "lsp_validate") return makeToolRes(name, args, "lsp ok", { ok: true, paths: args.paths });
    if (name === "jobs") return makeToolRes(name, args, "No active jobs.", { ok: true, status: "inspected", jobs: [], text: "No active jobs." });
    if (name === "diff") return makeToolRes(name, args, "diff ok", { ok: true, received: args });
    if (name === "docs_search") return makeToolRes(name, args, "docs ok", { ok: true, received: args });
    return makeToolRes(name, args, "ok", { ok: true });
  };
  const objSchema = { type: "object", additionalProperties: true };
  const ctx = makeCtx({
    executeTool,
    tools: [
      { name: "read", parameters: objSchema, outputSchema: objSchema },
      { name: "refs", parameters: objSchema, outputSchema: objSchema },
      { name: "grep", parameters: objSchema, outputSchema: objSchema },
      { name: "edit", parameters: objSchema, outputSchema: objSchema },
      { name: "write", parameters: objSchema, outputSchema: objSchema },
      { name: "lsp_validate", parameters: objSchema, outputSchema: objSchema },
      { name: "diff", parameters: objSchema, outputSchema: objSchema },
      { name: "docs_search", parameters: objSchema, outputSchema: objSchema },
      { name: "bash", parameters: objSchema, outputSchema: objSchema },
      { name: "jobs", parameters: objSchema, outputSchema: objSchema },
    ],
  });
  const cell1 = await adapter.execute("p1a-11-c1", { interpreter: "node", code: "return { marker: 'from-cell-1', count: 42 };" }, undefined, undefined, ctx);
  assert.notEqual(cell1.isError, true);

  const cell2 = await adapter.execute(
    "p1a-11-c2",
    {
      interpreter: "node",
      code: [
        "const prevVal = $last;",
        'const lastBash = await frames.last("bash");',
        "const lastAny = await frames.last();",
        'await probe.test("import assert from \\"node:assert/strict\\"; assert.equal(1 + 1, 2);", { id: "draft-1" });',
        'const promo1 = await probe.promote("promoted-one-arg.test.mjs");',
        'const promo2 = await probe.promote("draft-1", "promoted-two-arg.test.mjs", { overwrite: true });',
        'const raceRes = await verify.race("node -e \\"require(\'node:fs\').appendFileSync(\'race-touch.log\', \'x\')\\"", { actors: 2, schedules: 2, stallThresholdMs: 120 });',
        'const diffSingleColon = await probe.diff("calc.mjs:addOne");',
        'const whyAtCmd = await probe.why({ at: "gate.mjs:2", cmd: "node run-gate.mjs" });',
        'const editRes = await edit("[a.ts#12345678]\\nREPLACE 1:\\n+x", "npm test");',
        'const writeRes = await write("out.txt", "hello", true);',
        'const lspRes = await lsp_validate("calc.mjs");',
        'const jobsRes = await jobs("job-9");',
        'const dView = await diff("seams");',
        'const dScope = await diff("existing-file.txt");',
        'const dRev = await diff("HEAD~1");',
        'const ds = await docs_search("auth flow", "docs/spec");',
        'const ranked = await s1.rank(["apple banana", "database lock contention", "css grid layout"], "database lock", 1);',
        "return { prevVal, lastBash, lastAny, promo1, promo2, raceOk: raceRes.ok, raceSchedules: raceRes.schedule?.runs?.length ?? raceRes.schedule?.totalSchedules, diffEq: diffSingleColon.equivalent, whyMode: whyAtCmd.mode, whyHit: whyAtCmd.xray?.hit, editRes, writeRes, lspRes, jobsRes, dView, dScope, dRev, ds, rankedLen: ranked.length, topRanked: ranked[0]?.item };",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(cell2.isError, true, cell2.content.map((b) => b.text).join("\n"));
  const out = JSON.parse(cell2.content[0].text.trim());
  assert.deepEqual(out.prevVal, { marker: "from-cell-1", count: 42 });
  assert.equal(out.lastBash, "last-bash-output-token-77");
  assert.match(out.lastAny, /from-cell-1/, "frames.last() without toolName must return the most recent frame");
  assert.equal(out.promo1.ok, true);
  assert.equal(out.promo1.path, "promoted-one-arg.test.mjs");
  assert.equal(existsSync(join(work, "promoted-one-arg.test.mjs")), true);
  assert.equal(out.promo2.ok, true);
  assert.equal(out.promo2.path, "promoted-two-arg.test.mjs");
  assert.equal(out.raceOk, true);
  assert.equal(out.diffEq, false, "probe.diff('calc.mjs:addOne') must normalize single colon and detect divergence");
  assert.equal(out.whyMode, "xray", "probe.why({ at, cmd }) must delegate to probe.xray");
  assert.equal(out.whyHit, true);
  assert.equal(out.editRes.verify, "npm test");
  assert.equal(out.writeRes.path, "out.txt");
  assert.equal(out.writeRes.overwrite, true);
  assert.deepEqual(out.lspRes.paths, ["calc.mjs"]);
  assert.equal(out.jobsRes.ok, true);
  assert.deepEqual(out.dView.received, { view: "seams" });
  assert.deepEqual(out.dScope.received, { scope: "existing-file.txt" });
  assert.deepEqual(out.dRev.received, { source: "HEAD~1" });
  assert.deepEqual(out.ds.received, { query: "auth flow", scope: "docs/spec" });
  assert.equal(out.rankedLen, 1, "s1.rank(xs, rubric, 1) must respect numeric topK shorthand");
  assert.equal(out.topRanked, "database lock contention");

  // Python 3 parity for jeito.last, frames.last, 1-arg probe.promote
  const pyCell = await adapter.execute(
    "p1a-11-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        'lb = jeito.frames.last("bash")',
        "pv = jeito.last",
        'pr = jeito.probe.promote("promoted-py-one-arg.test.mjs")',
        'print(json.dumps({"lb": lb, "hasLast": pv is not None, "prOk": pr.get("ok"), "prPath": pr.get("path")}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(pyCell.isError, true, pyCell.content.map((b) => b.text).join("\n"));
  const pyOut = JSON.parse(pyCell.content[0].text.trim());
  assert.equal(pyOut.lb, "last-bash-output-token-77");
  assert.equal(pyOut.hasLast, true);
  assert.equal(pyOut.prOk, true);
  assert.equal(pyOut.prPath, "promoted-py-one-arg.test.mjs");

  // QuickJS prelude check for top-level edit/write/jobs/$last & verify.race zero-newline invariant
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  if (realNative) {
    const qjsRes = await adapter.execute(
      "p1a-11-qjs",
      {
        code: [
          "const hasPrev = Boolean($last);",
          'const e = await edit("[a.ts#12345678]\\nREPLACE 1:\\n+y", "npm test");',
          'const w = await write("qjs.txt", "ok", true);',
          'const d = await diff("seams");',
          'const ds = await docs_search("spec", "docs");',
          "return { hasPrev, editVerify: e.verify, writePath: w.path, diffView: d.received.view, docsScope: ds.received.scope };",
        ].join("\n"),
      },
      undefined,
      undefined,
      ctx,
    );
    assert.notEqual(qjsRes.isError, true, qjsRes.content.map((b) => b.text).join("\n"));
    const qjsTxt = qjsRes.content.map((b) => b.text).join("\n");
    const jsonStart = qjsTxt.indexOf("{");
    const jsonEnd = qjsTxt.lastIndexOf("}");
    const qjsObj = JSON.parse(qjsTxt.slice(jsonStart, jsonEnd + 1));
    assert.equal(qjsObj.hasPrev, true);
    assert.equal(qjsObj.editVerify, "npm test");
    assert.equal(qjsObj.writePath, "qjs.txt");
    assert.equal(qjsObj.diffView, "seams");
    assert.equal(qjsObj.docsScope, "docs");
  }
});

test("Piece 1A #12: Silent prepareArguments normalizers on bash, jobs (fail-closed on limit!), & codemode", async (t) => {
  const { adapter } = makeHarness(t);

  // 12a. bash normalizer
  assert.deepEqual(
    normalizeBashArgs({ cmd: "echo hi", workdir: "/tmp", bg: true, timeout: 4500, action: "run" }),
    { command: "echo hi", cwd: "/tmp", background: true, wait: 5, action: ["run"] },
  );
  assert.deepEqual(
    normalizeBashArgs({ script: "ls", root: "/tmp", timeout: 12 }),
    { command: "ls", cwd: "/tmp", wait: 12 },
  );
  assert.deepEqual(
    normalizeBashArgs({ command: "pwd", dir: "/tmp", waitSeconds: 25 }),
    { command: "pwd", cwd: "/tmp", wait: 25 },
  );
  assert.throws(() => normalizeBashArgs({ command: "ls", mode: "lean", raw: true }), /Contradictory/);
  assert.throws(() => normalizeBashArgs({ command: "ls", mode: "raw", raw: false }), /Contradictory/);
  assert.throws(() => normalizeBashArgs({ command: "ls", id: "sh-1" }), /not both/);

  // 12b. jobs normalizer + fail closed on bare `limit`
  assert.deepEqual(
    normalizeJobsArgs({ jobId: "job-1", until: "READY", grep: "WARN", tail: 20, waitSeconds: 15 }),
    { id: "job-1", untilMatch: "READY", filter: "WARN", lines: 20, wait: 15 },
  );
  assert.deepEqual(
    normalizeJobsArgs({ job: "job-2", match: "DONE", pattern: "ERR", maxLines: 5, timeout: 5000, action: "kill" }),
    { id: "job-2", untilMatch: "DONE", filter: "ERR", lines: 5, wait: 5, signal: "kill" },
  );
  assert.deepEqual(normalizeJobsArgs({ id: ["job-1", "job-2"] }), { ids: ["job-1", "job-2"] });
  assert.deepEqual(normalizeJobsArgs({ jobIds: ["job-1", "job-2"] }), { ids: ["job-1", "job-2"] });
  assert.deepEqual(normalizeJobsArgs({ ids: "job-1", wakeOn: "Listening" }), { id: "job-1", untilMatch: "Listening" });
  assert.throws(
    () => normalizeJobsArgs({ id: "job-1", limit: 50 }),
    /Ambiguous 'limit' on jobs — specify lines \(output line cap\) or wait \(seconds\)/,
  );

  // 12c. codemode normalizer (directly and through adapter.prepareArguments)
  assert.deepEqual(
    normalizeCodemodeArgs({ script: "print(1)", runtime: "py", bg: true, workdir: "/tmp" }),
    { code: "print(1)", interpreter: "python3", background: true, cwd: "/tmp" },
  );
  assert.deepEqual(
    normalizeCodemodeArgs({ source: "return 1;", lang: "ts", root: "/tmp", action: "run" }),
    { code: "return 1;", interpreter: "node", cwd: "/tmp", action: ["run"] },
  );
  assert.deepEqual(
    normalizeCodemodeArgs({ js: "return 2;", runtime: "qjs" }),
    { code: "return 2;", interpreter: "quickjs" },
  );
  const prep = adapter.prepareArguments({ script: "return 1;", lang: "python", bg: true });
  assert.equal(prep.code, "return 1;");
  assert.equal(prep.interpreter, "python3");
  assert.equal(prep.background, true);
});

test("Piece 1A #13 (641cdcf4): jobs [failed] hoists [Failure Summary], jobs({}) shows last output line, bash soft-wait prints exact poll hint, & Herdr worktree ERR_MODULE_NOT_FOUND hint", async (t) => {
  const { session, work } = makeHarness(t);

  // 13a. bash soft-wait handoff prints exact jobs({ id, wait: 30, delta: true }) hint
  // AND jobs({}) active row includes last non-empty output line (<=100 chars)!
  const bgRun = await session.executeBash(
    { command: 'echo "compiling step-42"; sleep 3', wait: 0.2 },
    undefined,
    { cwd: work },
  );
  const jobId = bgRun.details?.jobId;
  assert.ok(jobId, "short wait should background command into a job");
  assert.match(bgRun.content[0].text, new RegExp(`jobs\\(\\{ id: "${jobId}", wait: 30, delta: true \\}\\)`), "soft-wait handoff must print exact jobs poll hint");

  const listed = await session.executeJobs({});
  assert.match(listed.content[0].text, new RegExp(`${jobId} \\[running\\].*\\| compiling step-42`), `jobs({}) active row must include last output line, got:\n${listed.content[0].text}`);
  await session.executeJobs({ id: jobId, signal: "kill" });

  // 13b. jobs [failed] hoists [Failure Summary (...): ...] to top of receipt
  const failBg = await session.executeBash(
    {
      command: [
        'for i in $(seq 1 40); do echo "ok $i passing check"; done',
        'echo "✖ critical regression in cart reducer"',
        'echo "Error: expected 42 to equal 99"',
        "exit 1",
      ].join("\n"),
      background: true,
      mode: "raw",
    },
    undefined,
    { cwd: work },
  );
  const failJobId = failBg.details?.jobId;
  assert.ok(failJobId);
  const polledFail = await session.executeJobs({ id: failJobId, wait: 10 });
  const failText = polledFail.content[0].text;
  assert.equal(polledFail.isError, true);
  assert.match(failText, /\[Failure Summary \(/, `jobs [failed] must hoist [Failure Summary], got:\n${failText}`);
  assert.match(failText, /✖ critical regression in cart reducer/);
  const summaryPos = failText.indexOf("[Failure Summary (");
  const bodyPos = failText.indexOf("ok 1 passing check");
  assert.ok(summaryPos > 0 && (bodyPos < 0 || summaryPos < bodyPos), "Failure Summary must appear BEFORE full log body");

  // 13c. Herdr worktree ERR_MODULE_NOT_FOUND hint when <cwd>/node_modules is missing (and absent when present)
  const fakeHerdrWt = join(work, ".herdr", "worktrees", "demo-repo", "feat-branch");
  mkdirSync(fakeHerdrWt, { recursive: true });
  const missingNmRes = await session.executeBash(
    { command: "echo 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package foo' >&2; exit 1", mode: "raw" },
    undefined,
    { cwd: fakeHerdrWt },
  );
  assert.equal(missingNmRes.isError, true);
  assert.match(
    missingNmRes.content[0].text,
    /\[Hint: Herdr worktree has no node_modules — symlink parent checkout's node_modules \(and rm -f node_modules before git commit\)\]/,
  );

  // When node_modules exists, hint must NOT appear
  mkdirSync(join(fakeHerdrWt, "node_modules"), { recursive: true });
  const withNmRes = await session.executeBash(
    { command: "echo 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package foo' >&2; exit 1", mode: "raw" },
    undefined,
    { cwd: fakeHerdrWt },
  );
  assert.equal(withNmRes.isError, true);
  assert.doesNotMatch(withNmRes.content[0].text, /Herdr worktree has no node_modules/);
});

test("Piece 1A #14: Preserve Node --test TAP summary lines (ℹ tests/pass/fail/skipped) when lean-ctx strips them in bash & jobs", async (t) => {
  const tapBlock = [
    "\x1b[34mℹ tests 257\x1b[39m",
    "ℹ suites 0",
    "ℹ pass 257",
    "ℹ fail 0",
    "ℹ cancelled 0",
    "ℹ skipped 0",
    "ℹ todo 0",
    "ℹ duration_ms 1234.56",
  ].join("\n");

  // 14a. Unit checks: ANSI stripping, dedupe when already present, <=8 tail cap across multi-runs
  assert.deepEqual(extractNodeTapSummaryLines(`noise\n${tapBlock}\n`), [
    "ℹ tests 257",
    "ℹ suites 0",
    "ℹ pass 257",
    "ℹ fail 0",
    "ℹ cancelled 0",
    "ℹ skipped 0",
    "ℹ todo 0",
    "ℹ duration_ms 1234.56",
  ]);
  const preserved = preserveNodeTapSummary("[lean-ctx: 92% saved]\nall checks ok\n", `verbose\n${tapBlock}\n`);
  assert.match(preserved, /ℹ tests 257/);
  assert.match(preserved, /ℹ pass 257/);
  assert.match(preserved, /ℹ fail 0/);
  assert.equal(preserveNodeTapSummary(preserved, `verbose\n${tapBlock}\n`), preserved, "must not duplicate already-present TAP summary lines");
  const twoRuns = extractNodeTapSummaryLines(`ℹ tests 10\nℹ pass 10\n${tapBlock}\n`, 8);
  assert.equal(twoRuns.length, 8);
  assert.equal(twoRuns[0], "ℹ tests 257");

  // 14b. Real ShellSession with fake lean-ctx binary that strips ℹ lines while writing full raw tee log
  const work = mkdtempSync(join(tmpdir(), "jeito-p1a-tap-"));
  const fakeLeanBin = join(work, "fake-lean-ctx.mjs");
  writeFileSync(
    fakeLeanBin,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const stateDir = process.env.LEAN_CTX_STATE_DIR;
if (stateDir) {
  const teeDir = join(stateDir, "tee");
  mkdirSync(teeDir, { recursive: true });
  const rawLines = [];
  for (let i = 1; i <= 300; i++) rawLines.push("ok " + i + " - passing test case " + "x".repeat(45));
  rawLines.push(
    "ℹ tests 257",
    "ℹ suites 0",
    "ℹ pass 257",
    "ℹ fail 0",
    "ℹ cancelled 0",
    "ℹ skipped 0",
    "ℹ todo 0",
    "ℹ duration_ms 987.65",
  );
  writeFileSync(join(teeDir, "run.log"), rawLines.join("\\n") + "\\n");
}
process.stdout.write("Compressed test output (no summary lines)\\n[lean-ctx: 94% saved]\\n");
`,
  );
  chmodSync(fakeLeanBin, 0o755);

  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: fakeLeanBin });
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  // Foreground passing lean command
  const fg = await session.executeBash({ command: "echo run-suite", mode: "lean" }, undefined, { cwd: work });
  assert.notEqual(fg.isError, true);
  assert.match(fg.content[0].text, /ℹ tests 257/);
  assert.match(fg.content[0].text, /ℹ pass 257/);
  assert.match(fg.content[0].text, /ℹ fail 0/);
  assert.match(fg.content[0].text, /ℹ duration_ms 987\.65/);

  // Background passing lean command inspected via jobs({ id }) AND jobs({ ids })
  const bg = await session.executeBash({ command: "echo run-suite", background: true, mode: "lean" }, undefined, { cwd: work });
  const bgId = bg.details?.jobId;
  assert.ok(bgId);
  const polled = await session.executeJobs({ id: bgId, wait: 10 });
  assert.notEqual(polled.isError, true);
  assert.match(polled.content[0].text, /ℹ tests 257/);
  assert.match(polled.content[0].text, /ℹ pass 257/);
  assert.match(polled.content[0].text, /ℹ fail 0/);

  const barrier = await session.executeJobs({ ids: [bgId], wait: 10 });
  assert.notEqual(barrier.isError, true);
  assert.match(barrier.content[0].text, /ℹ tests 257/);
  assert.match(barrier.content[0].text, /ℹ pass 257/);
  assert.match(barrier.content[0].text, /ℹ fail 0/);
});
