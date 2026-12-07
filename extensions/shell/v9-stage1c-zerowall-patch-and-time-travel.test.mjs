import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { getCodemodeBridge, registerShellBridgeOps } from "./codemode-adapter.ts";
import { compileEgoRunCode } from "./codemode-ego.ts";
import { EvidenceStore, getEvidenceStore } from "./codemode-evidence.ts";
import { CodemodeLibStore } from "./codemode-lib.ts";
import { createV8ReplHostToolHandler, buildLiveSessionSnapshot } from "./codemode-v8-host.ts";
import { getOrCreateLabWorkspace, resetLab } from "./lab-workspace.ts";
import { ShellSession } from "./shell-session.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
}

function gitCommitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

function computeEditHash(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 8).toUpperCase();
}

// ============================================================================
// 1. Zero-Wall `frames.sqlite` Bridge (`last`, `last.all`, `$frame`, `[STALE]`)
//    + Table 2C Shape/Contract Fixes + 1-Line `TypeError` Shape Witness
// ============================================================================
test("Stage 1C #1: Zero-wall frames.sqlite bridge (last.*, last.all, $frame, [STALE]) + Table 2C decorators + TypeError witness", async (t) => {
  const work = makeTempDir("jeito-s1c-bridge-");
  const sessionDir = makeTempDir("jeito-s1c-sess-");
  const sessionId = `s1c-sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const store = getEvidenceStore({ sessionManager: { getSessionId: () => sessionId }, cwd: work }, sessionId);
  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
    framesDbPath: store.dbPath,
  });

  t.after(async () => {
    await repl.dispose();
    store.close();
    rmSync(work, { recursive: true, force: true });
    rmSync(store.dir, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  // Create real files including a >45KB JSON file
  mkdirSync(join(work, "src"), { recursive: true });
  const aPath = join(work, "src", "a.ts");
  const bPath = join(work, "src", "b.ts");
  const hugeJsonPath = join(work, "huge.json");
  writeFileSync(aPath, "export const alpha = 1;\nexport const beta = 2;\n", "utf8");
  writeFileSync(bPath, "export const gamma = 3;\n", "utf8");
  const hugeData = {
    version: 9,
    items: Array.from({ length: 800 }, (_, i) => ({ id: i, slug: `item-${i}`, payload: "x".repeat(45) })),
  };
  writeFileSync(hugeJsonPath, JSON.stringify(hugeData, null, 2), "utf8");

  // Seed frames.sqlite with direct-tool frames (`refs`, 2x `read`, `grep`, `bash` >45KB, `sa:scout`)
  const refsPayload = {
    ok: true,
    status: "success",
    target: "src/a.ts::alpha",
    callers: { ok: true, items: [{ path: "src/b.ts", line: 1, symbol: "gamma" }, { path: "src/a.ts", line: 2, symbol: "beta" }] },
    imports: { ok: true, items: [{ path: "src/a.ts", symbol: "alpha", line: 1 }] },
    docs: { ok: true, items: [] },
    coupled: { ok: true, items: [] },
  };
  const fRefs = store.record({
    kind: "tool",
    tool: "refs",
    aliases: ["last:refs"],
    trust: "tool",
    payload: "refs text summary",
    structuredJson: refsPayload,
    cwd: work,
  });
  const fRead1 = store.record({
    kind: "tool",
    tool: "read",
    aliases: ["last:read"],
    trust: "tool",
    payload: "[src/a.ts#11111111]\n1:export const alpha = 1;\n2:export const beta = 2;\n",
    structuredJson: { ok: true, path: "src/a.ts", hash: "11111111", rawText: "export const alpha = 1;\nexport const beta = 2;\n", text: "[src/a.ts#11111111]\n1:export const alpha = 1;\n2:export const beta = 2;\n" },
    cwd: work,
  });
  const fRead2 = store.record({
    kind: "tool",
    tool: "read",
    aliases: ["last:read"],
    trust: "tool",
    payload: "[src/b.ts#22222222]\n1:export const gamma = 3;\n",
    structuredJson: { ok: true, path: "src/b.ts", hash: "22222222", rawText: "export const gamma = 3;\n", text: "[src/b.ts#22222222]\n1:export const gamma = 3;\n" },
    cwd: work,
  });
  const bigBashJson = JSON.stringify({ ok: true, rows: Array.from({ length: 1200 }, (_, i) => ({ idx: i, val: "y".repeat(35) })) });
  assert.ok(Buffer.byteLength(bigBashJson, "utf8") > 45_000, "test bash output must exceed 45KB");
  store.record({
    kind: "tool",
    tool: "bash",
    aliases: ["last:bash"],
    trust: "tool",
    payload: bigBashJson,
    structuredJson: { exitCode: 0, stdout: bigBashJson, output: bigBashJson },
    cwd: work,
  });
  store.record({
    kind: "subagent",
    tool: "subagent",
    slug: "scout",
    aliases: ["sa:scout", "sa:last"],
    trust: "subagent",
    payload: JSON.stringify({ agent: "scout", findings: ["alpha", "beta"] }),
    structuredJson: { agent: "scout", findings: ["alpha", "beta"] },
    cwd: work,
  });

  // Wire host handler supporting read (summarized huge.json + multi-file), diff, frames.last, etc.
  registerShellBridgeOps({ fallbackSessionKey: sessionId });
  const bridge = getCodemodeBridge();
  const execCtx = {
    cwd: work,
    sessionManager: { getSessionId: () => sessionId },
    tools: [{ name: "read" }, { name: "refs" }, { name: "grep" }, { name: "diff" }, { name: "edit" }, { name: "lsp_validate" }],
    async executeTool(name, args) {
      if (name === "read") {
        if (Array.isArray(args?.paths)) {
          return {
            isError: false,
            result: {
              structuredContent: {
                ok: true,
                files: args.paths.map((p) => {
                  const raw = readFileSync(resolve(work, p), "utf8");
                  return { ok: true, path: p, hash: computeEditHash(raw), rawText: raw, text: `[${p}]\n${raw}` };
                }),
              },
            },
          };
        }
        if (String(args?.path || "").includes("huge.json")) {
          // Simulate ShapeDigest summary truncation from read() on >40KB JSON!
          return {
            isError: false,
            result: {
              structuredContent: {
                ok: true,
                path: "huge.json",
                summarized: true,
                complete: false,
                status: "summarized",
                text: "[huge.json#AAAA1111]\n[ShapeDigest summary: 800 items truncated...]",
                rawText: "[ShapeDigest summary: 800 items truncated...]",
              },
            },
          };
        }
        const p = String(args?.path || "").split(":", 1)[0];
        const raw = readFileSync(resolve(work, p), "utf8");
        return {
          isError: false,
          result: { structuredContent: { ok: true, path: p, hash: computeEditHash(raw), rawText: raw, text: `[${p}]\n${raw}` } },
        };
      }
      if (name === "diff") {
        return {
          isError: false,
          result: {
            structuredContent: {
              ok: true,
              diff: [
                "diff --git a/src/a.ts b/src/a.ts",
                "--- a/src/a.ts",
                "+++ b/src/a.ts",
                "@@ -1,2 +1,2 @@",
                "-export const alpha = 1;",
                "+export const alpha = 99;",
                " export const beta = 2;",
              ].join("\n"),
            },
          },
        };
      }
      if (name === "refs") {
        return { isError: false, result: { structuredContent: refsPayload } };
      }
      return { isError: true, result: { content: [{ type: "text", text: `Unknown mock tool: ${name}` }] } };
    },
  };

  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx,
    cwd: work,
    resolveBridgeOp: (op) => bridge.get(op),
    libStore: new CodemodeLibStore(sessionDir),
    evidenceStore: store,
  }));

  const snap = buildLiveSessionSnapshot({ cwd: work }, store, sessionDir);

  // 1a. Live V8 verification of last.*, last.all, $frame, s.last, all({settle}), all(cursorFn), huge.json, sh.json, multi-read, diff
  const r1 = await repl.eval(`
    const callerPaths = last.refs.callers.map((c) => c.path);
    const dedupedPaths = last.refs.paths;
    const refsFrameId = last.refs._frameId;
    const allReads = last.all("read");
    const directTool1 = $frame(${JSON.stringify(fRefs.canonicalId)});
    const directScout = $frame("sa:scout");
    const sLastData = s.last("refs")?.data;

    const settledArr = await all([Promise.resolve(7), Promise.reject(new Error("boom"))], { settle: true });
    const settledObj = await all({ okOne: Promise.resolve("hi"), badOne: Promise.reject(new Error("nope")) }, { settle: true });

    let pageCalls = 0;
    const paged = await all(async (cursor) => {
      pageCalls++;
      return { items: [pageCalls * 10, pageCalls * 10 + 1], nextCursor: "c" + pageCalls };
    }, { maxPages: 2 });

    const hugeRead = await read("huge.json");
    const hugeParsed = hugeRead.json();

    const multiRead = await read([{ path: "src/a.ts" }, { path: "src/b.ts" }]);
    const multiPaths = [...multiRead].map((f) => f.path);
    const refsFromObj = await refs({ path: "src/a.ts" });

    const seededBashFrame = await frames.last("bash");
    const seededBashParsed = seededBashFrame.json();
    const shOut = await sh("node -e 'console.log(JSON.stringify({ x: 42 }))'");
    const shDirectJson = await sh.json("node -e 'console.log(JSON.stringify({ y: 99 }))'");

    const diffRes = await diff({});

    return {
      callerPaths,
      dedupedPaths,
      refsFrameId,
      allReadsPaths: allReads.map((r) => r.path),
      directTool1Target: directTool1?.target,
      directScoutFindings: directScout?.findings,
      sLastTarget: sLastData?.target,
      settledArr: settledArr.map((x) => ({ ok: x.ok, status: x.status, value: x.value, error: x.error })),
      settledObj: {
        okOne: { ok: settledObj.okOne.ok, status: settledObj.okOne.status, value: settledObj.okOne.value },
        badOne: { ok: settledObj.badOne.ok, status: settledObj.badOne.status, error: settledObj.badOne.error },
      },
      paged: { items: [...paged], pages: paged.pages, complete: paged.complete },
      hugeVersion: hugeParsed.version,
      hugeCount: hugeParsed.items.length,
      multiPaths,
      refsFromObjCallers: refsFromObj.callers.length,
      shJsonVal: shOut.json().x,
      shDirectJsonVal: shDirectJson.y,
      lastBashRowsLen: seededBashParsed.rows.length,
      diffFiles: diffRes.files.map((f) => f.path),
      diffAdded: diffRes.changedLines["src/a.ts"]?.added,
    };
  `, { cwd: work, sessionSnapshot: snap });

  assert.equal(r1.ok, true, r1.stack || r1.error);
  const v = r1.value;
  assert.deepEqual(v.callerPaths, ["src/b.ts", "src/a.ts"]);
  assert.deepEqual(v.dedupedPaths, ["src/b.ts", "src/a.ts"]);
  assert.equal(v.refsFrameId, fRefs.canonicalId);
  assert.deepEqual(v.allReadsPaths, ["src/a.ts", "src/b.ts"]);
  assert.equal(v.directTool1Target, "src/a.ts::alpha");
  assert.deepEqual(v.directScoutFindings, ["alpha", "beta"]);
  assert.equal(v.sLastTarget, "src/a.ts::alpha");
  assert.deepEqual(v.settledArr, [
    { ok: true, status: "fulfilled", value: 7 },
    { ok: false, status: "rejected", error: "boom" },
  ]);
  assert.equal(v.settledObj.okOne.ok, true);
  assert.equal(v.settledObj.okOne.status, "fulfilled");
  assert.equal(v.settledObj.badOne.ok, false);
  assert.equal(v.settledObj.badOne.status, "rejected");
  assert.equal(v.settledObj.badOne.error, "nope");
  assert.deepEqual(v.paged, { items: [10, 11, 20, 21], pages: 2, complete: false });
  assert.equal(v.hugeVersion, 9);
  assert.equal(v.hugeCount, 800);
  assert.deepEqual(v.multiPaths, ["src/a.ts", "src/b.ts"]);
  assert.equal(v.refsFromObjCallers, 2);
  assert.equal(v.shJsonVal, 42);
  assert.equal(v.shDirectJsonVal, 99);
  assert.equal(v.lastBashRowsLen, 1200);
  assert.deepEqual(v.diffFiles, ["src/a.ts"]);
  assert.deepEqual(v.diffAdded, [1]);

  // 1b. [STALE: last.read (src/b.ts edited)] check after file mutation
  await new Promise((r) => setTimeout(r, 25));
  writeFileSync(bPath, "export const gamma = 300;\n", "utf8");
  await repl.notifyRepoMutation([bPath]);
  const rStale = await repl.eval(`
    const rec = last.read;
    return { path: rec.path, stale: rec.stale, frameId: rec._frameId };
  `, { cwd: work, sessionSnapshot: snap });
  assert.equal(rStale.ok, true, rStale.error);
  assert.equal(rStale.value.stale, true);
  assert.equal(rStale.value.frameId, fRead2.canonicalId);
  assert.ok(
    Array.isArray(rStale.staleNotices) && rStale.staleNotices.some((s) => /\[stale-frame: last\.read \(src\/b\.ts edited\) \(note: await import\(\) auto-reloads fresh disk bytes\)\]/.test(s)),
    `Expected [stale-frame: last.read (src/b.ts edited) (note: await import() auto-reloads fresh disk bytes)] notice, got: ${JSON.stringify(rStale.staleNotices)}`,
  );

  // 1c. 1-line TypeError shape witness
  const rTypeErr = await repl.eval(`
    const myRefs = last.refs;
    return myRefs.nonexistentField.map((x) => x);
  `, { cwd: work, sessionSnapshot: snap });
  assert.equal(rTypeErr.ok, false);
  assert.equal(rTypeErr.errorName, "TypeError");
  assert.match(rTypeErr.error ?? "", /\[Shape hint: myRefs has \{.*callers\(2\).*\}.*use myRefs\.callers\.map\(\.\.\.\)\]/);

  // 1d. Shadowability of `last` and `$frame`
  const rShadow = await repl.eval(`
    const last = { custom: true };
    const $frame = () => "shadowed";
    return { custom: last.custom, f: $frame() };
  `, { cwd: work, sessionSnapshot: snap });
  assert.equal(rShadow.ok, true, rShadow.error);
  assert.deepEqual(rShadow.value, { custom: true, f: "shadowed" });
});

// ============================================================================
// 2. Live Zero-Disk `patch()` + Transitive `?rev=HEAD` / `?rev=@lab:exp` / `p.import()`
//    + Isolated `p.lsp()` + Atomic `p.commit()` + `edit(targets, fn)` Overload
// ============================================================================
test("Stage 1C #2: Zero-disk patch(), transitive p.import() + ?rev=HEAD + ?rev=@lab side-by-side, p.lsp(), p.commit() & edit() overload", async (t) => {
  const work = makeTempDir("jeito-s1c-world-");
  const stateHome = makeTempDir("jeito-s1c-world-frames-");
  const sessionDir = makeTempDir("jeito-s1c-world-sess-");
  const sessionId = "s1c-world-session";
  const store = new EvidenceStore(sessionId, stateHome, { cwd: work });
  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
    framesDbPath: store.dbPath,
  });

  t.after(async () => {
    await repl.dispose();
    store.close();
    try { resetLab({ baseCwd: work, sessionId, all: true }); } catch {}
    rmSync(work, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  initGitRepo(work);
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "tax.ts"), "export function applyTax(x: number): number {\n  return Math.round(x * 1.1);\n}\n", "utf8");
  writeFileSync(join(work, "src", "checkout.ts"), "import { applyTax } from './tax.ts';\nexport function checkoutTotal(x: number): number {\n  return applyTax(x);\n}\n", "utf8");
  writeFileSync(join(work, "src", "caller.ts"), "import { checkoutTotal } from './checkout.ts';\nexport const demo = () => checkoutTotal(100);\n", "utf8");
  gitCommitAll(work, "initial HEAD (1.1x tax)");

  // Modify working tree to 1.2x tax (uncommitted worktree!)
  writeFileSync(join(work, "src", "tax.ts"), "export function applyTax(x: number): number {\n  return Math.round(x * 1.2);\n}\n", "utf8");

  // Create a @lab:exp workspace with 2.0x tax!
  const expLab = getOrCreateLabWorkspace(work, sessionId, "exp");
  writeFileSync(join(expLab.labRoot, "src", "tax.ts"), "export function applyTax(x: number): number {\n  return Math.round(x * 2.0);\n}\n", "utf8");

  // Record a refs frame pointing to src/caller.ts:2
  store.record({
    kind: "tool",
    tool: "refs",
    aliases: ["last:refs"],
    trust: "tool",
    payload: "refs",
    structuredJson: {
      ok: true,
      target: "src/checkout.ts::checkoutTotal",
      callers: { ok: true, items: [{ path: "src/caller.ts", line: 2, symbol: "demo" }] },
      imports: { ok: true, items: [] },
      docs: { ok: true, items: [] },
      coupled: { ok: true, items: [] },
    },
    cwd: work,
  });

  // Track atomic `edit` tool invocations!
  const atomicEditCalls = [];
  registerShellBridgeOps({ fallbackSessionKey: sessionId });
  const bridge = getCodemodeBridge();

  const execCtx = {
    cwd: work,
    sessionManager: { getSessionId: () => sessionId },
    tools: [{ name: "read" }, { name: "edit" }, { name: "write" }, { name: "refs" }],
    async executeTool(name, args) {
      if (name === "read") {
        const rawPath = String(args?.path || "").split(":", 1)[0];
        const abs = resolve(work, rawPath);
        const raw = readFileSync(abs, "utf8");
        return {
          isError: false,
          result: { structuredContent: { ok: true, path: rawPath, hash: computeEditHash(raw), rawText: raw, text: `[${rawPath}]\n${raw}` } },
        };
      }
      if (name === "edit") {
        const input = String(args?.input || "");
        atomicEditCalls.push(input);
        // Apply simple section edits to disk so commit actually lands!
        const sections = input.split(/\n(?=\[[^\]]+\])/).filter((s) => s.trim());
        const editedFiles = [];
        for (const sec of sections) {
          const lines = sec.split("\n");
          const hdr = /^\[([^#\]]+)#([0-9A-F]{8})\]$/.exec(lines[0].trim());
          assert.ok(hdr, `Expected [path#HASH] header in atomic edit, got: ${lines[0]}`);
          const rel = hdr[1];
          const expectedHash = hdr[2];
          const abs = resolve(work, rel);
          const cur = readFileSync(abs, "utf8");
          assert.equal(computeEditHash(cur), expectedHash, `Hash mismatch for ${rel}`);
          const fileLines = cur.replace(/\r\n/g, "\n").split("\n");
          if (fileLines[fileLines.length - 1] === "") fileLines.pop();
          // Apply REPLACE/DELETE/INSERT ops (collected bottom-to-top)
          const ops = [];
          let i = 1;
          while (i < lines.length) {
            const l = lines[i].trim();
            const rep = /^REPLACE\s+(\d+)(?:\.\.(\d+))?:$/.exec(l);
            if (rep) {
              const sL = Number(rep[1]);
              const eL = rep[2] ? Number(rep[2]) : sL;
              i++;
              const newRows = [];
              while (i < lines.length && lines[i].startsWith("+")) {
                newRows.push(lines[i].slice(1));
                i++;
              }
              ops.push({ sL, eL, newRows });
              continue;
            }
            i++;
          }
          for (const op of ops.sort((a, b) => b.sL - a.sL)) {
            fileLines.splice(op.sL - 1, op.eL - op.sL + 1, ...op.newRows);
          }
          const next = fileLines.join("\n") + "\n";
          writeFileSync(abs, next, "utf8");
          editedFiles.push({ path: rel, status: "edited", hash: computeEditHash(next) });
        }
        return { isError: false, result: { structuredContent: { ok: true, status: "success", files: editedFiles } } };
      }
      return { isError: true, result: { content: [{ type: "text", text: `Unexpected tool ${name}` }] } };
    },
  };

  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx,
    cwd: work,
    resolveBridgeOp: (op) => bridge.get(op),
    libStore: new CodemodeLibStore(sessionDir),
    evidenceStore: store,
  }));

  const snap = buildLiveSessionSnapshot(execCtx, store, sessionDir);

  // 2a. Zero-disk patch + transitive p.import() + ?rev=HEAD + ?rev=@lab:exp + live worktree in ONE cell!
  const beforeTaxDisk = readFileSync(join(work, "src", "tax.ts"), "utf8");
  const beforeCallerDisk = readFileSync(join(work, "src", "caller.ts"), "utf8");

  const rWorlds = await repl.eval(`
    const p = patch("tax-v15");
    await p.replaceSymbol("src/tax.ts::applyTax", "export function applyTax(x: number): number {\\n  return Math.round(x * 1.5);\\n}");
    await p.rewrite(last.refs.callers, (line) => line.replace("checkoutTotal(100)", "checkoutTotal(200)"));

    // Defer & resolve residual lifecycle
    const res = p.defer({ path: "src/caller.ts", line: 2 }, "confirm 200 amount");
    const openBefore = p.residuals().length;
    await p.resolve(res.id, (snippet) => snippet);
    const openAfter = p.residuals().length;

    // Transitive world imports side-by-side in ONE cell!
    const headMod = await import("./src/checkout.ts?rev=HEAD");
    const liveMod = await import("./src/checkout.ts");
    const labMod = await import("./src/checkout.ts?rev=@lab:exp");
    const patchModV1 = await p.import("./src/checkout.ts");
    const patchCallerV1 = await p.import("./src/caller.ts");

    // Mutate p in-memory again to prove __jeito_pv cache-busting works!
    await p.replaceSymbol("src/tax.ts::applyTax", "export function applyTax(x: number): number {\\n  return Math.round(x * 1.75);\\n}");
    const patchModV2 = await p.import("./src/checkout.ts");

    // In-memory LSP check on broken virtual patch vs clean virtual patch
    const badPatch = patch("bad-types");
    await badPatch.replaceSymbol("src/tax.ts::applyTax", "export function applyTax(x: number): number {\\n  return 'not-a-number';\\n}");
    const badLsp = await badPatch.lsp();
    const goodLsp = await p.lsp();

    return {
      headTotal: headMod.checkoutTotal(100),
      liveTotal: liveMod.checkoutTotal(100),
      labTotal: labMod.checkoutTotal(100),
      patchV1Total: patchModV1.checkoutTotal(100),
      patchCallerDemo: patchCallerV1.demo(),
      patchV2Total: patchModV2.checkoutTotal(100),
      stagedFiles: p.files(),
      diffPreview: p.diff(),
      openBefore,
      openAfter,
      badLspClean: badLsp.clean,
      goodLspClean: goodLsp.clean,
    };
  `, { cwd: work, sessionSnapshot: snap });

  assert.equal(rWorlds.ok, true, rWorlds.stack || rWorlds.error);
  const wv = rWorlds.value;
  assert.equal(wv.headTotal, 110, "HEAD checkoutTotal(100) must transitively see HEAD's 1.1x tax.ts");
  assert.equal(wv.liveTotal, 120, "live checkoutTotal(100) must transitively see worktree's 1.2x tax.ts");
  assert.equal(wv.labTotal, 200, "@lab:exp checkoutTotal(100) must transitively see @lab:exp's 2.0x tax.ts");
  assert.equal(wv.patchV1Total, 150, "p.import('./src/checkout.ts') must transitively see patched 1.5x tax.ts");
  assert.equal(wv.patchCallerDemo, 300, "p.import('./src/caller.ts') must see patched caller(200) * patched tax(1.5) = 300");
  assert.equal(wv.patchV2Total, 175, "mutated p.import() must cache-bust via __jeito_pv to 1.75x");
  assert.deepEqual(wv.stagedFiles.sort(), ["src/caller.ts", "src/tax.ts"]);
  assert.match(wv.diffPreview, /diff --git a\/src\/tax\.ts b\/src\/tax\.ts/);
  assert.equal(wv.openBefore, 1);
  assert.equal(wv.openAfter, 0);
  assert.equal(wv.badLspClean, false, "p.lsp() must catch TypeScript type error in uncommitted virtual patch");
  assert.equal(wv.goodLspClean, true, "p.lsp() must pass on clean uncommitted virtual patch");

  // Crucial zero-disk check BEFORE commit!
  assert.equal(readFileSync(join(work, "src", "tax.ts"), "utf8"), beforeTaxDisk, "tax.ts MUST remain untouched on disk before p.commit()");
  assert.equal(readFileSync(join(work, "src", "caller.ts"), "utf8"), beforeCallerDisk, "caller.ts MUST remain untouched on disk before p.commit()");
  assert.equal(atomicEditCalls.length, 0);

  // 2b. Commit `p` from live heap -> ONE atomic `#HASH`-verified `tools.edit` call!
  const rCommit = await repl.eval(`return await p.commit();`, { cwd: work, sessionSnapshot: snap });
  assert.equal(rCommit.ok, true, rCommit.stack || rCommit.error);
  assert.equal(atomicEditCalls.length, 1, "p.commit() must compile all staged files into ONE atomic edit call");
  assert.match(readFileSync(join(work, "src", "tax.ts"), "utf8"), /x \* 1\.75/);
  assert.match(readFileSync(join(work, "src", "caller.ts"), "utf8"), /checkoutTotal\(200\)/);

  // 2c. Overload `edit(targets, fn)` shorthand
  const rEditOverload = await repl.eval(`
    return await edit("src/caller.ts", (src) => src.replace("checkoutTotal(200)", "checkoutTotal(250)"));
  `, { cwd: work, sessionSnapshot: snap });
  assert.equal(rEditOverload.ok, true, rEditOverload.stack || rEditOverload.error);
  assert.match(readFileSync(join(work, "src", "caller.ts"), "utf8"), /checkoutTotal\(250\)/);
});

