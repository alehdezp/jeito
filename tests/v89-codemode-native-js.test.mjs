import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ShellSession } from "../extensions/shell/shell-session.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  registerShellBridgeOps,
} from "../extensions/shell/codemode-adapter.ts";
import { EvidenceStore } from "../extensions/shell/codemode-evidence.ts";
import { leanCtxPaths } from "../extensions/shell/lean-ctx-runtime.mjs";
import { V8ReplEngine } from "../extensions/shell/v8-repl-worker.ts";
import { isDangerousScanRoot } from "../extensions/codeweave-pi/src/core/navigation-config.ts";
import { registerReadTool } from "../extensions/codeweave-pi/src/tools/read.ts";
import { registerFindTool } from "../extensions/codeweave-pi/src/tools/find.ts";
import { registerLsTool } from "../extensions/codeweave-pi/src/tools/ls.ts";
import { registerGrepTool } from "../extensions/codeweave-pi/src/tools/grep.ts";
import { registerDocsSearchTool } from "../extensions/codeweave-pi/src/tools/docs-search.ts";

function makeFakeLeanRuntime(root) {
  const paths = leanCtxPaths(root);
  mkdirSync(paths.root, { recursive: true });
  const fakeBin = `#!/bin/sh\nexec "$LEAN_CTX_SHELL" "$@"\n`;
  writeFileSync(paths.binary, fakeBin, { mode: 0o755 });
  const hash = createHash("sha256").update(fakeBin).digest("hex");
  writeFileSync(paths.ready, JSON.stringify({ binarySha256: hash }), { mode: 0o600 });
  return paths;
}

function makeStubNative() {
  return {
    name: "codemode",
    label: "codemode",
    description: "stub",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    async execute() {
      return { content: [{ type: "text", text: "stub" }], details: {} };
    },
  };
}

function createWorkspaceHarness(ws, sessionId) {
  const tools = new Map();
  const fakePi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on() {},
    appendEntry() {},
  };
  registerReadTool(fakePi);
  registerFindTool(fakePi);
  registerLsTool(fakePi);
  registerGrepTool(fakePi);
  registerDocsSearchTool(fakePi);

  const leanDir = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-lean-")));
  const session = new ShellSession(fakePi, makeFakeLeanRuntime(leanDir));
  const evidenceStore = new EvidenceStore(join(ws, ".state"), sessionId);
  registerShellBridgeOps();
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    sessionKey: sessionId,
    getEvidenceStore: () => evidenceStore,
    foregroundWaitSeconds: 30,
  });

  const ctx = {
    cwd: ws,
    tools: [
      { name: "read" },
      { name: "find" },
      { name: "ls" },
      { name: "grep" },
      { name: "docs_search" },
      { name: "codemode" },
    ],
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) {
          return { usage: baseUsage };
        },
      };
    },
    async executeTool(name, args, opts) {
      const def = tools.get(name);
      if (!def) {
        return {
          isError: true,
          result: { isError: true, content: [{ type: "text", text: `unknown tool ${name}` }] },
        };
      }
      const res = await def.execute(`sub-${name}-${Date.now()}`, args ?? {}, opts?.signal, undefined, ctx);
      return { isError: Boolean(res?.isError), result: res };
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => ws,
      getBranch: () => [],
    },
  };

  return { tools, session, adapter, ctx, evidenceStore, leanDir };
}

