import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CODEMODE_CELL_ID_RE, CODEMODE_CELL_NUMBER_MAX, validateCellId } from "./codemode-store.ts";
import {
  CODEMODE_CELLS_MAX_BYTES,
  CODEMODE_CELLS_MAX_COUNT,
  CodemodeCellStore,
  CodemodeSharedStore,
  captureNativeCodemode,
  createCodemodeAdapter,
  getCodemodeBridge,
  getCodemodeCellStore,
  getSharedCodemodeStore,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { ShellSession } from "./shell-session.ts";

async function captureRealNativeCodemode() {
  const globalPiIndex = join(
    dirname(dirname(process.execPath)),
    "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js",
  );
  const piSdk = existsSync(globalPiIndex)
    ? await import(pathToFileURL(globalPiIndex).href)
    : await import("@earendil-works/pi-coding-agent").catch(() => null);
  if (typeof piSdk?.createCodemodeExtension !== "function") return null;
  const stubPi = {
    registerTool() {},
    registerCommand() {},
    registerEntryRenderer() {},
    registerMessageRenderer() {},
    on() {},
    appendEntry() {},
    getSettings: () => ({}),
    getAllTools: () => [],
    getActiveTools: () => [],
    getPendingNamespaces: () => [],
  };
  return captureNativeCodemode(stubPi, piSdk.createCodemodeExtension());
}
function makeRealCtx(work, sessionId, toolCallId) {
  return {
    cwd: work,
    toolCallId,
    tools: [{ name: "__jeito_rt" }],
    sessionManager: {
      getBranch: () => [],
      getSessionId: () => sessionId,
    },
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        collectUnreported: (usage) => ({ usage }),
        async release() {},
      };
    },
    async executeTool(name, args) {
      if (name === "__jeito_rt") {
        const fn = getCodemodeBridge().get(args.op);
        if (!fn) {
          const payload = { ok: false, error: `Bridge op '${args.op}' unavailable` };
          return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
        }
        const raw = await fn(args.args ?? {}, { cwd: work, toolCallId, parentToolCallId: toolCallId, sessionManager: { getSessionId: () => sessionId } });
        const payload = raw && typeof raw === "object" ? raw : { ok: true, value: raw };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
      }
      return { content: [{ type: "text", text: `unhandled:${name}` }] };
    },
  };
}

test("EXP-03: CodemodeCellStore enforces 0o600 permissions, <=50 cells, <=512 KB cap, and monotonic nextCellNumber across reloads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-exp03-cells-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store1 = new CodemodeCellStore(dir);
  for (let i = 1; i <= 60; i++) {
    const rec = store1.save(`return ${i};`, { interpreter: i % 2 === 0 ? "node" : "quickjs", ok: i % 3 !== 0 });
    assert.equal(rec.id, `cm-${i}`);
  }
  assert.equal(statSync(store1.filePath).mode & 0o777, 0o600, "cm-cells.json must be 0o600");
  assert.equal(store1.list().length, CODEMODE_CELLS_MAX_COUNT);
  assert.equal(store1.get("cm-10"), undefined, "oldest cells beyond 50 are evicted");
  assert.equal(store1.get("cm-11")?.code, "return 11;");
  assert.equal(store1.get("cm-60")?.code, "return 60;");

  // Simulate /reload: fresh CodemodeCellStore instance reading same dir preserves monotonic nextCellNumber!
  const store2 = new CodemodeCellStore(dir);
  assert.equal(store2.getNextCellNumber(), 61);
  const next = store2.save("return 61;", { interpreter: "python3", ok: true });
  assert.equal(next.id, "cm-61");
  assert.equal(store2.list().length, CODEMODE_CELLS_MAX_COUNT);
  assert.equal(store2.get("cm-11"), undefined);

  // Byte cap: 20 x 40KB cells must stay strictly <= 512 KB on disk while keeping newest cells & monotonic nextCellNumber
  const bigDir = mkdtempSync(join(tmpdir(), "jeito-exp03-big-"));
  t.after(() => rmSync(bigDir, { recursive: true, force: true }));
  const bigStore = new CodemodeCellStore(bigDir);
  const chunk = "a".repeat(40_000);
  for (let i = 1; i <= 20; i++) {
    bigStore.save(`// cell ${i}\nconst s = "${chunk}";`, { interpreter: "quickjs", ok: true });
  }
  const diskBytes = statSync(bigStore.filePath).size;
  assert.ok(diskBytes <= CODEMODE_CELLS_MAX_BYTES, `cm-cells.json must stay <= 512 KB, got ${diskBytes}`);
  assert.equal(bigStore.get("cm-1"), undefined, "oldest large cells evicted to honor 512 KB cap");
  assert.ok(bigStore.get("cm-20"), "newest large cell retained");
  const reloadedBig = new CodemodeCellStore(bigDir);
  assert.equal(reloadedBig.getNextCellNumber(), 21);

  // Clone validation & persistence
  const cloned = store2.clone("cm-61", "cm-copy");
  assert.equal(cloned.id, "cm-copy");
  assert.equal(cloned.clonedFrom, "cm-61");
  assert.equal(cloned.interpreter, "python3");
  assert.throws(() => store2.clone("cm-61", "cm-copy"), /already exists/);
  assert.throws(() => store2.clone("cm-61", "bad-id"), /Invalid clone target/);
  assert.throws(() => store2.clone("cm-999", "cm-other"), /Unknown codemode cell/);

  // SharedStore return-value size guardrail (<=256 KB persisted, >256 KB skipped)
  const kv = new CodemodeSharedStore(dir);
  assert.equal(kv.persistReturnValue("cm-1", { small: true }), true);
  assert.deepEqual(kv.get("_last"), { small: true });
  assert.deepEqual(kv.get("cm-1"), { small: true });
  assert.equal(kv.persistReturnValue("cm-2", { huge: "x".repeat(270_000) }), false);
  assert.deepEqual(kv.get("_last"), { small: true }, "oversized return must not overwrite _last");
  assert.equal(kv.get("cm-2"), undefined);
});