// ============================================================================
// 3. Typed Closure `ego.run(async (page, task) => ...)` + `ego.space().tab().fillReact()`
//    + `lab.compare` + Hunk-Level `lab.bisect` Isolating 1 Bad Hunk out of 8!
// ============================================================================
test("Stage 1C #3: Typed closure ego.run(), ego.space().tab().fillReact(), lab.compare & hunk-level lab.bisect (1/8 hunks)", async (t) => {
  const work = makeTempDir("jeito-s1c-ego-lab-");
  const stateHome = makeTempDir("jeito-s1c-ego-frames-");
  const sessionDir = makeTempDir("jeito-s1c-ego-sess-");
  const sessionId = "s1c-ego-lab-session";
  const store = new EvidenceStore(sessionId, stateHome, { cwd: work });
  const repl = new V8ReplClient({
    cwd: work,
    sessionDir,
    framesDbPath: store.dbPath,
  });

  t.after(async () => {
    await repl.dispose();
    store.close();
    try { resetLab({ baseCwd: work, sessionId, all: true }); } catch {}
    rmSync(work, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  // 3a. Direct unit verification of compileEgoRunCode (TS stripping + param order + string compat)
  const compiledClosure = compileEgoRunCode(
    "async (page: { title(): Promise<string> }, task: any, d: { prefix: string }): Promise<string> => `${d.prefix}:${await page.title()}`",
    { isFn: true, data: { prefix: "TITLE" } },
  );
  assert.doesNotMatch(compiledClosure, /Promise<string>/, "TS annotations must be stripped");
  assert.match(compiledClosure, /__egoClosureFn\(page, task, data\)/);
  assert.match(compiledClosure, /"prefix":"TITLE"/);
  assert.equal(compileEgoRunCode("return await page.title();"), "return await page.title();", "Raw string ego.run must stay intact");

  // 3b. Mock ego-browser CLI capturing generated script & executing it in-process against a fake DOM/page
  const mockEgoBin = join(sessionDir, "mock-ego-bin.mjs");
  const egoLogFile = join(sessionDir, "ego-captured.json");
  writeFileSync(mockEgoBin, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const script = readFileSync(0, "utf8");
const calls = [];
globalThis.HTMLInputElement = { prototype: Object.defineProperty({}, "value", { set(v) { calls.push({ nativeSetter: v }); this._v = v; }, get() { return this._v ?? ""; }, configurable: true }) };
const fakeInput = Object.assign(Object.create(globalThis.HTMLInputElement.prototype), {
  tagName: "INPUT",
  _valueTracker: { setValue(v) { calls.push({ tracker: v }); } },
  focus() { calls.push({ focused: true }); },
  dispatchEvent(ev) { calls.push({ event: ev.type }); },
});
globalThis.InputEvent = class { constructor(type, init) { this.type = type; Object.assign(this, init); } };
globalThis.Event = class { constructor(type) { this.type = type; } };
globalThis.document = { querySelector(sel) { return sel === 'input[name="email"]' ? fakeInput : null; }, title: "Workday Portal" };
const fakePage = {
  label: "workday",
  async title() { return "Workday Portal"; },
  async url() { return "https://portal.example/apply"; },
  async evaluate(fn, arg) { return await fn(arg); },
};
const fakeTask = {
  spaceId: "career",
  async pages() { return [{ label: "workday" }]; },
  page() { return fakePage; },
  async newPage() { return fakePage; },
};
globalThis.listTaskSpaces = async () => [{ id: "career", name: "career", ownership: "agent" }];
globalThis.taskSpace = async () => fakeTask;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
await new AsyncFunction(script)();
writeFileSync(${JSON.stringify(egoLogFile)}, JSON.stringify({ calls, val: fakeInput._v }), "utf8");
`, "utf8");
  chmodSync(mockEgoBin, 0o755);

  // 3c. Set up a git repo with 8 distinct hunks across 2 files where ONLY hunk #6 introduces a bug!
  initGitRepo(work);
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "part1.ts"), [
    "export const f1 = () => 1;",
    "// sep 1",
    "// sep 1b",
    "export const f2 = () => 2;",
    "// sep 2",
    "// sep 2b",
    "export const f3 = () => 3;",
    "// sep 3",
    "// sep 3b",
    "export const f4 = () => 4;",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(work, "src", "part2.ts"), [
    "export const f5 = () => 5;",
    "// sep 5",
    "// sep 5b",
    "export const f6 = () => 6;",
    "// sep 6",
    "// sep 6b",
    "export const f7 = () => 7;",
    "// sep 7",
    "// sep 7b",
    "export const f8 = () => 8;",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(work, "check.mjs"), [
    "import { f1, f2, f3, f4 } from './src/part1.ts';",
    "import { f5, f6, f7, f8 } from './src/part2.ts';",
    "if (f6() < 0) { console.error('REGRESSION in f6:', f6()); process.exit(1); }",
    "console.log('OK', f1() + f2() + f3() + f4() + f5() + f6() + f7() + f8());",
    "",
  ].join("\n"), "utf8");
  gitCommitAll(work, "baseline 8 clean functions");

  // Create @lab:good-branch and @lab:bad-branch for lab.compare
  const labA = getOrCreateLabWorkspace(work, sessionId, "a");
  writeFileSync(join(labA.labRoot, "src", "part2.ts"), readFileSync(join(work, "src", "part2.ts"), "utf8").replace("() => 6;", "() => -999;"), "utf8");
  const labB = getOrCreateLabWorkspace(work, sessionId, "b");
  writeFileSync(join(labB.labRoot, "src", "part2.ts"), readFileSync(join(work, "src", "part2.ts"), "utf8").replace("() => 6;", "() => 60;"), "utf8");

  // Now apply 8 distinct hunks in current working tree where ONLY hunk #6 (`f6`) breaks check.mjs!
  writeFileSync(join(work, "src", "part1.ts"), [
    "export const f1 = () => 10;",
    "// sep 1",
    "// sep 1b",
    "export const f2 = () => 20;",
    "// sep 2",
    "// sep 2b",
    "export const f3 = () => 30;",
    "// sep 3",
    "// sep 3b",
    "export const f4 = () => 40;",
    "",
  ].join("\n"), "utf8");
  writeFileSync(join(work, "src", "part2.ts"), [
    "export const f5 = () => 50;",
    "// sep 5",
    "// sep 5b",
    "export const f6 = () => -666;", // <-- THE 1 BAD HUNK OUT OF 8!
    "// sep 6",
    "// sep 6b",
    "export const f7 = () => 70;",
    "// sep 7",
    "// sep 7b",
    "export const f8 = () => 80;",
    "",
  ].join("\n"), "utf8");

  const part2BeforeBisect = readFileSync(join(work, "src", "part2.ts"), "utf8");

  registerShellBridgeOps({ fallbackSessionKey: sessionId });
  const bridge = getCodemodeBridge();
  const execCtx = {
    cwd: work,
    sessionManager: { getSessionId: () => sessionId },
    tools: [{ name: "read" }, { name: "bash" }],
  };
  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx,
    cwd: work,
    resolveBridgeOp: (op) => bridge.get(op),
    libStore: new CodemodeLibStore(sessionDir),
    evidenceStore: store,
  }));

  const snap = buildLiveSessionSnapshot(execCtx, store, sessionDir);

  const rAll = await repl.eval(`
    // 1. Typed closure ego.run
    const egoClosureRes = await ego.run(
      async (page: any, task: any, d: { tag: string }) => {
        const title = await page.title();
        return { title, spaceId: task.spaceId, tag: d.tag };
      },
      { bin: data.mockEgoBin, data: { tag: "typed-closure" } },
    );

    // 2. ego.space("career").tab("workday").fillReact(...)
    const reactFillRes = await ego
      .space("career")
      .tab("workday")
      .fillReact('input[name="email"]', "alice@example.com", { bin: data.mockEgoBin });

    // 3. lab.compare(["a", "b"], { test, lsp })
    const cmpRes = await lab.compare(["a", "b"], {
      test: "node --experimental-strip-types check.mjs",
      lsp: true,
    });

    // 4. Hunk-level lab.bisect isolating 1 bad hunk out of 8!
    const bisectRes = await lab.bisect({
      good: "HEAD",
      bad: "current",
      check: "node --experimental-strip-types check.mjs",
    });

    return { egoClosureRes, reactFillRes, cmpRes, bisectRes };
  `, { cwd: work, data: { mockEgoBin }, sessionSnapshot: snap, timeoutMs: 30_000 });

  assert.equal(rAll.ok, true, rAll.stack || rAll.error);
  const { egoClosureRes, reactFillRes, cmpRes, bisectRes } = rAll.value;

  // Verify ego closure execution
  assert.equal(egoClosureRes.ok, true, egoClosureRes.error);
  assert.deepEqual(egoClosureRes.value, { title: "Workday Portal", spaceId: "career", tag: "typed-closure" });

  // Verify ego.space().tab().fillReact() used native HTMLInputElement prototype setter + _valueTracker + input/change events!
  assert.equal(reactFillRes.ok, true, reactFillRes.error);
  assert.equal(reactFillRes.filled, true);
  assert.equal(reactFillRes.matched, true);
  assert.equal(reactFillRes.spaceId, "career");
  const captured = JSON.parse(readFileSync(egoLogFile, "utf8"));
  assert.equal(captured.val, "alice@example.com");
  assert.ok(captured.calls.some((c) => c.nativeSetter === "alice@example.com"), "fillReact must use native prototype setter");
  assert.ok(captured.calls.some((c) => c.event === "input"), "fillReact must dispatch input event");
  assert.ok(captured.calls.some((c) => c.event === "change"), "fillReact must dispatch change event");

  // Verify lab.compare matrix
  assert.equal(cmpRes.ok, true, cmpRes.error);
  assert.equal(cmpRes.recommended, "b");
  const rowA = cmpRes.matrix.find((m) => m.branch === "a");
  const rowB = cmpRes.matrix.find((m) => m.branch === "b");
  assert.equal(rowA?.passed, false);
  assert.equal(rowB?.passed, true);
  assert.equal(rowB?.lsp?.clean, true);

  // Verify hunk-level lab.bisect isolated ONLY the 1 bad hunk (`f6 = () => -666`) out of 8 hunks!
  assert.equal(bisectRes.ok, true, bisectRes.error);
  assert.equal(bisectRes.status, "isolated");
  assert.equal(bisectRes.totalHunks, 8);
  assert.equal(bisectRes.culpritHunks.length, 1, `Expected 1 culprit hunk, got ${JSON.stringify(bisectRes.culpritHunks)}`);
  assert.equal(bisectRes.culpritHunks[0].path, "src/part2.ts");
  assert.match(bisectRes.culpritHunks[0].addedLines.join("\n"), /-666/);
  assert.ok(bisectRes.probesRun <= 10, `Expected <=10 ddmin probes for 8 hunks, got ${bisectRes.probesRun}`);
  assert.equal(readFileSync(join(work, "src", "part2.ts"), "utf8"), part2BeforeBisect, "lab.bisect MUST NOT mutate the real checkout!");
});