test("L3.1 idiomatic JS/TS return protocols on read/find/ls/grep/docs_search across V8 and Node (JSON.stringify unchanged)", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-native-js-")));
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-native-state-")));
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  const sessionId = `sess-native-js-${Date.now()}`;
  const { session, adapter, ctx, leanDir } = createWorkspaceHarness(ws, sessionId);
  try {
    writeFileSync(
      join(ws, "a.ts"),
      "export const alpha = 1;\nexport const beta = 2;\nexport const gamma = 3;\n",
      "utf8",
    );
    writeFileSync(join(ws, "b.ts"), "export function greet() { return 'hi'; }\n", "utf8");
    writeFileSync(join(ws, "cfg.json"), JSON.stringify({ name: "jeito", version: 89 }, null, 2) + "\n", "utf8");
    writeFileSync(
      join(ws, "a.jsonl"),
      [
        JSON.stringify({ id: 1, tag: "first" }),
        JSON.stringify({ id: 2, tag: "second" }),
        JSON.stringify({ id: 3, tag: "third" }),
      ].join("\n") + "\n",
      "utf8",
    );
    mkdirSync(join(ws, "docs"), { recursive: true });
    writeFileSync(
      join(ws, "docs", "retry-policy.md"),
      "# Retry Policy\n\nAll HTTP clients must apply exponential backoff with retry budget limits.\n",
      "utf8",
    );

    const checkCode = `
      const rTs = await read("a.ts");
      const rJsonlTail2 = await read("a.jsonl:-2");
      const rJsonlTail1 = await read("a.jsonl:-1");
      const rJson = await read("cfg.json");

      const iterLines = [];
      for (const line of rTs) iterLines.push(line);

      const fRes = await find("*.ts");
      const iterFiles = [];
      for (const f of fRes) iterFiles.push(f);

      const lsRes = await ls(".");
      const tsFromLs = lsRes.filter((x) => x.endsWith(".ts"));

      const gRes = await grep("export");
      const iterGrep = [];
      for (const m of gRes) iterGrep.push(m.path);
      const rawGrep = await tools.grep({ pattern: "export" });
      const rawGrepIter = [];
      for (const m of rawGrep) rawGrepIter.push(m.path);

      const dRes = await docs_search("retry");
      const iterDocs = [];
      for (const h of dRes) iterDocs.push(h.path);

      const readJsonKeys = Object.keys(JSON.parse(JSON.stringify(rTs)));
      const lsJsonKeys = Object.keys(JSON.parse(JSON.stringify(lsRes)));
      const findJsonKeys = Object.keys(JSON.parse(JSON.stringify(fRes)));
      const rawGrepJsonKeys = Object.keys(JSON.parse(JSON.stringify(rawGrep)));
      const docsJsonKeys = Object.keys(JSON.parse(JSON.stringify(dRes)));

      return {
        jsonlTail2: rJsonlTail2.json(),
        jsonlTail1: rJsonlTail1.json(),
        cfgJson: rJson.json(),
        lastLineViaLines: rTs.lines.at(-1),
        lastLineViaAt: rTs.at(-1),
        slice02: rTs.slice(0, 2),
        iterLines,
        toStringHasGamma: String(rTs).includes("gamma = 3"),
        iterFilesCount: iterFiles.length,
        findHasEntries: Array.isArray(fRes.entries) && fRes.entries.length === iterFiles.length,
        findFoundA: fRes.find((x) => x.endsWith("a.ts")),
        findAt0: fRes.at(0),
        lsFiltered: tsFromLs.sort(),
        lsIncludesA: lsRes.includes("a.ts"),
        lsLength: lsRes.length,
        grepCount: iterGrep.length,
        rawGrepCount: rawGrepIter.length,
        rawGrepLen: rawGrep.length,
        docsCount: iterDocs.length,
        docsLen: dRes.length,
        docsFirst: dRes.at(0)?.path ?? null,
        readJsonKeys,
        lsJsonKeys,
        findJsonKeys,
        rawGrepJsonKeys,
        docsJsonKeys,
      };
    `;

    // 1. V8 REPL (default)
    const v8Res = await adapter.execute("call-v8-protocols", { code: checkCode }, undefined, undefined, ctx);
    assert.equal(v8Res.isError ?? false, false, v8Res.content.map((c) => c.text).join("\n"));
    const v = v8Res.structuredContent.value;
    assert.deepEqual(v.jsonlTail2, [{ id: 2, tag: "second" }, { id: 3, tag: "third" }]);
    assert.deepEqual(v.jsonlTail1, [{ id: 3, tag: "third" }]);
    assert.deepEqual(v.cfgJson, { name: "jeito", version: 89 });
    assert.equal(v.lastLineViaLines, "export const gamma = 3;");
    assert.equal(v.lastLineViaAt, "export const gamma = 3;");
    assert.deepEqual(v.slice02, ["export const alpha = 1;", "export const beta = 2;"]);
    assert.deepEqual(v.iterLines, [
      "export const alpha = 1;",
      "export const beta = 2;",
      "export const gamma = 3;",
    ]);
    assert.equal(v.toStringHasGamma, true);
    assert.equal(v.findHasEntries, true);
    assert.ok(v.iterFilesCount >= 2);
    assert.ok(v.findFoundA && v.findFoundA.endsWith("a.ts"));
    assert.ok(typeof v.findAt0 === "string" && v.findAt0.endsWith(".ts"));
    assert.deepEqual(v.lsFiltered, ["a.ts", "b.ts"]);
    assert.equal(v.lsIncludesA, true);
    assert.ok(v.lsLength >= 4);
    assert.ok(v.grepCount >= 4);
    assert.equal(v.rawGrepCount, v.grepCount);
    assert.equal(v.rawGrepLen, v.grepCount);
    assert.ok(v.docsCount >= 1);
    assert.equal(v.docsLen, v.docsCount);
    assert.equal(v.docsFirst, "docs/retry-policy.md");

    // Non-enumerability: JSON.stringify keys MUST NOT include decorated protocol keys!
    for (const badKey of ["lines", "json", "at", "slice", "toString"]) {
      assert.ok(!v.readJsonKeys.includes(badKey), `read JSON.stringify leaked ${badKey}`);
    }
    for (const badKey of ["length", "map", "filter", "find", "some", "every", "includes", "at", "slice"]) {
      assert.ok(!v.lsJsonKeys.includes(badKey), `ls JSON.stringify leaked ${badKey}`);
      assert.ok(!v.findJsonKeys.includes(badKey), `find JSON.stringify leaked ${badKey}`);
      assert.ok(!v.rawGrepJsonKeys.includes(badKey), `tools.grep JSON.stringify leaked ${badKey}`);
      assert.ok(!v.docsJsonKeys.includes(badKey), `docs_search JSON.stringify leaked ${badKey}`);
    }

    // 2. Node bridge parity (`interpreter: "node"`)
    const nodeRes = await adapter.execute(
      "call-node-protocols",
      { interpreter: "node", code: checkCode },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(nodeRes.isError ?? false, false, nodeRes.content.map((c) => c.text).join("\n"));
    const nodeText = nodeRes.content[0]?.text ?? "";
    const parsedNode = JSON.parse(nodeText);
    assert.deepEqual(parsedNode.jsonlTail2, [{ id: 2, tag: "second" }, { id: 3, tag: "third" }]);
    assert.equal(parsedNode.lastLineViaLines, "export const gamma = 3;");
    assert.deepEqual(parsedNode.lsFiltered, ["a.ts", "b.ts"]);
    assert.ok(parsedNode.grepCount >= 4);
    assert.equal(parsedNode.docsFirst, "docs/retry-policy.md");

    // 3. QuickJS prelude decorator sanity (`CODEMODE_PRELUDE` runs zero-newline)
    assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain strictly zero-newline");
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    await session.dispose();
    rmSync(ws, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(leanDir, { recursive: true, force: true });
  }
});

test("L3.2 zero-import ambient stdlib globals & clean shadowing (const path / import { join }) + readOnly guard", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-ambient-")));
  writeFileSync(join(ws, "sample.txt"), "hello-ambient\n", "utf8");
  writeFileSync(join(ws, ".env"), "API_KEY=super-secret-value\n", "utf8");

  const rwEngine = new V8ReplEngine({ cwd: ws, readOnly: false });
  const roEngine = new V8ReplEngine({ cwd: ws, readOnly: true });
  try {
    // Zero-import stdlib modules & functions work directly
    const r1 = await rwEngine.evaluate({
      code: `
        const joined = join(tmpdir(), "x");
        const hashed = createHash("sha256").update("jeito").digest("hex");
        const cryptoHashed = crypto.createHash("sha256").update("jeito").digest("hex");
        const uuid = randomUUID();
        const raw = readFileSync("sample.txt", "utf8").trim();
        mkdirSync("sub", { recursive: true });
        writeFileSync(join("sub", "out.txt"), "written-ok", "utf8");
        copyFileSync(join("sub", "out.txt"), join("sub", "copy.txt"));
        assert.equal(existsSync(join("sub", "copy.txt")), true);
        assert.equal(basename(resolve("sub", "copy.txt")), "copy.txt");
        assert.equal(extname("copy.txt"), ".txt");
        assert.equal(dirname("/a/b/c.ts"), "/a/b");
        assert.equal(relative("/a/b", "/a/b/c.ts"), "c.ts");
        return {
          joined,
          hashed,
          sameHash: hashed === cryptoHashed,
          hasSubtle: Boolean(crypto.subtle),
          uuidLen: uuid.length,
          raw,
          hasPathMod: typeof path.join === "function",
          hasOsMod: typeof os.tmpdir === "function" && homedir().length > 0,
          hasUrlMod: typeof url.pathToFileURL === "function",
          copied: readFileSync(join("sub", "copy.txt"), "utf8"),
          dirCount: readdirSync("sub").length,
          isFile: statSync("sample.txt").isFile(),
        };
      `,
    });
    assert.equal(r1.ok, true, r1.error || r1.stack);
    const v1 = r1.value;
    assert.equal(v1.joined, join(tmpdir(), "x"));
    assert.equal(v1.hashed, createHash("sha256").update("jeito").digest("hex"));
    assert.equal(v1.sameHash, true);
    assert.equal(v1.hasSubtle, true);
    assert.equal(v1.uuidLen, 36);
    assert.equal(v1.raw, "hello-ambient");
    assert.equal(v1.hasPathMod, true);
    assert.equal(v1.hasOsMod, true);
    assert.equal(v1.hasUrlMod, true);
    assert.equal(v1.copied, "written-ok");
    assert.equal(v1.dirCount, 2);
    assert.equal(v1.isFile, true);

    // Shadowing with `const path = "/custom/path"` works with ZERO SyntaxError!
    const rShadowConst = await rwEngine.evaluate({
      code: `const path = "/custom/path"; return join(path, "b");`,
    });
    assert.equal(rShadowConst.ok, true, rShadowConst.error || rShadowConst.stack);
    assert.equal(rShadowConst.value, "/custom/path/b");

    // Shadowing with explicit `import { join } from "node:path"` works with ZERO SyntaxError!
    const rShadowImport = await rwEngine.evaluate({
      code: `import { join } from "node:path"; return join("x", "y");`,
    });
    assert.equal(rShadowImport.ok, true, rShadowImport.error || rShadowImport.stack);
    assert.equal(rShadowImport.value, join("x", "y"));

    // Secret-path guard on ambient readFileSync
    const rSecret = await rwEngine.evaluate({
      code: `readFileSync(".env", "utf8")`,
    });
    assert.equal(rSecret.ok, false);
    assert.match(String(rSecret.error), /secret|refused|blocked/i);

    // Read-only engine exposes read-only sync helpers but omits writeFileSync/mkdirSync/copyFileSync
    const rRo = await roEngine.evaluate({
      code: `return {
        canRead: readFileSync("sample.txt", "utf8").trim(),
        hasWrite: typeof globalThis.writeFileSync,
        hasMkdir: typeof globalThis.mkdirSync,
        hasCopy: typeof globalThis.copyFileSync,
      };`,
    });
    assert.equal(rRo.ok, true, rRo.error || rRo.stack);
    assert.equal(rRo.value.canRead, "hello-ambient");
    assert.equal(rRo.value.hasWrite, "undefined");
    assert.equal(rRo.value.hasMkdir, "undefined");
    assert.equal(rRo.value.hasCopy, "undefined");
  } finally {
    rwEngine.close();
    roEngine.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("L3.3 multi-cell V8 live-heap reuse & <=2 session-capped [reuse: ...] receipt footer cue", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-reuse-")));
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-reuse-state-")));
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  const sessionId = `sess-reuse-${Date.now()}`;
  const { session, adapter, ctx, leanDir } = createWorkspaceHarness(ws, sessionId);
  try {
    // Cell 1: define long path binding & array on live heap
    const c1 = await adapter.execute(
      "call-c1",
      { code: `const p2 = "/very/long/session/path/example-12345.jsonl"; const l2 = [1, 2, 3]; return l2.length;` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(c1.isError ?? false, false, c1.content.map((c) => c.text).join("\n"));
    assert.equal(c1.structuredContent.value, 3);
    assert.equal(c1.details.reuseHint, undefined);

    // Cell 2: 9-char reuse directly from live heap (zero redeclaration, zero reuse cue)
    const c2 = await adapter.execute("call-c2", { code: `l2.at(-1)` }, undefined, undefined, ctx);
    assert.equal(c2.isError ?? false, false, c2.content.map((c) => c.text).join("\n"));
    assert.equal(c2.structuredContent.value, 3);
    assert.equal(c2.details.reuseHint, undefined);

    // Cell 3: re-declares identical p2 AND imports ambient readFileSync -> emits 1-line [reuse: ...] footer cue
    const c3 = await adapter.execute(
      "call-c3",
      {
        code: [
          `import { readFileSync } from "node:fs";`,
          `const p2 = "/very/long/session/path/example-12345.jsonl";`,
          `return { p2, fn: typeof readFileSync };`,
        ].join("\n"),
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(c3.isError ?? false, false, c3.content.map((c) => c.text).join("\n"));
    const c3AllText = c3.content.map((b) => b.text).join("\n");
    assert.ok(typeof c3.details.reuseHint === "string", `Expected reuseHint on details; got: ${c3AllText}`);
    assert.match(c3.details.reuseHint, /^\[reuse: p2 already live on heap; fs preloaded — reuse bindings directly without re-declaring\]$/);
    assert.ok(c3AllText.includes(c3.details.reuseHint), `Receipt footer should include reuse cue:\n${c3AllText}`);

    // Cell 4: 2nd redundant ambient import emits 2nd (final) cue
    const c4 = await adapter.execute(
      "call-c4",
      { code: `import { join } from "node:path"; return join("a", "b");` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(c4.isError ?? false, false);
    assert.match(String(c4.details.reuseHint), /^\[reuse: path preloaded — reuse bindings directly without re-declaring\]$/);

    // Cell 5: 3rd redundant redeclaration/import is suppressed (<=2 emissions cap so it never nags)
    const c5 = await adapter.execute(
      "call-c5",
      {
        code: [
          `import { createHash } from "node:crypto";`,
          `const p2 = "/very/long/session/path/example-12345.jsonl";`,
          `return createHash("sha256").update(p2).digest("hex").slice(0, 8);`,
        ].join("\n"),
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(c5.isError ?? false, false);
    assert.equal(c5.details.reuseHint, undefined, "Reuse hint must cap at <=2 emissions per session");
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    await session.dispose();
    rmSync(ws, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(leanDir, { recursive: true, force: true });
  }
});

test("L3.4 bare /tmp & /private/tmp root guard + read validation try/catch + batch read(['cm-1', 'src/a.ts'])", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-tmp-guard-")));
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-tmp-state-")));
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  const sessionId = `sess-guard-${Date.now()}`;
  const { tools, session, adapter, ctx, leanDir } = createWorkspaceHarness(ws, sessionId);
  try {
    // 1. Bare top-level temp/var roots blocked; subdirs 100% allowed!
    assert.equal(isDangerousScanRoot("/tmp"), true);
    assert.equal(isDangerousScanRoot("/private/tmp"), true);
    assert.equal(isDangerousScanRoot(tmpdir()), true);
    assert.equal(isDangerousScanRoot("/var"), true);
    assert.equal(isDangerousScanRoot("/private/var"), true);
    assert.equal(isDangerousScanRoot("/var/folders"), true);
    assert.equal(isDangerousScanRoot("/private/var/folders"), true);
    assert.equal(isDangerousScanRoot("/tmp/my-subdir"), false);
    assert.equal(isDangerousScanRoot(ws), false);

    // 2. read({ path: "src/a.ts:1..3", tail: 2 }) returns clean error (NO uncaught throw!)
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n", "utf8");
    const readTool = tools.get("read");
    const conflictRes = await readTool.execute(
      "call-conflict",
      { path: "src/a.ts:1..3", tail: 2 },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(conflictRes.structuredContent.ok, false);
    assert.equal(conflictRes.details?.validation?.kind, "tool-call-validation");
    assert.match(conflictRes.content[0].text, /path already carries a selector.*tail/i);

    // 3. Batch read({ paths: ["cm-1", "src/a.ts"] }) resolves saved scratch cell + disk file cleanly
    const cellRun = await adapter.execute(
      "call-save-cm1",
      { code: `const x = 42;\nreturn x + 1;` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(cellRun.isError ?? false, false);
    assert.equal(cellRun.details.cellId, "cm-1");

    const batchRead = await readTool.execute(
      "call-batch-cm1",
      { paths: ["cm-1", "src/a.ts"] },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(batchRead.isError ?? false, false, batchRead.content[0].text);
    assert.equal(batchRead.details.counts.shown, 2);
    assert.equal(batchRead.details.counts.errors, 0);
    assert.equal(batchRead.details.complete, true);
    assert.equal(batchRead.structuredContent.files.length, 2);
    assert.equal(batchRead.structuredContent.files[0].path, "cm-1");
    assert.match(batchRead.structuredContent.files[0].text, /const x = 42;/);
    assert.equal(batchRead.structuredContent.files[1].path, "src/a.ts");
    assert.match(batchRead.structuredContent.files[1].text, /export const a = 1;/);
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    await session.dispose();
    rmSync(ws, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(leanDir, { recursive: true, force: true });
  }
});
