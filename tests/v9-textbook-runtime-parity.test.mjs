// Live L3 CI Textbook-Runtime Parity & Stage-2 Cross-Branch Synergy Gate.
// Boots the real V8ReplClient + real temp git workspace + real EvidenceStore (frames.sqlite)
// + real pi-nav graph.sqlite + real codeweave-pi tools + real guidepin hooks, and executes
// representative live snippets for EVERY advertised v9 textbook card & all 4 cross-branch synergies.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { registerEditTool } from "../extensions/codeweave-pi/src/tools/edit.ts";
import { registerGrepTool } from "../extensions/codeweave-pi/src/tools/grep.ts";
import { registerRefsTool } from "../extensions/codeweave-pi/src/tools/refs.ts";
import { graphSyncWithPiNav } from "../extensions/codeweave-pi/src/core/pi-nav-native.ts";
import { createCompletionClaimGate, PATCH_UNCOMMITTED_TAG } from "../extensions/guidepin/completion-claim-gate.ts";
import { SignalRingBuffer } from "../extensions/guidepin/signal-bus.ts";
import { getEvidenceStore } from "../extensions/shell/codemode-evidence.ts";
import { compileEgoRunCode } from "../extensions/shell/codemode-ego.ts";
import { formatV8ReplResult } from "../extensions/shell/codemode-v8-host.ts";
import { getOrCreateLabWorkspace, resetLab } from "../extensions/shell/lab-workspace.ts";
import { normalizeOrganOpArgs } from "../extensions/shell/organ-contracts.ts";
import { runLabBisect, runLabCompare, runPatchLspOverlay } from "../extensions/shell/v8-lab-ops.ts";
import { V8ReplClient } from "../extensions/shell/v8-repl-client.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "ci@jeito.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Parity CI"], { cwd: dir });
}

function gitCommitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) {
      tools.set(def.name, def);
    },
    tool(name) {
      const found = tools.get(name);
      if (!found) throw new Error(`Tool not registered: ${name}`);
      return found;
    },
  };
}

function computeEditHash(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 8).toUpperCase();
}

function createRealHostBridge({ workDir, sessionId, egoCaptures = [] }) {
  const pi = makeFakePi();
  registerEditTool(pi);
  registerGrepTool(pi, { splitRefs: true });
  registerRefsTool(pi);
  const editTool = pi.tool("edit");
  const ctx = {
    cwd: workDir,
    sessionManager: { getSessionId: () => sessionId, getCwd: () => workDir, getBranch: () => [] },
  };

  return async (tool, rawArgs) => {
    const args = tool.includes(".")
      ? normalizeOrganOpArgs(tool, rawArgs).payload
      : (Array.isArray(rawArgs) ? (rawArgs[0] ?? {}) : (rawArgs ?? {}));
    if (tool === "read") {
      const p = String(args.path || "").replace(/:(?:full|raw)$/i, "");
      const abs = resolve(workDir, p);
      if (!existsSync(abs)) return { ok: false, error: `ENOENT: ${p}` };
      const rawText = readFileSync(abs, "utf8");
      const hash = computeEditHash(rawText);
      return { ok: true, value: { ok: true, path: p, hash, rawText, text: `[${p}#${hash}]\n${rawText}` } };
    }
    if (tool === "edit") {
      const input = String(args.input || "");
      const res = await editTool.execute("tc-edit", { input, verify: args.verify, cwd: workDir }, undefined, undefined, ctx);
      if (res.isError) {
        return { ok: false, error: res.content?.[0]?.text || "edit failed", value: res.structuredContent };
      }
      return { ok: true, value: res.structuredContent };
    }
    if (tool === "write") {
      const rel = String(args.path || "");
      const abs = resolve(workDir, rel);
      writeFileSync(abs, String(args.content ?? ""), "utf8");
      const content = readFileSync(abs, "utf8");
      return { ok: true, value: { ok: true, path: rel, hash: computeEditHash(content) } };
    }
    if (tool === "fs.writeBatchAtomic") {
      const edits = Array.isArray(args.edits) ? args.edits : [];
      const filesOut = [];
      for (const e of edits) {
        const abs = resolve(workDir, String(e.path));
        writeFileSync(abs, String(e.after ?? ""), "utf8");
        filesOut.push({ path: e.path, status: "edited", hash: computeEditHash(String(e.after ?? "")) });
      }
      return { ok: true, value: { ok: true, status: "success", files: filesOut } };
    }
    if (tool === "patch.lsp") {
      const res = await runPatchLspOverlay({
        baseCwd: workDir,
        sessionId,
        files: args.files || {},
        paths: args.paths,
      });
      return { ok: true, value: res };
    }
    if (tool === "lab.compare") {
      const res = await runLabCompare({
        baseCwd: workDir,
        sessionId,
        branches: args.branches,
        patches: args.patches,
        test: args.test,
        lsp: args.lsp,
        bench: args.bench,
      });
      return { ok: true, value: res };
    }
    if (tool === "lab.bisect") {
      const res = await runLabBisect({
        baseCwd: workDir,
        sessionId,
        good: args.good,
        bad: args.bad,
        check: args.check,
        paths: args.paths,
      });
      return { ok: true, value: res };
    }
    if (tool === "ego.run") {
      const compiled = compileEgoRunCode(String(args.code ?? ""), {
        isFn: args.isFn === true,
        data: args.data,
      });
      egoCaptures.push({ raw: args, compiled });
      // Execute the compiled closure against a lightweight mock (page, task) harness to prove valid JS/TS output!
      const fn = new Function("page", "task", `return (async () => {\n${compiled}\n})();`);
      const mockPage = {
        visited: [],
        async goto(url) { this.visited.push(url); },
        async title() { return `Title:${this.visited.at(-1) || ""}`; },
      };
      const value = await fn(mockPage, { spaceId: args.spaceId || "default" });
      return { ok: true, value: { ok: true, compiled, value } };
    }
    return { ok: false, error: `Unhandled mock tool: ${tool}` };
  };
}

