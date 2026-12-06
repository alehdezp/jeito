import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ShellSession } from "../extensions/shell/shell-session.ts";
import {
  createCodemodeAdapter,
  registerShellBridgeOps,
} from "../extensions/shell/codemode-adapter.ts";
import { checkBridgeOpCapability } from "../extensions/shell/codemode-node-bridge.ts";
import { leanCtxPaths } from "../extensions/shell/lean-ctx-runtime.mjs";
import { EvidenceStore } from "../extensions/shell/codemode-evidence.ts";
import { registerReadTool } from "../extensions/codeweave-pi/src/tools/read.ts";
import { registerEditTool } from "../extensions/codeweave-pi/src/tools/edit.ts";
import { computeTag } from "../extensions/codeweave-pi/src/core/snapshot-store.ts";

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

function createHarnessTools() {
  const tools = new Map();
  const fakePi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
  registerReadTool(fakePi);
  registerEditTool(fakePi);
  return tools;
}

function makeFakeCtx(cwd, sessionId, toolsList) {
  return {
    cwd,
    tools: toolsList ?? [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "bash" }, { name: "codemode" }],
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    async executeTool(name) {
      return { isError: true, result: { isError: true, content: [{ type: "text", text: `stub tool ${name}` }] } };
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => [],
    },
  };
}