test("EXP-03: QuickJS store() checkpoint survives line-10 throw and is read immediately by // @patch cm-1", async (t) => {
  const realNative = await captureRealNativeCodemode();
  if (!realNative) return t.skip("Requires Pi >= 1.5 createCodemodeExtension");

  const work = mkdtempSync(join(tmpdir(), "jeito-exp03-crash-"));
  const sessionId = `exp03-crash-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stateDir = join(tmpdir(), "jeito-evidence", sessionId);
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  session.setSessionId(sessionId);
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(realNative, session);

  // Script computes expensive intermediate result, checkpoints via store("step1", ...), then throws on line 10!
  const crashingScript = [
    "const raw = [3, 7, 11, 21];",
    "const total = raw.reduce((a, b) => a + b, 0);",
    'store("step1", { raw, total, stage: "checkpointed" });',
    "const a = 1;",
    "const b = 2;",
    "const c = 3;",
    "const d = 4;",
    "const e = 5;",
    "const f = 6;",
    'throw new Error("FORMAT_FAIL_LINE_10");',
  ].join("\n");

  const failRes = await adapter.execute("tc-1", { code: crashingScript }, undefined, undefined, makeRealCtx(work, sessionId, "tc-1"));
  assert.equal(failRes.isError, true);
  const failText = failRes.content.map((b) => b.text).join("\n");
  assert.match(failText, /> 10: throw new Error\("FORMAT_FAIL_LINE_10"\);/);
  assert.match(failText, /Note: text\(\) output and completed store\(\) checkpoints above were preserved\./);
  assert.equal(failRes.details.cellId, "cm-1");

  // Verify checkpoint is ALREADY persisted in cm-store.json on disk!
  const kv = getSharedCodemodeStore(session, { sessionManager: { getSessionId: () => sessionId } });
  assert.deepEqual(kv.get("step1"), { raw: [3, 7, 11, 21], total: 42, stage: "checkpointed" });
  assert.equal(kv.get("_last"), undefined, "failed cell must not write _last");

  // Patch cm-1 to read the surviving checkpoint without recomputing!
  const patchCode = [
    "// @patch cm-1",
    "REPLACE 1..10:",
    '+const cp = load("step1");',
    '+return { survived: true, total: cp.total, count: cp.raw.length, stage: cp.stage };',
  ].join("\n");

  const okRes = await adapter.execute("tc-2", { code: patchCode }, undefined, undefined, makeRealCtx(work, sessionId, "tc-2"));
  assert.notEqual(okRes.isError, true, okRes.content.map((b) => b.text).join("\n"));
  assert.equal(okRes.details.cellId, "cm-2");
  const okText = okRes.content.map((b) => b.text).join("\n");
  assert.match(okText, /"survived":\s*true/);
  assert.match(okText, /"total":\s*42/);
  assert.deepEqual(kv.get("_last"), { survived: true, total: 42, count: 4, stage: "checkpointed" });
  assert.deepEqual(kv.get("cm-2"), { survived: true, total: 42, count: 4, stage: "checkpointed" });
});

test("EXP-03: load('_last') and load('cm-N') chain automatically across QuickJS -> Node 24 -> Python 3 -> QuickJS", async (t) => {
  const realNative = await captureRealNativeCodemode();
  if (!realNative) return t.skip("Requires Pi >= 1.5 createCodemodeExtension");

  const work = mkdtempSync(join(tmpdir(), "jeito-exp03-chain-"));
  const sessionId = `exp03-chain-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stateDir = join(tmpdir(), "jeito-evidence", sessionId);
  const session = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  session.setSessionId(sessionId);
  t.after(async () => {
    await session.dispose();
    rmSync(work, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  registerShellBridgeOps({ session });
  const adapter = createCodemodeAdapter(realNative, session);

  // 1. QuickJS returns structured value -> auto-stored as cm-1 and _last
  const r1 = await adapter.execute(
    "chain-1",
    { code: 'return { from: "quickjs", base: 10 };' },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "chain-1"),
  );
  assert.notEqual(r1.isError, true, r1.content.map((b) => b.text).join("\n"));
  assert.equal(r1.details.cellId, "cm-1");

  // 2. Node 24 reads load("_last") & load("cm-1") and returns new object -> auto-stored as cm-2 and _last
  const r2 = await adapter.execute(
    "chain-2",
    {
      interpreter: "node",
      code: [
        'const last = load("_last");',
        'const c1 = load("cm-1");',
        'return { from: "node", doubled: last.base * 2, sameAsC1: last.base === c1.base };',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "chain-2"),
  );
  assert.notEqual(r2.isError, true, r2.content.map((b) => b.text).join("\n"));
  assert.equal(r2.details.cellId, "cm-2");
  assert.deepEqual(JSON.parse(r2.content[0].text.trim()), { from: "node", doubled: 20, sameAsC1: true });

  // 3. Python 3 reads jeito.load("_last"), jeito.load("cm-1"), jeito.load("cm-2") and prints JSON -> auto-stored as cm-3 and _last
  const r3 = await adapter.execute(
    "chain-3",
    {
      interpreter: "python3",
      code: [
        "import json",
        'last = jeito.load("_last")',
        'c1 = jeito.load("cm-1")',
        'c2 = jeito.load("cm-2")',
        'print(json.dumps({"from": "python3", "sum": c1["base"] + c2["doubled"], "last_from": last["from"]}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "chain-3"),
  );
  assert.notEqual(r3.isError, true, r3.content.map((b) => b.text).join("\n"));
  assert.equal(r3.details.cellId, "cm-3");
  assert.deepEqual(JSON.parse(r3.content[0].text.trim()), { from: "python3", sum: 30, last_from: "node" });

  // 4. QuickJS reads load("_last") (Python's output!) plus load("cm-1"), load("cm-2"), load("cm-3")
  const r4 = await adapter.execute(
    "chain-4",
    {
      code: 'return { last: load("_last"), c1: load("cm-1"), c2: load("cm-2"), c3: load("cm-3") };',
    },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "chain-4"),
  );
  assert.notEqual(r4.isError, true, r4.content.map((b) => b.text).join("\n"));
  assert.equal(r4.details.cellId, "cm-4");
  const r4Text = r4.content.map((b) => b.text).join("\n");
  assert.match(r4Text, /"from":\s*"python3"/);
  assert.match(r4Text, /"sum":\s*30/);
  assert.match(r4Text, /"doubled":\s*20/);
});

test("EXP-03: action ['list'], ['show'], ['clone', 'run'], default { id } run, validation, and /reload persistence", async (t) => {
  const realNative = await captureRealNativeCodemode();
  if (!realNative) return t.skip("Requires Pi >= 1.5 createCodemodeExtension");

  const work = mkdtempSync(join(tmpdir(), "jeito-exp03-reload-"));
  const sessionId = `exp03-reload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const stateDir = join(tmpdir(), "jeito-evidence", sessionId);

  const session1 = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  session1.setSessionId(sessionId);
  let session2;
  t.after(async () => {
    await session1.dispose().catch(() => {});
    if (session2) await session2.dispose().catch(() => {});
    rmSync(work, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  registerShellBridgeOps({ session: session1 });
  const adapter1 = createCodemodeAdapter(realNative, session1);

  // Clean validation errors
  await assert.rejects(
    adapter1.execute("v1", {}, undefined, undefined, makeRealCtx(work, sessionId, "v1")),
    /Provide code for a new script, id for a saved cell, or action:\['list'\]/,
  );
  await assert.rejects(
    adapter1.execute("v2", { code: "return 1;", id: "cm-1" }, undefined, undefined, makeRealCtx(work, sessionId, "v2")),
    /not both/,
  );
  await assert.rejects(
    adapter1.execute("v3", { id: "cm-1", action: ["run", "show"] }, undefined, undefined, makeRealCtx(work, sessionId, "v3")),
    /mutually exclusive|both run and show/,
  );
  await assert.rejects(
    adapter1.execute("v4", { code: "return 1;", action: ["list"] }, undefined, undefined, makeRealCtx(work, sessionId, "v4")),
    /cannot be combined with code/,
  );
  await assert.rejects(
    adapter1.execute("v5", { id: "cm-1:cm-copy", action: ["run"] }, undefined, undefined, makeRealCtx(work, sessionId, "v5")),
    /clone requires/,
  );

  // Empty list before any executions
  const emptyList = await adapter1.execute("l0", { action: ["list"] }, undefined, undefined, makeRealCtx(work, sessionId, "l0"));
  assert.equal(emptyList.content[0].text, "No saved codemode cells.");
  assert.deepEqual(adapter1.reachesTools({ action: ["list"] }), []);
  assert.deepEqual(adapter1.reachesTools({ id: "cm-1", action: ["show"] }), []);
  assert.deepEqual(adapter1.reachesTools({ id: "cm-1:cm-copy", action: ["clone"] }), []);

  // Execute 3 cells across QuickJS (ok), Node (ok, parameterized by data), QuickJS (failed)
  const c1 = await adapter1.execute("e1", { code: "return { cell: 1 };" }, undefined, undefined, makeRealCtx(work, sessionId, "e1"));
  assert.equal(c1.details.cellId, "cm-1");

  const nodeCellCode = [
    'import path from "node:path";',
    "const factor = Number(data.factor ?? 2);",
    'return { base: path.basename("/a/b/c.ts"), product: factor * 7 };',
  ].join("\n");
  const c2 = await adapter1.execute(
    "e2",
    { interpreter: "node", code: nodeCellCode, data: { factor: 3 } },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "e2"),
  );
  assert.equal(c2.details.cellId, "cm-2");
  assert.deepEqual(JSON.parse(c2.content[0].text.trim()), { base: "c.ts", product: 21 });

  const c3 = await adapter1.execute(
    "e3",
    { code: 'const x = 1;\nthrow new Error("BAD_C3");' },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "e3"),
  );
  assert.equal(c3.isError, true);
  assert.equal(c3.details.cellId, "cm-3");

  // Verify cm-cells.json sits alongside cm-store.json with 0o600
  const cellStore = getCodemodeCellStore(session1, { sessionManager: { getSessionId: () => sessionId } });
  const sharedStore = getSharedCodemodeStore(session1, { sessionManager: { getSessionId: () => sessionId } });
  assert.equal(statSync(cellStore.filePath).mode & 0o777, 0o600);
  assert.equal(statSync(sharedStore.filePath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(cellStore.filePath, "utf8")).nextCellNumber, 4);

  // === SIMULATE /reload: dispose session1, create brand-new session2 + adapter2 ===
  await session1.dispose();
  session2 = new ShellSession({ appendEntry() {} }, { root: work, binary: "/bin/sh" });
  session2.setSessionId(sessionId);
  registerShellBridgeOps({ session: session2 });
  const adapter2 = createCodemodeAdapter(realNative, session2);

  // 1. action: ["list"] survives /reload and never executes
  const listRes = await adapter2.execute("r-list", { action: ["list"] }, undefined, undefined, makeRealCtx(work, sessionId, "r-list"));
  const listText = listRes.content[0].text;
  assert.match(listText, /^cm-1 · quickjs · 1 line · ok · return \{ cell: 1 \};$/m);
  assert.match(listText, /^cm-2 · node · 3 lines · ok · import path from "node:path";$/m);
  assert.match(listText, /^cm-3 · quickjs · 2 lines · failed · const x = 1;$/m);
  assert.equal(listRes.structuredContent.count, 3);

  // 2. action: ["show"] prints numbered 1..K source ready for // @patch without running
  const showRes = await adapter2.execute("r-show", { id: "cm-2", action: ["show"] }, undefined, undefined, makeRealCtx(work, sessionId, "r-show"));
  const showText = showRes.content[0].text;
  assert.match(showText, /^cm-2 \(node · 3 lines · ok\)\n1: import path from "node:path";\n2: const factor = Number\(data\.factor \?\? 2\);\n3: return \{ base: path\.basename\("\/a\/b\/c\.ts"\), product: factor \* 7 \};$/);

  // 3. Default { id: "cm-2", data: { factor: 5 } } re-executes using saved "node" interpreter + new data!
  const rerunRes = await adapter2.execute(
    "r-run",
    { id: "cm-2", data: { factor: 5 } },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "r-run"),
  );
  assert.notEqual(rerunRes.isError, true, rerunRes.content.map((b) => b.text).join("\n"));
  assert.equal(rerunRes.details.cellId, "cm-2");
  assert.deepEqual(JSON.parse(rerunRes.content[0].text.trim()), { base: "c.ts", product: 35 });

  // 4. action: ["clone", "run"] clones cm-2 -> cm-copy and runs it with new data
  const cloneRunRes = await adapter2.execute(
    "r-clone-run",
    { id: "cm-2:cm-copy", action: ["clone", "run"], data: { factor: 11 } },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "r-clone-run"),
  );
  assert.notEqual(cloneRunRes.isError, true, cloneRunRes.content.map((b) => b.text).join("\n"));
  assert.equal(cloneRunRes.details.cellId, "cm-copy");
  assert.equal(cloneRunRes.details.clonedFrom, "cm-2");
  assert.deepEqual(JSON.parse(cloneRunRes.content[0].text.trim()), { base: "c.ts", product: 77 });

  // 5. // @patch cm-copy works on cloned cell AND mints cm-4 (monotonic nextCellNumber survived /reload!)
  const patchedClone = await adapter2.execute(
    "r-patch-copy",
    {
      interpreter: "node",
      code: '// @patch cm-copy\nREPLACE 3:\n+return { patched: true, product: factor * 10 };',
      data: { factor: 4 },
    },
    undefined,
    undefined,
    makeRealCtx(work, sessionId, "r-patch-copy"),
  );
  assert.notEqual(patchedClone.isError, true, patchedClone.content.map((b) => b.text).join("\n"));
  assert.equal(patchedClone.details.cellId, "cm-4");
  assert.deepEqual(JSON.parse(patchedClone.content[0].text.split("\n[cell:")[0].trim()), { patched: true, product: 40 });

  // 6. // @patch cm-3 also survives /reload even through prepareArguments (thanks to session.setSessionId)
  const preparedPatch = adapter2.prepareArguments({ code: '// @patch cm-3\nREPLACE 2:\n+return { fixed: x };' });
  assert.equal(preparedPatch.code, "const x = 1;\nreturn { fixed: x };");
  const fixedC3 = await adapter2.execute("r-fix-c3", preparedPatch, undefined, undefined, makeRealCtx(work, sessionId, "r-fix-c3"));
  assert.notEqual(fixedC3.isError, true);
  assert.equal(fixedC3.details.cellId, "cm-5");
});

test("Finding #9: rejects numeric cm-<digits> > 9 digits (> 999_999_999) and never poisons nextCellNumber", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-finding9-cellid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(CODEMODE_CELL_NUMBER_MAX, 999_999_999);
  assert.equal(validateCellId("cm-1"), true);
  assert.equal(validateCellId("cm-999999999"), true);
  assert.equal(validateCellId("cm-copy"), true);
  assert.equal(validateCellId("cm-1000000000"), false);
  assert.equal(validateCellId("cm-0000000001"), false);
  assert.equal(validateCellId("cm-999999999999999999999"), false);
  assert.equal(CODEMODE_CELL_ID_RE.test("cm-999999999999999999999"), false);
  assert.equal(CODEMODE_CELL_ID_RE.test("cm-1000000000"), false);

  const store = new CodemodeCellStore(dir);
  const c1 = store.save("return 1;", { interpreter: "quickjs", ok: true });
  assert.equal(c1.id, "cm-1");

  assert.throws(
    () => store.clone("cm-1", "cm-999999999999999999999"),
    /Invalid clone target cm-999999999999999999999/,
  );
  assert.throws(
    () => store.clone("cm-1", "cm-1000000000"),
    /Invalid clone target cm-1000000000/,
  );

  // Cloning to boundary cm-999999999 must NOT advance nextCellNumber to invalid cm-1000000000!
  const boundaryClone = store.clone("cm-1", "cm-999999999");
  assert.equal(boundaryClone.id, "cm-999999999");
  const c2 = store.save("return 2;", { interpreter: "quickjs", ok: true });
  assert.equal(validateCellId(c2.id), true, `next save after cm-999999999 clone must be valid: ${c2.id}`);
  assert.equal(c2.id, "cm-2");
  assert.equal(store.getNextCellNumber(), 3);
  // Tampered disk nextCellNumber > 999_999_999+1 is also neutralized on reload
  const raw = JSON.parse(readFileSync(store.filePath, "utf8"));
  raw.nextCellNumber = 1e21;
  writeFileSync(store.filePath, JSON.stringify(raw), { encoding: "utf8", mode: 0o600 });
  const reloaded = new CodemodeCellStore(dir);
  assert.equal(reloaded.getNextCellNumber(), 3);
  const c3 = reloaded.save("return 3;");
  assert.equal(c3.id, "cm-3");
});

test("Finding #10: cross-process advisory lockfile preserves 400/400 concurrent keys across 2 OS processes and reaps stale locks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-finding10-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const storeModuleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "codemode-store.ts")).href;
  const workerScript = (prefix) => [
    `import { CodemodeSharedStore } from ${JSON.stringify(storeModuleUrl)};`,
    `const store = new CodemodeSharedStore(${JSON.stringify(dir)});`,
    `for (let i = 0; i < 200; i++) {`,
    `  store.set(${JSON.stringify(prefix)} + i, i);`,
    `}`,
  ].join("\n");

  const runWorker = (prefix) => new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", workerScript(prefix)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Worker ${prefix} exited ${code}: ${stderr}`));
    });
  });

  await Promise.all([runWorker("p1_"), runWorker("p2_")]);

  const verifyStore = new CodemodeSharedStore(dir);
  const keys = verifyStore.keys();
  assert.equal(keys.length, 400, `Expected 400/400 preserved keys, got ${keys.length}`);
  for (let i = 0; i < 200; i++) {
    assert.equal(verifyStore.get(`p1_${i}`), i);
    assert.equal(verifyStore.get(`p2_${i}`), i);
  }
  assert.equal(existsSync(`${verifyStore.filePath}.lock`), false, "lockfile must be cleaned up after writes");

  // Stale lockfile (mtime > 5,000ms ago) must be reaped automatically
  const staleLock = `${verifyStore.filePath}.lock`;
  writeFileSync(staleLock, "", { mode: 0o600 });
  const tenSecAgo = new Date(Date.now() - 10_000);
  utimesSync(staleLock, tenSecAgo, tenSecAgo);
  verifyStore.set("after_stale", "ok");
  assert.equal(verifyStore.get("after_stale"), "ok");
  assert.equal(existsSync(staleLock), false, "stale lockfile must be removed after reap");
});