// ============================================================================
// 1. Live V8 Execution Parity of EVERY v9 Textbook Card + Synergies 1 & 2
// ============================================================================
test("v9 Textbook-Runtime Parity (L3): executes every v9 textbook card live in V8ReplClient including worldState & trace_calls SQL join", async (t) => {
  const work = makeTempDir("jeito-v9-parity-");
  const sessionDir = makeTempDir("jeito-v9-parity-sess-");
  const sessionId = `parity-${Math.random().toString(36).slice(2, 8)}`;
  initGitRepo(work);

  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "tests"), { recursive: true });
  mkdirSync(join(work, "dumps"), { recursive: true });
  mkdirSync(join(work, "fixtures"), { recursive: true });
  mkdirSync(join(work, "config"), { recursive: true });

  writeFileSync(join(work, "package.json"), JSON.stringify({ name: "parity-fixture", type: "module" }, null, 2) + "\n");

  // Source module used for patch(), ?rev=HEAD, trace(), trace.diff(), fc/Decimal, probe.fuzz(), verify.perturb()
  writeFileSync(
    join(work, "src", "pricing.ts"),
    [
      "export function applyDiscount(cents: number, bps: number): number {",
      "  const clamped = Math.max(0, Math.min(10_000, bps));",
      "  return Math.round((cents * (10_000 - clamped)) / 10_000);",
      "}",
      "",
      "export function deadHelper(x: number): number {",
      "  if (x > 99999) return x * 2;",
      "  return x + 1;",
      "}",
      "",
      "export function toMinorNaive(amount: number): number {",
      "  return Math.round(amount * 100);",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(work, "tests", "pricing.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { applyDiscount } from "../src/pricing.ts";',
      "",
      'test("applyDiscount computes 10% off cleanly", () => {',
      "  assert.equal(applyDiscount(1000, 1000), 900);",
      "  assert.equal(applyDiscount(1000, 0), 1000);",
      "});",
    ].join("\n") + "\n",
  );

  // Incident JSONL dump for .sql()
  writeFileSync(
    join(work, "dumps", "incident.jsonl"),
    [
      JSON.stringify({ id: "req-1", status: "ok", latency_ms: 14 }),
      JSON.stringify({ id: "req-2", status: "error", latency_ms: 420 }),
      JSON.stringify({ id: "req-3", status: "error", latency_ms: 910 }),
    ].join("\n") + "\n",
  );

  // HTML fixture with rowspan/colspan table + JSON-LD
  writeFileSync(
    join(work, "fixtures", "pricing.html"),
    [
      "<!doctype html>",
      '<html><head><title>Plans</title><script type="application/ld+json">{"@type":"Product","name":"Jeito"}</script></head>',
      '<body><h1>Enterprise Plans</h1><table id="plans">',
      '<thead><tr><th rowspan="2">Tier</th><th colspan="2">Price</th></tr><tr><th>Monthly</th><th>Annual</th></tr></thead>',
      "<tbody><tr><td>Pro</td><td>$49</td><td>$490</td></tr></tbody>",
      "</table></body></html>",
    ].join("\n") + "\n",
  );

  // Comment-preserving YAML, JSONC, TOML fixtures
  writeFileSync(
    join(work, "config", "pipeline.yaml"),
    "# keep-yaml-comment\nretries: 3\nmode: fast\n",
  );
  writeFileSync(
    join(work, "config", "settings.jsonc"),
    "{\n  // keep-jsonc-comment\n  \"strict\": false,\n  \"target\": \"ES2022\"\n}\n",
  );
  writeFileSync(
    join(work, "Cargo.toml"),
    "# keep-toml-comment\n[package]\nname = \"demo\"\nversion = \"0.1.0\"\n",
  );

  gitCommitAll(work, "initial parity fixture");

  // Index real pi-nav graph.sqlite so sql() joins code_symbols <-> trace_calls LIVE!
  await graphSyncWithPiNav({ root: work, timeoutMs: 15_000 });

  // Seed EvidenceStore (frames.sqlite) with a refs & subagent frame for last.refs + $frame("sa:scout")
  const evidenceStore = getEvidenceStore(sessionDir);
  evidenceStore.record({
    kind: "tool",
    tool: "refs",
    aliases: ["last:refs"],
    trust: "tool",
    payload: "refs src/pricing.ts::applyDiscount",
    structuredJson: {
      ok: true,
      target: "src/pricing.ts::applyDiscount",
      callers: { items: [{ path: "tests/pricing.test.mjs", line: 6, symbol: "applyDiscount" }] },
    },
  });
  evidenceStore.record({
    kind: "tool",
    tool: "subagent",
    explicitId: "sa:scout",
    aliases: ["sa:scout"],
    trust: "tool",
    payload: "Scout verified pricing module.",
  });

  const egoCaptures = [];
  const client = new V8ReplClient({
    cwd: work,
    sessionDir,
    framesDbPath: evidenceStore.dbPath,
    toolHandler: createRealHostBridge({ workDir: work, sessionId, egoCaptures }),
  });

  t.after(async () => {
    try { await client.dispose(); } catch {}
    try { resetLab({ baseCwd: work, sessionId, branch: "a" }); } catch {}
    try { resetLab({ baseCwd: work, sessionId, branch: "b" }); } catch {}
    rmSync(work, { recursive: true, force: true });
    rmSync(sessionDir, { recursive: true, force: true });
  });

  // --- Card 1f: last.<tool>, last.all(), $frame() ---
  const card1f = await client.eval(`
    const callerLines = last.refs.callers.map((c) => c.path + ":" + c.line);
    const scout = $frame("sa:scout");
    return { callerLines, scoutText: scout.text };
  `);
  assert.equal(card1f.ok, true, card1f.error);
  assert.deepEqual(card1f.value.callerLines, ["tests/pricing.test.mjs:6"]);
  assert.match(card1f.value.scoutText, /Scout verified pricing module/);

  // --- Card 2e: HTML DOM .$() / .tables() / .jsonLd() ---
  const cardHtml = await client.eval(`
    const htmlDoc = await read("fixtures/pricing.html");
    return {
      h1: htmlDoc.$("h1").text(),
      tables: htmlDoc.$("table#plans").tables(),
      ld: htmlDoc.jsonLd(),
    };
  `);
  assert.equal(cardHtml.ok, true, cardHtml.error);
  assert.equal(cardHtml.value.h1, "Enterprise Plans");
  assert.equal(cardHtml.value.tables[0].objects[0].Tier, "Pro");
  assert.equal(cardHtml.value.ld[0].name, "Jeito");

  // --- Card 2e: Lossless Comment-Preserving .yaml() / .jsonc() / .toml() ---
  const cardCst = await client.eval(`
    const y = (await read("config/pipeline.yaml")).yaml();
    y.set("retries", 7);
    await y.save();

    const j = (await read("config/settings.jsonc")).jsonc();
    j.set("strict", true);
    await j.save();

    const tm = (await read("Cargo.toml")).toml();
    tm.set("package.version", "0.2.0");
    await tm.save();

    return { y: y.get("retries"), j: j.get("strict"), tm: tm.get("package.version") };
  `);
  assert.equal(cardCst.ok, true, cardCst.error);
  assert.equal(cardCst.value.y, 7);
  assert.equal(cardCst.value.j, true);
  assert.equal(cardCst.value.tm, "0.2.0");
  assert.match(readFileSync(join(work, "config", "pipeline.yaml"), "utf8"), /# keep-yaml-comment[\s\S]*retries: 7/);
  assert.match(readFileSync(join(work, "config", "settings.jsonc"), "utf8"), /\/\/ keep-jsonc-comment[\s\S]*"strict": true/);
  assert.match(readFileSync(join(work, "Cargo.toml"), "utf8"), /# keep-toml-comment[\s\S]*version = "0\.2\.0"/);

  // Restore clean git tree before testing patch() / ?rev=HEAD / guidepin Synergy 1
  execFileSync("git", ["checkout", "--", "config/pipeline.yaml", "config/settings.jsonc", "Cargo.toml"], { cwd: work });

  // --- Card 3f + Synergy 1: patch() -> p.lsp() -> p.import() -> worldState -> guidepin -> p.commit() ---
  const signalBus = new SignalRingBuffer();
  const claimGate = createCompletionClaimGate();
  signalBus.observeUserTurn("Update applyDiscount");

  const stageRes = await client.eval(`
    const p = patch("discount-v2");
    await p.replaceSymbol(
      "src/pricing.ts::applyDiscount",
      "export function applyDiscount(cents: number, bps: number): number { return Math.round((cents * (10_000 - Math.max(0, Math.min(10_000, bps)))) / 10_000) + 1; }"
    );
    const vLsp = await p.lsp();
    const vMod = await p.import("./src/pricing.ts");
    return { clean: vLsp.clean, stagedOut: vMod.applyDiscount(1000, 1000) };
  `);
  assert.equal(stageRes.ok, true, stageRes.error);
  assert.equal(stageRes.value.clean, true);
  assert.equal(stageRes.value.stagedOut, 901);
  assert.deepEqual(stageRes.worldState?.uncommittedPatchFiles, ["src/pricing.ts"]);
  assert.equal(stageRes.worldState?.uncommittedPatches?.[0]?.varName, "p");

  const formattedStage = formatV8ReplResult(stageRes, { evidenceStore, cellId: "cm-1" });
  assert.deepEqual(formattedStage.details.worldState?.uncommittedPatchFiles, ["src/pricing.ts"]);
  assert.match(
    formattedStage.content[0].text,
    /\[uncommitted patch: p \(1 file — call await p\.commit\(\) to write disk\)\]/,
  );

  // Feed formatted codemode event into REAL guidepin SignalRingBuffer & CompletionClaimGate!
  const snapBeforeCommit = signalBus.observeToolResult({
    toolName: "codemode",
    input: { code: "// helper wrapper with no regex clues" },
    content: formattedStage.content,
    details: formattedStage.details,
    isError: false,
  });
  assert.deepEqual(snapBeforeCommit.uncommittedPatchFiles, ["src/pricing.ts"]);

  claimGate.observeToolResult({
    toolName: "codemode",
    input: { code: "// helper wrapper with no regex clues" },
    content: formattedStage.content,
    details: formattedStage.details,
    isError: false,
  });
  const blockedClaim = claimGate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: [{ type: "text", text: "Applied the fix to src/pricing.ts." }] },
    cwd: work,
  });
  assert.equal(blockedClaim.shouldNudge, true, "guidepin must block premature completion via deterministic worldState");
  assert.equal(blockedClaim.reason, "virtual-patch-uncommitted");
  assert.ok(blockedClaim.nudgeMessage?.startsWith(PATCH_UNCOMMITTED_TAG));
  assert.ok(blockedClaim.nudgeMessage?.includes("src/pricing.ts"));

  // Now commit via p.commit() and confirm worldState deterministically clears to [] AND ?rev=HEAD sees old version!
  const commitRes = await client.eval(`
    const committed = await p.commit();
    const headMod = await import("./src/pricing.ts?rev=HEAD");
    const liveMod = await import("./src/pricing.ts?ts=" + Date.now());
    return {
      committedOk: committed.ok,
      headVal: headMod.applyDiscount(1000, 1000),
      liveVal: liveMod.applyDiscount(1000, 1000),
    };
  `);
  assert.equal(commitRes.ok, true, commitRes.error);
  assert.equal(commitRes.value.committedOk, true);
  assert.equal(commitRes.value.headVal, 900, "?rev=HEAD must execute committed HEAD version");
  assert.equal(commitRes.value.liveVal, 901, "live disk module must reflect p.commit()");
  assert.deepEqual(commitRes.worldState?.uncommittedPatchFiles, []);

  const formattedCommit = formatV8ReplResult(commitRes, { evidenceStore, cellId: "cm-2" });
  assert.deepEqual(formattedCommit.details.worldState?.uncommittedPatchFiles, []);
  assert.equal(formattedCommit.content[0].text.includes("[uncommitted patch:"), false);

  const snapAfterCommit = signalBus.observeToolResult({
    toolName: "codemode",
    input: { code: "// committed via helper" },
    content: formattedCommit.content,
    details: formattedCommit.details,
    isError: false,
  });
  assert.deepEqual(snapAfterCommit.uncommittedPatchFiles, []);

  claimGate.observeToolResult({
    toolName: "codemode",
    input: { code: "// committed via helper" },
    content: formattedCommit.content,
    details: formattedCommit.details,
    isError: false,
  });
  // After commit, virtual-patch-uncommitted must NOT trigger anymore!
  const postCommitEval = claimGate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: [{ type: "text", text: "Committed src/pricing.ts." }] },
    cwd: work,
  });
  assert.notEqual(postCommitEval.reason, "virtual-patch-uncommitted");

  // Restore src/pricing.ts to clean HEAD for subsequent trace / perturb / lab checks
  execFileSync("git", ["checkout", "--", "src/pricing.ts"], { cwd: work });

  // --- Card 2e + 4d + Synergy 2: .sql() (FROM t + FROM rows), trace(), trace.diff(), and SQL code_symbols LEFT JOIN trace_calls! ---
  const cardSqlTrace = await client.eval(`
    const dumpDoc = await read("dumps/incident.jsonl");
    const errsT = dumpDoc.sql("SELECT id, latency_ms FROM t WHERE status = 'error' ORDER BY latency_ms DESC");
    const errsRowsAlias = dumpDoc.sql("SELECT id FROM rows WHERE status = 'error' ORDER BY latency_ms DESC");

    const baseTrace = await trace({ run: "node --experimental-strip-types --test tests/pricing.test.mjs", focus: "src/pricing.ts" });

    // Synergy 2: join static pi-nav code_symbols with live trace_calls virtual table in ONE query!
    const joined = await sql(
      "SELECT s.file, s.name, COALESCE(tc.count, 0) AS hits, COALESCE(tc.is_dead, 1) AS is_dead "
      + "FROM code_symbols s LEFT JOIN trace_calls tc ON s.file = tc.file AND s.name = tc.name "
      + "WHERE s.file = 'src/pricing.ts' ORDER BY hits DESC, s.name ASC"
    );

    // trace.diff comparing baseTrace vs a Patch with a dead/hot shift
    const noisyPatch = patch("noisy");
    await noisyPatch.replaceSymbol(
      "src/pricing.ts::applyDiscount",
      "export function applyDiscount(cents: number, bps: number): number { let acc = 0; for (let i = 0; i < 6; i++) acc += deadHelper(i); return Math.round((cents * (10_000 - bps)) / 10_000) + (acc * 0); }"
    );
    const tDiff = await trace.diff(baseTrace, noisyPatch, { focus: "src/pricing.ts" });
    noisyPatch.drop("src/pricing.ts");

    return { errsT, errsRowsAlias, baseTraceOk: baseTrace.ok, joined, tDiff };
  `);
  assert.equal(cardSqlTrace.ok, true, cardSqlTrace.error);
  assert.deepEqual(cardSqlTrace.value.errsT.map((r) => r.id), ["req-3", "req-2"]);
  assert.deepEqual(cardSqlTrace.value.errsRowsAlias.map((r) => r.id), ["req-3", "req-2"]);
  assert.equal(cardSqlTrace.value.baseTraceOk, true);
  const applyRow = cardSqlTrace.value.joined.find((r) => r.name === "applyDiscount");
  const deadRow = cardSqlTrace.value.joined.find((r) => r.name === "deadHelper");
  assert.ok(applyRow && applyRow.hits >= 2, `Expected applyDiscount hits >= 2, got ${JSON.stringify(cardSqlTrace.value.joined)}`);
  assert.ok(deadRow && deadRow.hits === 0 && deadRow.is_dead === 1, `Expected deadHelper hits === 0 & is_dead === 1, got ${JSON.stringify(cardSqlTrace.value.joined)}`);
  assert.ok(
    cardSqlTrace.value.tDiff.newlyActivated.some((f) => f.name === "deadHelper" && f.candidateCount >= 6),
    `Expected trace.diff newlyActivated deadHelper, got ${JSON.stringify(cardSqlTrace.value.tDiff)}`,
  );

  // --- Card 4d: fc + Decimal + probe.fuzz + verify.perturb ---
  const cardAdv = await client.eval(`
    fc.assert(fc.property(fc.integer({ min: 0, max: 10_000 }), (c) => c >= 0));
    const exact = new Decimal(1.005).mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
    const fuzzed = await probe.fuzz(
      "src/pricing.ts::toMinorNaive",
      [fc.integer({ min: 1000, max: 5000 }).map((n) => n / 1000)],
      {
        numRuns: 200,
        seed: 42,
        check: (out, x) => out === new Decimal(x).mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber(),
      }
    );
    const pert = await verify.perturb({
      files: ["src/pricing.ts"],
      sweeps: ["decimal", "mutants"],
      test: "node --experimental-strip-types --test tests/pricing.test.mjs",
    });
    return { exact, fuzzed, pert };
  `);
  assert.equal(cardAdv.ok, true, cardAdv.error);
  assert.equal(cardAdv.value.exact, 101);
  assert.equal(cardAdv.value.fuzzed.failed, true);
  assert.equal(cardAdv.value.fuzzed.counterexample[0], 1.005);
  assert.ok(cardAdv.value.pert.sweeps.decimal.failures >= 1, "verify.perturb must flag toMinorNaive decimal midpoint drift");

  // --- Card 5b: ego.run typed closure compilation ---
  const cardEgo = await client.eval(`
    const res = await ego.run(
      async (page, task, d) => {
        await page.goto(d.url);
        return { title: await page.title(), spaceId: task.spaceId };
      },
      { data: { url: "http://127.0.0.1:4173/settings" } }
    );
    return res;
  `);
  assert.equal(cardEgo.ok, true, cardEgo.error);
  assert.equal(cardEgo.value.ok, true);
  assert.equal(cardEgo.value.value.title, "Title:http://127.0.0.1:4173/settings");
  assert.equal(egoCaptures.length, 1);

  // --- Card 3f: lab.compare & lab.bisect ---
  const labA = getOrCreateLabWorkspace(work, sessionId, "a");
  const labB = getOrCreateLabWorkspace(work, sessionId, "b");
  writeFileSync(
    join(labA.labRoot, "src", "pricing.ts"),
    readFileSync(join(work, "src", "pricing.ts"), "utf8").replace("Math.max(0,", "Math.max(0, /* fast */"),
  );
  writeFileSync(
    join(labB.labRoot, "src", "pricing.ts"),
    readFileSync(join(work, "src", "pricing.ts"), "utf8").replace("10_000 - clamped", "10_000 - clamped - 100"),
  );

  const cardLab = await client.eval(`
    const cmp = await lab.compare(["a", "b"], {
      test: "node --experimental-strip-types --test tests/pricing.test.mjs",
      lsp: true,
    });
    const bis = await lab.bisect({
      good: "HEAD",
      bad: "@lab:b",
      check: "node --experimental-strip-types --test tests/pricing.test.mjs",
    });
    return { cmp, bis };
  `);
  assert.equal(cardLab.ok, true, cardLab.error);
  assert.equal(cardLab.value.cmp.recommended, "a");
  assert.equal(cardLab.value.bis.ok, true);
  assert.ok(cardLab.value.bis.culpritFiles.includes("src/pricing.ts"));
});