test("L3.1 read('file:-N') & read({ tail: N }) + frame tail + .jsonl/.json thoughtSignature/base64 collapsing (with :raw verbatim & #HASH edit safety)", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-tail-")));
  const stateHome = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-frames-")));
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  try {
    const tools = createHarnessTools();
    const readTool = tools.get("read");
    const editTool = tools.get("edit");
    const sessionId = `sess-tail-${Date.now()}`;
    const ctx = makeFakeCtx(ws, sessionId);

    const giantThoughtSig = `EqoBCq${"AbCdEf0123456789+/".repeat(26)}==`; // >470 chars
    const giantEncrypted = `ENC_${"ZyXwVu9876543210+/".repeat(20)}==`; // >360 chars
    const giantBase64 = Buffer.from("jeito-opaque-binary-payload-".repeat(16)).toString("base64"); // >590 chars
    const longProse = "This is normal readable English prose that exceeds two hundred and forty characters because it explains an important architectural invariant about session tail reads and snapshot authority without containing any opaque base64 signature payload at all, so it must stay completely intact and readable.";
    assert.ok(giantThoughtSig.length > 240);
    assert.ok(giantEncrypted.length > 240);
    assert.ok(giantBase64.length > 240);
    assert.ok(longProse.length > 240);

    const jsonlLines = [
      JSON.stringify({ id: 1, role: "user", text: "turn 1" }),
      JSON.stringify({ id: 2, role: "assistant", text: "turn 2" }),
      JSON.stringify({ id: 3, role: "user", text: "turn 3" }),
      JSON.stringify({ id: 4, role: "assistant", thoughtSignature: giantThoughtSig, text: "thinking step" }),
      JSON.stringify({ id: 5, role: "assistant", encrypted_content: giantEncrypted, note: longProse }),
      JSON.stringify({ id: 6, role: "tool", payload: giantBase64, status: "PENDING" }),
    ];
    const jsonlRaw = `${jsonlLines.join("\n")}\n`;
    writeFileSync(join(ws, "session.jsonl"), jsonlRaw, "utf8");
    const trueDiskTag = computeTag(jsonlRaw);

    // 1. read("session.jsonl:-3") returns exact last 3 lines (4..6 of 6) with true #HASH & collapsed blobs
    const tailRes = await readTool.execute("t1", { path: "session.jsonl:-3" }, undefined, undefined, ctx);
    assert.ok(!tailRes.isError, tailRes.content?.[0]?.text);
    const tailText = tailRes.content[0].text;
    assert.ok(tailText.startsWith(`[session.jsonl#${trueDiskTag}]\n`), `Expected true disk #HASH header, got:\n${tailText}`);
    assert.match(tailText, /lines 4\.\.6 of 6/);
    assert.match(tailText, /^4:/m);
    assert.match(tailText, /^5:/m);
    assert.match(tailText, /^6:/m);
    assert.doesNotMatch(tailText, /^3:/m);
    assert.ok(tailText.includes(`[thoughtSignature ${giantThoughtSig.length}ch omitted — pass :raw for verbatim]`), tailText);
    assert.ok(tailText.includes(`[encrypted_content ${giantEncrypted.length}ch omitted — pass :raw for verbatim]`), tailText);
    assert.ok(tailText.includes(`[payload ${giantBase64.length}ch omitted — pass :raw for verbatim]`), tailText);
    assert.ok(!tailText.includes(giantThoughtSig), "raw thoughtSignature must be collapsed");
    assert.ok(!tailText.includes(giantEncrypted), "raw encrypted_content must be collapsed");
    assert.ok(!tailText.includes(giantBase64), "raw base64 blob must be collapsed");
    assert.ok(tailText.includes(longProse), "normal long prose must NOT be collapsed");

    // 2. read({ path: "session.jsonl", tail: 3 }) normalizes identically via intent-normalizer
    const tailParamRes = await readTool.execute("t2", { path: "session.jsonl", tail: 3 }, undefined, undefined, ctx);
    assert.ok(!tailParamRes.isError, tailParamRes.content?.[0]?.text);
    assert.equal(tailParamRes.content[0].text, tailText);

    // 3. :raw preserves verbatim bytes
    const rawTailRes = await readTool.execute("t3", { path: "session.jsonl:-3:raw" }, undefined, undefined, ctx);
    assert.ok(!rawTailRes.isError, rawTailRes.content?.[0]?.text);
    const rawTailText = rawTailRes.content[0].text;
    assert.ok(rawTailText.includes(giantThoughtSig), ":raw must preserve thoughtSignature verbatim");
    assert.ok(rawTailText.includes(giantEncrypted), ":raw must preserve encrypted_content verbatim");
    assert.ok(rawTailText.includes(giantBase64), ":raw must preserve base64 blob verbatim");

    // 4. SnapshotStore edit safety: placeholder text cannot corrupt disk, while real line edit preserves raw disk bytes
    const badPlaceholderEdit = await editTool.execute(
      "e-bad",
      {
        input: `[session.jsonl#${trueDiskTag}]\nREPLACE MATCH:\n-{"id":4,"role":"assistant","thoughtSignature":"[thoughtSignature ${giantThoughtSig.length}ch omitted — pass :raw for verbatim]","text":"thinking step"}\n+{"id":4,"role":"assistant","text":"corrupted"}`,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(badPlaceholderEdit.isError, true, "editing with omitted placeholder must fail safely against true disk bytes");
    assert.equal(readFileSync(join(ws, "session.jsonl"), "utf8"), jsonlRaw, "disk file must remain untouched");

    // 5. Large >20-row .jsonl bypasses anti-blob summary on :-3 and returns true last 3 lines (23..25)
    const bigLines = Array.from({ length: 25 }, (_, i) =>
      JSON.stringify({ idx: i + 1, thoughtSignature: i >= 22 ? giantThoughtSig : "short", tag: `row-${i + 1}` }),
    );
    writeFileSync(join(ws, "big.jsonl"), `${bigLines.join("\n")}\n`, "utf8");
    const bigTailRes = await readTool.execute("t4", { path: "big.jsonl:-3" }, undefined, undefined, ctx);
    assert.ok(!bigTailRes.isError, bigTailRes.content?.[0]?.text);
    const bigTailText = bigTailRes.content[0].text;
    assert.match(bigTailText, /lines 23\.\.25 of 25/);
    assert.match(bigTailText, /^23:/m);
    assert.match(bigTailText, /^25:/m);
    assert.ok(bigTailText.includes("row-25"));
    assert.ok(bigTailText.includes(`[thoughtSignature ${giantThoughtSig.length}ch omitted — pass :raw for verbatim]`));

    // 6. Pretty-printed .json collapses giant thoughtSignature on non-:raw read, verbatim on :raw
    const prettyJson = JSON.stringify({ model: "gemini", thoughtSignature: giantThoughtSig, ok: true }, null, 2) + "\n";
    writeFileSync(join(ws, "trace.json"), prettyJson, "utf8");
    const jsonRead = await readTool.execute("t5", { path: "trace.json" }, undefined, undefined, ctx);
    assert.ok(!jsonRead.isError);
    assert.ok(jsonRead.content[0].text.includes(`[thoughtSignature ${giantThoughtSig.length}ch omitted — pass :raw for verbatim]`));
    assert.ok(!jsonRead.content[0].text.includes(giantThoughtSig));
    const jsonRawRead = await readTool.execute("t6", { path: "trace.json:raw" }, undefined, undefined, ctx);
    assert.ok(!jsonRawRead.isError);
    assert.ok(jsonRawRead.content[0].text.includes(giantThoughtSig));

    // 7. Frame tail read: read("sa:scout:-5") returns lines 16..20 of 20 with read-only header
    const frameStore = new EvidenceStore(sessionId, stateHome);
    const frameBody = Array.from({ length: 20 }, (_, i) => `scout line ${i + 1}`).join("\n");
    frameStore.record({ kind: "subagent", tool: "subagent", aliases: ["sa:scout"], trust: "tool", payload: frameBody });
    frameStore.close();

    const frameTailRes = await readTool.execute("t7", { path: "sa:scout:-5" }, undefined, undefined, ctx);
    assert.ok(!frameTailRes.isError, frameTailRes.content?.[0]?.text);
    const frameTailText = frameTailRes.content[0].text;
    assert.match(frameTailText, /\[sa:scout · frame · read-only · no edit hash · lines 16\.\.20 of 20\]/);
    assert.match(frameTailText, /^16:scout line 16$/m);
    assert.match(frameTailText, /^20:scout line 20$/m);
    assert.doesNotMatch(frameTailText, /^15:/m);
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(ws, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  }
});

test("L3.2 globalThis.fs ({ tail } on readLines/readJsonl + mkdir/copy/readdir/write) across V8, Node 24, Python 3 + restricted read-only enforcement", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-fs-")));
  const leanDir = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-lean-")));
  const session = new ShellSession({ registerTool() {}, on() {} }, makeFakeLeanRuntime(leanDir));
  registerShellBridgeOps();
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    sessionKey: `v89_fs_${Date.now()}`,
  });

  try {
    mkdirSync(join(ws, "logs"), { recursive: true });
    writeFileSync(
      join(ws, "logs/app.log"),
      [
        "INFO boot",
        "ERR first failure",
        "INFO ok",
        "ERR second failure",
        "ERR third failure",
        "WARN tail warn",
        "ERR fourth failure",
      ].join("\n") + "\n",
      "utf8",
    );

    const giantSig = `SIG_${"QwErTy1234567890+/".repeat(18)}==`;
    writeFileSync(
      join(ws, "events.jsonl"),
      [
        JSON.stringify({ n: 1, tag: "a" }),
        JSON.stringify({ n: 2, tag: "b" }),
        JSON.stringify({ n: 3, tag: "c", thoughtSignature: giantSig }),
        JSON.stringify({ n: 4, tag: "d", thoughtSignature: giantSig }),
        JSON.stringify({ n: 5, tag: "e", thoughtSignature: giantSig }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(join(ws, ".env"), "SECRET_TOKEN=supersecret123\n", "utf8");

    const rwCtx = makeFakeCtx(ws, `sess-fs-rw-${Date.now()}`);

    // 1. V8 REPL live test
    const v8Res = await adapter.execute(
      "cm-v8-fs",
      {
        interpreter: "v8",
        code: `
          const tailLines = await fs.readLines("logs/app.log", { tail: 2, grep: "ERR" });
          const tailJsonl = await fs.readJsonl("events.jsonl", { tail: 3 });
          const tailJsonlRaw = await fs.readJsonl("events.jsonl", { tail: 2, raw: true });
          const mk = await fs.mkdir("v8-out/sub");
          const wr = await fs.write("v8-out/sub/a.txt", "hello v8\\nline2\\n");
          const cp = await fs.copy("v8-out/sub/a.txt", "v8-out/sub/b.txt");
          const entries = await fs.readdir("v8-out/sub");
          const typed = await fs.readdir("v8-out", { withFileTypes: true });
          let secretWriteBlocked = false;
          try { await fs.write(".env", "HACK=1"); } catch { secretWriteBlocked = true; }
          let secretCopyBlocked = false;
          try { await fs.copy(".env", "v8-out/leak.txt"); } catch { secretCopyBlocked = true; }
          return { tailLines, tailJsonl, tailJsonlRaw, mk, wr, cp, entries, typed, secretWriteBlocked, secretCopyBlocked };
        `,
      },
      undefined,
      undefined,
      rwCtx,
    );
    assert.ok(!v8Res.isError, v8Res.content?.[0]?.text);
    const v8Val = JSON.parse(v8Res.content[0].text.match(/\{[\s\S]*\}/)[0]);
    assert.deepEqual(
      v8Val.tailLines.lines.map((l) => [l.line, l.text]),
      [[5, "ERR third failure"], [7, "ERR fourth failure"]],
    );
    assert.equal(v8Val.tailJsonl.rows.length, 3);
    assert.deepEqual(v8Val.tailJsonl.rows.map((r) => r.line), [3, 4, 5]);
    assert.ok(
      String(v8Val.tailJsonl.rows[2].data.thoughtSignature).includes(`[thoughtSignature ${giantSig.length}ch omitted`),
      `Expected collapsed thoughtSignature in fs.readJsonl, got ${v8Val.tailJsonl.rows[2].data.thoughtSignature}`,
    );
    assert.equal(v8Val.tailJsonlRaw.rows[1].data.thoughtSignature, giantSig);
    assert.equal(v8Val.mk.ok, true);
    assert.equal(v8Val.wr.ok, true);
    assert.match(v8Val.wr.hash, /^[0-9A-F]{8}$/);
    assert.equal(v8Val.cp.ok, true);
    assert.deepEqual(v8Val.entries, ["a.txt", "b.txt"]);
    assert.equal(v8Val.typed[0].name, "sub");
    assert.equal(v8Val.typed[0].isDir, true);
    assert.equal(v8Val.secretWriteBlocked, true);
    assert.equal(v8Val.secretCopyBlocked, true);
    assert.equal(readFileSync(join(ws, "v8-out/sub/b.txt"), "utf8"), "hello v8\nline2\n");

    // 2. Node 24 isolated bridge live test
    const nodeRes = await adapter.execute(
      "cm-node-fs",
      {
        interpreter: "node",
        code: `
          const tailJsonl = await fs.readJsonl("events.jsonl", { tail: 2 });
          await fs.mkdir("node-out");
          const wr = await fs.write("node-out/n.txt", "from node\\n");
          await fs.copy("node-out/n.txt", "node-out/n-copy.txt");
          const entries = await fs.readdir("node-out");
          return { lines: tailJsonl.rows.map(r => r.line), sig: tailJsonl.rows[0].data.thoughtSignature, wrOk: wr.ok, entries };
        `,
      },
      undefined,
      undefined,
      rwCtx,
    );
    assert.ok(!nodeRes.isError, nodeRes.content?.[0]?.text);
    const nodeText = nodeRes.content[0].text;
    assert.ok(nodeText.includes('"n-copy.txt"'), nodeText);
    assert.ok(nodeText.includes("thoughtSignature"), nodeText);
    assert.ok(nodeText.includes("omitted"), nodeText);
    assert.equal(readFileSync(join(ws, "node-out/n-copy.txt"), "utf8"), "from node\n");

    // 3. Python 3 live test
    const pyRes = await adapter.execute(
      "cm-py-fs",
      {
        interpreter: "python3",
        code: `
import json
tail_j = jeito.fs.read_jsonl("events.jsonl", tail=2)
jeito.fs.mkdir("py-out")
wr = jeito.fs.write("py-out/p.txt", "from python\\n")
jeito.fs.copy("py-out/p.txt", "py-out/p-copy.txt")
entries = jeito.fs.readdir("py-out")
print(json.dumps({
    "lines": [r["line"] for r in tail_j["rows"]],
    "sig": tail_j["rows"][0]["data"]["thoughtSignature"],
    "wr_ok": wr["ok"],
    "entries": entries,
}))
        `.trim(),
      },
      undefined,
      undefined,
      rwCtx,
    );
    assert.ok(!pyRes.isError, pyRes.content?.[0]?.text);
    const pyText = pyRes.content[0].text;
    assert.ok(pyText.includes('"p-copy.txt"'), pyText);
    assert.ok(pyText.includes("omitted"), pyText);
    assert.equal(readFileSync(join(ws, "py-out/p-copy.txt"), "utf8"), "from python\n");

    // 4. Restricted read-only enforcement (capability check + live V8 + live Node 24)
    const roTools = [{ name: "read" }, { name: "grep" }, { name: "codemode" }];
    assert.equal(checkBridgeOpCapability("fs.readdir", roTools).ok, true);
    assert.equal(checkBridgeOpCapability("fs.mkdir", roTools).ok, false);
    assert.equal(checkBridgeOpCapability("fs.copy", roTools).ok, false);
    assert.equal(checkBridgeOpCapability("fs.write", roTools).ok, false);

    const roCtx = makeFakeCtx(ws, `sess-fs-ro-${Date.now()}`, roTools);
    const roV8 = await adapter.execute(
      "cm-ro-v8",
      {
        interpreter: "v8",
        code: `
          const entries = await fs.readdir("v8-out/sub");
          const tail = await fs.readLines("logs/app.log", { tail: 2 });
          const blocked = {};
          for (const [name, fn] of [
            ["mkdir", () => fs.mkdir("ro-blocked-dir")],
            ["write", () => fs.write("ro-blocked.txt", "nope")],
            ["copy", () => fs.copy("logs/app.log", "ro-copy.log")],
          ]) {
            try { await fn(); blocked[name] = false; } catch { blocked[name] = true; }
          }
          return { entries, tailCount: tail.lines.length, blocked };
        `,
      },
      undefined,
      undefined,
      roCtx,
    );
    assert.ok(!roV8.isError, roV8.content?.[0]?.text);
    const roVal = JSON.parse(roV8.content[0].text.match(/\{[\s\S]*\}/)[0]);
    assert.deepEqual(roVal.entries, ["a.txt", "b.txt"]);
    assert.equal(roVal.tailCount, 2);
    assert.deepEqual(roVal.blocked, { mkdir: true, write: true, copy: true });
    assert.equal(existsSync(join(ws, "ro-blocked-dir")), false);
    assert.equal(existsSync(join(ws, "ro-blocked.txt")), false);
    assert.equal(existsSync(join(ws, "ro-copy.log")), false);
  } finally {
    await session.dispose();
    rmSync(ws, { recursive: true, force: true });
    rmSync(leanDir, { recursive: true, force: true });
  }
});

test("L3.3 read('cm-1') / read('sh-1') -> edit('[cm-1#HASH]', verify: 'run') patches, syntax-gates, and executes in 1 call", async () => {
  const ws = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-cells-")));
  const leanDir = realpathSync(mkdtempSync(join(tmpdir(), "jeito-v89-lean-cells-")));
  const session = new ShellSession({ registerTool() {}, on() {} }, makeFakeLeanRuntime(leanDir));
  registerShellBridgeOps();
  const tools = createHarnessTools();
  const readTool = tools.get("read");
  const editTool = tools.get("edit");
  const adapter = createCodemodeAdapter(makeStubNative(), session, {
    defaultInterpreter: "v8",
    sessionKey: `v89_cells_${Date.now()}`,
  });

  try {
    const ctx = makeFakeCtx(ws, `sess-cells-${Date.now()}`);

    // 1. Run cm-1 via codemode
    const run1 = await adapter.execute(
      "cm-seed",
      {
        interpreter: "v8",
        code: [
          "const factor = 10;",
          "const label = 'v1';",
          "return { label, result: factor * 3 };",
        ].join("\n"),
      },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(!run1.isError, run1.content?.[0]?.text);
    const run1AllText = run1.content.map((b) => b.text ?? "").join("\n");
    assert.match(run1AllText, /\[cm-1#[0-9A-F]{8}/);

    // 2. read("cm-1") returns numbered lines 1..K with [cm-1#HASH]
    const readCm1 = await readTool.execute("r-cm1", { path: "cm-1" }, undefined, undefined, ctx);
    assert.ok(!readCm1.isError, readCm1.content?.[0]?.text);
    const readCm1Text = readCm1.content[0].text;
    const hashMatch = /^\[cm-1#([0-9A-F]{8})\]/m.exec(readCm1Text);
    assert.ok(hashMatch, `Expected [cm-1#HASH] header, got:\n${readCm1Text}`);
    const cm1Hash = hashMatch[1];
    assert.match(readCm1Text, /^1:const factor = 10;$/m);
    assert.match(readCm1Text, /^3:return \{ label, result: factor \* 3 \};$/m);

    // Also test tail selector on saved cell: read("cm-1:-1")
    const readCm1Tail = await readTool.execute("r-cm1-tail", { path: "cm-1:-1" }, undefined, undefined, ctx);
    assert.ok(!readCm1Tail.isError, readCm1Tail.content?.[0]?.text);
    assert.match(readCm1Tail.content[0].text, /lines 3\.\.3 of 3/);
    assert.match(readCm1Tail.content[0].text, /^3:return \{ label, result: factor \* 3 \};$/m);

    // 3. Stale hash refuses cleanly with fresh [cm-1#ACTUAL_HASH]
    const staleEdit = await editTool.execute(
      "e-stale",
      {
        input: `[cm-1#DEADBEEF]\nREPLACE MATCH:\n-const factor = 10;\n+const factor = 99;`,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(staleEdit.isError, true);
    assert.ok(staleEdit.content[0].text.includes(`[cm-1#${cm1Hash}]`), staleEdit.content[0].text);

    // 4. Pre-commit JS/TS syntax gate refuses broken patch without creating cm-2
    const badSyntaxEdit = await editTool.execute(
      "e-syntax",
      {
        input: `[cm-1#${cm1Hash}]\nREPLACE MATCH:\n-const factor = 10;\n+const factor = (((;`,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(badSyntaxEdit.isError, true);
    assert.match(badSyntaxEdit.content[0].text, /syntax/i);
    const missingCm2 = await readTool.execute("r-cm2-missing", { path: "cm-2" }, undefined, undefined, ctx);
    assert.equal(missingCm2.isError, true, "rejected syntax patch must not create cm-2");

    // 5. Valid edit("[cm-1#HASH]\nREPLACE MATCH:...", verify: "run") creates [cm-2#NEW_HASH] and executes it in 1 call!
    const patchedRun = await editTool.execute(
      "e-run",
      {
        input: [
          `[cm-1#${cm1Hash}]`,
          "REPLACE MATCH:",
          "-const factor = 10;",
          "-const label = 'v1';",
          "+const factor = 14;",
          "+const label = 'v2';",
        ].join("\n"),
        verify: "run",
      },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(!patchedRun.isError, patchedRun.content?.[0]?.text);
    const patchedText = patchedRun.content[0].text;
    assert.match(patchedText, /^\[cm-2#[0-9A-F]{8}\]/m, patchedText);
    assert.equal(patchedRun.structuredContent?.verify?.ok, true);
    assert.ok(patchedRun.structuredContent.verify.output.includes("42"), patchedRun.structuredContent.verify.output);
    assert.ok(patchedRun.structuredContent.verify.output.includes("v2"), patchedRun.structuredContent.verify.output);

    // 6. Bash sh-1 scratch cell: read("sh-1") -> edit("[sh-1#HASH]", verify: "run") creates sh-2 and runs it!
    const sh1 = await session.executeBash(
      { command: "MSG='hello-sh1'\necho \"$MSG\"", cwd: ws },
      undefined,
      ctx,
    );
    assert.ok(!sh1.isError, sh1.content?.[0]?.text);
    const sh1Id = sh1.details?.bodyId;
    assert.equal(sh1Id, "sh-1");

    const readSh1 = await readTool.execute("r-sh1", { path: "sh-1" }, undefined, undefined, ctx);
    assert.ok(!readSh1.isError, readSh1.content?.[0]?.text);
    const sh1HashMatch = /^\[sh-1#([0-9A-F]{8})\]/m.exec(readSh1.content[0].text);
    assert.ok(sh1HashMatch, readSh1.content[0].text);

    const editSh1 = await editTool.execute(
      "e-sh1",
      {
        input: `[sh-1#${sh1HashMatch[1]}]\nREPLACE MATCH:\n-MSG='hello-sh1'\n+MSG='hello-sh2-patched'`,
        verify: "run",
      },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(!editSh1.isError, editSh1.content?.[0]?.text);
    assert.match(editSh1.content[0].text, /^\[sh-2#[0-9A-F]{8}\]/m, editSh1.content[0].text);
    assert.equal(editSh1.structuredContent?.verify?.ok, true);
    assert.ok(editSh1.structuredContent.verify.output.includes("hello-sh2-patched"), editSh1.structuredContent.verify.output);
  } finally {
    await session.dispose();
    rmSync(ws, { recursive: true, force: true });
    rmSync(leanDir, { recursive: true, force: true });
  }
});