// ============================================================================
// 2. Synergy 3: [CALLERS OF file::Sym] Import-Alias Tracking & Refs Clustering
// ============================================================================
test("Synergy 3: [CALLERS OF file::Sym] & refs() track ES/CJS import aliases, preserve local alias names on rewrite, and catch aliased spread residue", async (t) => {
  const root = makeTempDir("jeito-v9-synergy3-alias-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "alias-fixture", type: "module" }) + "\n");
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(
    join(root, "src", "pricing.ts"),
    "export function applyDiscount(cents: number, rate: number): number {\n  return cents - rate;\n}\n",
  );
  writeFileSync(
    join(root, "src", "direct.ts"),
    'import { applyDiscount } from "./pricing.ts";\nexport const d = applyDiscount(100, 10);\n',
  );
  writeFileSync(
    join(root, "src", "aliased.ts"),
    'import { applyDiscount as disc } from "./pricing.ts";\nexport const a = disc(200, 20);\n',
  );
  writeFileSync(
    join(root, "src", "cjs-aliased.cjs"),
    'const { applyDiscount: cjsDisc } = require("./pricing.ts");\nmodule.exports = cjsDisc(300, 30);\n',
  );
  writeFileSync(
    join(root, "src", "aliased-spread.ts"),
    'import { applyDiscount as disc } from "./pricing.ts";\nexport const s = (args: [number, number]) => disc(...args);\n',
  );

  const pi = makeFakePi();
  registerRefsTool(pi);
  registerEditTool(pi);
  const refsTool = pi.tool("refs");
  const editTool = pi.tool("edit");
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => "synergy3-alias", getCwd: () => root, getBranch: () => [] },
  };

  // 1. refs() must classify BOTH direct `applyDiscount(100, 10)` AND aliased `disc(200, 20)` / `disc(...args)`!
  const refsRes = await refsTool.execute("tc-refs", { target: "src/pricing.ts::applyDiscount" }, undefined, undefined, ctx);
  assert.ok(!refsRes.isError, refsRes.content?.[0]?.text);
  const refsSites = refsRes.structuredContent?.sites ?? [];
  assert.ok(refsSites.some((s) => s.path === "src/aliased.ts" && s.callText.includes("disc(200, 20)")), `refs must include aliased disc() site: ${JSON.stringify(refsSites)}`);
  assert.ok(refsSites.some((s) => s.path === "src/aliased-spread.ts" && s.isResidue === true), `refs must classify aliased disc(...args) as residue: ${JSON.stringify(refsSites)}`);

  // 2. [CALLERS OF] without ALLOW RESIDUE must detect aliased spread `disc(...args)` as residue (0 disk writes, parks direct.ts + aliased.ts)!
  const parkedRes = await editTool.execute(
    "tc-edit-1",
    {
      input: [
        "[CALLERS OF src/pricing.ts::applyDiscount]",
        "REWRITE: applyDiscount($A, $B) => applyDiscount($A, { bps: $B })",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(parkedRes.isError, true, "aliased spread residue must refuse atomic commit");
  const parkedText = parkedRes.content[0].text;
  assert.match(parkedText, /src\/aliased-spread\.ts/);
  assert.match(parkedText, /patch_draft_\d+/);
  // Disk must remain untouched (0 disk writes)
  assert.match(readFileSync(join(root, "src", "aliased.ts"), "utf8"), /disc\(200, 20\)/);

  // 3. [CALLERS OF] with ALLOW RESIDUE rewrites BOTH direct.ts (`applyDiscount`) AND aliased.ts (`disc` preserved, NOT mangled to `applyDiscount`!)
  const appliedRes = await editTool.execute(
    "tc-edit-2",
    {
      input: [
        "[CALLERS OF src/pricing.ts::applyDiscount]",
        "REWRITE: applyDiscount($A, $B) => applyDiscount($A, { bps: $B })",
        "ALLOW RESIDUE",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.ok(!appliedRes.isError, appliedRes.content?.[0]?.text);
  const directAfter = readFileSync(join(root, "src", "direct.ts"), "utf8");
  const aliasedAfter = readFileSync(join(root, "src", "aliased.ts"), "utf8");
  const cjsAfter = readFileSync(join(root, "src", "cjs-aliased.cjs"), "utf8");
  assert.match(directAfter, /applyDiscount\(100, \{ bps: 10 \}\)/);
  assert.match(aliasedAfter, /disc\(200, \{ bps: 20 \}\)/, `aliased caller must preserve local alias 'disc', got:\n${aliasedAfter}`);
  assert.equal(aliasedAfter.includes("applyDiscount(200"), false, "aliased caller must NEVER be mangled to out-of-scope 'applyDiscount('");
  assert.match(cjsAfter, /cjsDisc\(300, \{ bps: 30 \}\)/, `CJS aliased caller must preserve local alias 'cjsDisc', got:\n${cjsAfter}`);
});
