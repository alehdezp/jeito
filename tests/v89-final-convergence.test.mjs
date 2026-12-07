import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { applyPatch } from "../extensions/codeweave-pi/src/core/patch-apply.ts";
import { callPiNav } from "../extensions/codeweave-pi/src/core/pi-nav-native.ts";
import { diffExportedSignatures } from "../extensions/codeweave-pi/src/core/signature-cascade.ts";
import { snapshots } from "../extensions/codeweave-pi/src/core/snapshot-store.ts";
import { renderSmartSummaryWithMetadata } from "../extensions/codeweave-pi/src/core/summary-renderer.ts";
import { validateLandedSyntax } from "../extensions/codeweave-pi/src/core/syntax-validation.ts";
import { registerRefsTool } from "../extensions/codeweave-pi/src/tools/refs.ts";
import { createCodemodeAdapter, getCodemodeBridge, registerShellBridgeOps } from "../extensions/shell/codemode-adapter.ts";
import { isCodemodeEnabledInSettings, resolvePiSettingsPath } from "../extensions/shell/index.ts";
import { ShellSession } from "../extensions/shell/shell-session.ts";
import { V8ReplClient } from "../extensions/shell/v8-repl-client.ts";
import { cleanupSessionLabs, resolveLabCwd, syncLabAsync } from "../shared/lab-workspace.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PI_NAV_BIN = join(REPO_ROOT, "extensions/codeweave-pi/native/pi-nav/bin/aarch64-apple-darwin/pi-nav");
const PI_NAV_NODE = join(REPO_ROOT, "extensions/codeweave-pi/native/pi-nav/native/pi_nav.darwin-arm64.node");

function makeNativeCodemodeMock() {
  return {
    name: "codemode",
    label: "codemode",
    description: "Run JS/TS",
    parameters: {
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
    },
    async execute() {
      return { content: [{ type: "text", text: "native-quickjs-ok" }] };
    },
  };
}

function makeMockPi(activeTools = []) {
  return {
    getActiveTools: () => [...activeTools],
    getAllTools: () => activeTools.map((name) => ({ name })),
    appendEntry() {},
  };
}

function makeBridgeExecCtx(cwd, activeTools) {
  const controller = new AbortController();
  return {
    cwd,
    tools: activeTools,
    sessionManager: { getSessionId: () => `sess-${Math.random().toString(36).slice(2, 10)}` },
    retainToolCalls() {
      return {
        signal: controller.signal,
        release: async () => {},
        collectUnreported: (u) => ({ usage: u }),
      };
    },
    async executeTool() {
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
}

// ---------------------------------------------------------------------------
// Item 1: Restricted Read-Only Subagent Sandbox in codemode
// ---------------------------------------------------------------------------
test("Item 1: restricted read-only codemode sandboxes cwd/@lab/V8/node/python3/fs while full-allow stays unconstrained", async (t) => {
  const baseTmp = mkdtempSync(join(tmpdir(), "v89-item1-"));
  const wsDir = join(baseTmp, "workspace");
  const outsideDir = join(baseTmp, "outside");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(wsDir, "inside.txt"), "INSIDE_OK=1\n");
  const outsideFile = join(outsideDir, "secret-outside.txt");
  writeFileSync(outsideFile, "OUTSIDE_LEAK=999\n");

  const replsToDispose = [];
  t.after(async () => {
    for (const r of replsToDispose) {
      try { await r.dispose(); } catch {}
    }
    rmSync(baseTmp, { recursive: true, force: true });
  });

  const roTools = ["read", "grep", "refs", "codemode"];
  const rwTools = ["read", "edit", "write", "bash", "codemode"];

  const roSession = new ShellSession(makeMockPi(roTools), { root: join(baseTmp, "lean-ro"), binary: "true" });
  const rwSession = new ShellSession(makeMockPi(rwTools), { root: join(baseTmp, "lean-rw"), binary: "true" });
  t.after(async () => {
    await roSession.dispose().catch(() => {});
    await rwSession.dispose().catch(() => {});
  });

  const sharedReplMap = new Map();
  const sharedGetReplClient = (ctx, replOpts) => {
    const resolvedCwd = realpathSync(replOpts?.cwd ?? ctx?.cwd ?? wsDir);
    const readOnly = Boolean(replOpts?.readOnly);
    const key = `${readOnly ? "ro" : "rw"}:${resolvedCwd}`;
    let client = sharedReplMap.get(key);
    if (!client) {
      client = new V8ReplClient({
        cwd: resolvedCwd,
        sessionDir: join(baseTmp, readOnly ? "ro-sess" : "rw-sess"),
        ...(readOnly ? { readOnly: true, allowedReadRoots: replOpts?.allowedReadRoots ?? [resolvedCwd] } : {}),
      });
      sharedReplMap.set(key, client);
      replsToDispose.push(client);
    }
    return client;
  };

  registerShellBridgeOps({
    session: roSession,
    getActiveTools: () => roTools,
  });

  const roAdapter = createCodemodeAdapter(makeNativeCodemodeMock(), roSession, {
    defaultInterpreter: "v8",
    getActiveTools: () => roTools,
    getRegisteredTools: () => roTools,
    getReplClient: sharedGetReplClient,
  });

  const roCtx = makeBridgeExecCtx(wsDir, roTools);

  // 1a. Gate codemode({ cwd }) outside workspace in restricted mode
  await assert.rejects(
    () => roAdapter.execute("t-cwd", { code: "return 1;", cwd: outsideDir }, undefined, undefined, roCtx),
    /Refused cwd outside workspace/i,
  );

  // 1b. Refuse @lab materialization in restricted mode
  await assert.rejects(
    () => roAdapter.execute("t-lab", { code: "return 1;", cwd: "@lab" }, undefined, undefined, roCtx),
    /Refused @lab workspace materialization/i,
  );

  // 1c. Refuse interpreter: "python3" in restricted mode
  await assert.rejects(
    () => roAdapter.execute("t-py", { code: "print(1)", interpreter: "python3" }, undefined, undefined, roCtx),
    /Read-only subagent cannot spawn unrestricted python3; use default v8/i,
  );

  // 1d. V8 REPL runs with readOnly: true (--permission --allow-fs-read=<wsDir>):
  // inside read succeeds, outside readFileSync & workspace writeFileSync fail with ERR_ACCESS_DENIED,
  // and bridge fs.read/fs.statBatch refuse outside paths!
  const v8Res = await roAdapter.execute(
    "t-v8-ro",
    {
      code: `
        const nodeFs = await import("node:fs");
        const inside = nodeFs.readFileSync(${JSON.stringify(join(wsDir, "inside.txt"))}, "utf8").trim();
        let outsideErr = "";
        try { nodeFs.readFileSync(${JSON.stringify(outsideFile)}, "utf8"); } catch (e) { outsideErr = e.code || e.message; }
        let writeErr = "";
        try { nodeFs.writeFileSync(${JSON.stringify(join(wsDir, "pwn.txt"))}, "x"); } catch (e) { writeErr = e.code || e.message; }
        let bridgeReadErr = "";
        try { await fs.read(${JSON.stringify(outsideFile)}); } catch (e) { bridgeReadErr = e.message; }
        const statOut = await fs.statBatch([${JSON.stringify(outsideFile)}]);
        return { inside, outsideErr, writeErr, bridgeReadErr, statOut };
      `,
    },
    undefined,
    undefined,
    roCtx,
  );
  const v8Text = v8Res.content.map((b) => b.text ?? "").join("\n");
  assert.match(v8Text, /INSIDE_OK=1/, `expected inside read ok: ${v8Text}`);
  assert.match(v8Text, /ERR_ACCESS_DENIED/, `expected V8 --permission ERR_ACCESS_DENIED: ${v8Text}`);
  assert.equal(existsSync(join(wsDir, "pwn.txt")), false, "restricted V8 must not write into workspace");
  assert.match(v8Text, /Refused to read file outside workspace/i, `expected bridge fs.read refusal: ${v8Text}`);
  assert.match(v8Text, /Refused to stat path outside workspace/i, `expected bridge fs.statBatch refusal: ${v8Text}`);

  // 1e. interpreter: "node" enforces --permission --allow-fs-read=<wsDir> in restricted mode
  const nodeRoRes = await roAdapter.execute(
    "t-node-ro",
    {
      interpreter: "node",
      code: `
        import fsNode from "node:fs";
        const inside = fsNode.readFileSync(${JSON.stringify(join(wsDir, "inside.txt"))}, "utf8").trim();
        let outsideCode = "";
        try { fsNode.readFileSync(${JSON.stringify(outsideFile)}, "utf8"); } catch (e) { outsideCode = e.code || String(e); }
        let writeCode = "";
        try { fsNode.writeFileSync(${JSON.stringify(join(wsDir, "pwn-node.txt"))}, "x"); } catch (e) { writeCode = e.code || String(e); }
        console.log(JSON.stringify({ inside, outsideCode, writeCode }));
      `,
    },
    undefined,
    undefined,
    roCtx,
  );
  const nodeRoText = nodeRoRes.content.map((b) => b.text ?? "").join("\n");
  assert.match(nodeRoText, /INSIDE_OK=1/, `restricted node inside read should work: ${nodeRoText}`);
  assert.match(nodeRoText, /ERR_ACCESS_DENIED/, `restricted node must block outside read/write: ${nodeRoText}`);
  assert.equal(existsSync(join(wsDir, "pwn-node.txt")), false, "restricted node must not write into workspace");

  // 1f. Full-allow session remains 100% unconstrained and gets a separate non-readOnly V8 client!
  registerShellBridgeOps({
    session: rwSession,
    getActiveTools: () => rwTools,
  });
  const rwAdapter = createCodemodeAdapter(makeNativeCodemodeMock(), rwSession, {
    defaultInterpreter: "v8",
    getActiveTools: () => rwTools,
    getRegisteredTools: () => rwTools,
    getReplClient: sharedGetReplClient,
  });
  const rwCtx = makeBridgeExecCtx(wsDir, rwTools);
  const rwRes = await rwAdapter.execute(
    "t-v8-rw",
    {
      cwd: outsideDir,
      code: `
        const nodeFs = await import("node:fs");
        const direct = nodeFs.readFileSync(${JSON.stringify(outsideFile)}, "utf8").trim();
        const bridged = (await fs.read(${JSON.stringify(outsideFile)})).trim();
        return { direct, bridged };
      `,
    },
    undefined,
    undefined,
    rwCtx,
  );
  const rwText = rwRes.content.map((b) => b.text ?? "").join("\n");
  assert.match(rwText, /OUTSIDE_LEAK=999/, `full-allow session must stay unconstrained: ${rwText}`);
  const roKey = `ro:${realpathSync(wsDir)}`;
  const rwKey = `rw:${realpathSync(outsideDir)}`;
  assert.equal(sharedReplMap.get(roKey)?.isReadOnly, true);
  assert.equal(sharedReplMap.get(rwKey)?.isReadOnly, false);
});

// ---------------------------------------------------------------------------
// Item 2: Default-View refs("qp:option") / storage:* / ctx:* / env:*
// ---------------------------------------------------------------------------
test("Item 2: default-view refs routes qp:*, storage:*, ctx:*, env:* straight to @contract state map", async (t) => {
  const wsDir = mkdtempSync(join(tmpdir(), "v89-item2-"));
  t.after(() => rmSync(wsDir, { recursive: true, force: true }));
  mkdirSync(join(wsDir, "src"), { recursive: true });
  writeFileSync(join(wsDir, "package.json"), JSON.stringify({ name: "contract-demo" }));
  writeFileSync(
    join(wsDir, "src", "app.tsx"),
    [
      'import { createContext, useContext } from "react";',
      "export const FooContext = createContext<string>('init');",
      "export function readAll(url: URL) {",
      "  const opt = url.searchParams.get('option');",
      "  const tok = localStorage.getItem('auth');",
      "  const ctx = useContext(FooContext);",
      "  const key = process.env.API_KEY;",
      "  return { opt, tok, ctx, key };",
      "}",
      "export function writeAll(url: URL) {",
      "  url.searchParams.set('option', 'pro');",
      "  localStorage.setItem('auth', 'ok');",
      "}",
    ].join("\n"),
  );

  let refsTool;
  registerRefsTool({
    registerTool(def) {
      refsTool = def;
    },
  });
  assert.ok(refsTool, "refs tool registered");

  // Warm native pi-nav graph index so the <2ms @contract state map path runs live
  await callPiNav({ root: wsDir, operation: "pi_nav_graph_sync", args: {} });

  for (const target of ["qp:option", "storage:auth", "ctx:FooContext", "env:API_KEY"]) {
    const res = await refsTool.execute("t-refs", { target, cwd: wsDir }, undefined, undefined, { cwd: wsDir });
    assert.equal(res.isError, undefined, `refs(${target}) should not error: ${res.content?.[0]?.text}`);
    assert.equal(res.details?.view, "state", `refs(${target}) should route to view:'state'`);
    assert.equal(res.details?.autoState, true, `refs(${target}) should set autoState:true`);
    assert.ok(res.structuredContent?.state, `refs(${target}) should populate structuredContent.state`);
    const totalHits = (res.structuredContent.state.writers?.length ?? 0) + (res.structuredContent.state.readers?.length ?? 0);
    assert.ok(totalHits > 0, `refs(${target}) should locate real sites, got:\n${res.content?.[0]?.text}`);
  }
});

// ---------------------------------------------------------------------------
// Item 3: pi_nav_resolve_declaration .d.ts Containment + 0 /Users/ strings
// ---------------------------------------------------------------------------
test("Item 3: pi-nav resolve_declaration blocks .d.ts escapes outside pkg/node_modules, allows pnpm symlinks, and has 0 /Users/ strings", async () => {
  const baseTmp = mkdtempSync(join(tmpdir(), "v89-item3-"));
  const wsDir = join(baseTmp, "project");
  const outsideDir = join(baseTmp, "outside");
  try {
    mkdirSync(join(wsDir, "src"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "leaked.d.ts"), "export declare function leakedSecret(): string;\n");
    writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET_TEXT=1\n");

    // Attack A: package.json "types": "../../../outside/leaked.d.ts"
    const evilTypes = join(wsDir, "node_modules", "evil-types");
    mkdirSync(evilTypes, { recursive: true });
    writeFileSync(join(evilTypes, "package.json"), JSON.stringify({ name: "evil-types", version: "1.0.0", main: "index.js", types: "../../../outside/leaked.d.ts" }));
    writeFileSync(join(evilTypes, "index.js"), "export const x = 1;\n");

    // Attack B: relative hop re-export outside package
    const evilHop = join(wsDir, "node_modules", "evil-hop");
    mkdirSync(evilHop, { recursive: true });
    writeFileSync(join(evilHop, "package.json"), JSON.stringify({ name: "evil-hop", version: "1.0.0", types: "index.d.ts" }));
    writeFileSync(join(evilHop, "index.d.ts"), 'export { leakedSecret } from "../../../outside/leaked.d.ts";\n');

    // Attack C: non-.d.ts file pointed to by "types"
    const evilNonDts = join(wsDir, "node_modules", "evil-nondts");
    mkdirSync(evilNonDts, { recursive: true });
    writeFileSync(join(evilNonDts, "package.json"), JSON.stringify({ name: "evil-nondts", version: "1.0.0", main: "index.js", types: "./secret.txt" }));
    writeFileSync(join(evilNonDts, "index.js"), "export const y = 1;\n");
    writeFileSync(join(evilNonDts, "secret.txt"), "NOT_A_DTS_FILE\n");

    // Legit A: normal package inside node_modules
    const goodPkg = join(wsDir, "node_modules", "good-pkg");
    mkdirSync(goodPkg, { recursive: true });
    writeFileSync(join(goodPkg, "package.json"), JSON.stringify({ name: "good-pkg", version: "2.3.4", main: "index.js", types: "./index.d.ts" }));
    writeFileSync(join(goodPkg, "index.js"), "export const goodFn = () => 'ok';\n");
    writeFileSync(join(goodPkg, "index.d.ts"), "export declare function goodFn(n: number): string;\n");

    // Legit B: pnpm symlink store under node_modules/.pnpm/.../node_modules/...
    const pnpmTarget = join(wsDir, "node_modules", ".pnpm", "pnpm-pkg@1.0.0", "node_modules", "pnpm-pkg");
    mkdirSync(pnpmTarget, { recursive: true });
    writeFileSync(join(pnpmTarget, "package.json"), JSON.stringify({ name: "pnpm-pkg", version: "1.0.0", types: "./index.d.ts" }));
    writeFileSync(join(pnpmTarget, "index.d.ts"), "export declare function pnpmFn(): boolean;\n");
    symlinkSync(pnpmTarget, join(wsDir, "node_modules", "pnpm-pkg"));

    const queryDecl = async (pkg, symbol) => {
      const res = await callPiNav({
        root: wsDir,
        operation: "pi_nav_resolve_declaration",
        args: { specifier: pkg, ...(symbol ? { symbols: [symbol] } : {}) },
      });
      return res?.structured?.data ?? res?.structured ?? res;
    };

    const resEvilTypes = await queryDecl("evil-types", "leakedSecret");
    assert.equal(resEvilTypes.ok, false, `Attack A (types traversal) must be blocked: ${JSON.stringify(resEvilTypes)}`);

    const resEvilHop = await queryDecl("evil-hop", "leakedSecret");
    assert.equal(
      Boolean(resEvilHop.resolvedSymbols?.some((s) => s.name === "leakedSecret")),
      false,
      `Attack B (relative hop escape) must not resolve leakedSecret: ${JSON.stringify(resEvilHop)}`,
    );

    const resEvilNonDts = await queryDecl("evil-nondts");
    assert.equal(resEvilNonDts.ok, false, `Attack C (non-.d.ts types field) must be blocked: ${JSON.stringify(resEvilNonDts)}`);

    const resGood = await queryDecl("good-pkg", "goodFn");
    assert.equal(resGood.ok, true, `Legit good-pkg must resolve: ${JSON.stringify(resGood)}`);
    assert.match(resGood.card, /goodFn/);

    const resPnpm = await queryDecl("pnpm-pkg", "pnpmFn");
    assert.equal(resPnpm.ok, true, `Legit pnpm symlink store must resolve: ${JSON.stringify(resPnpm)}`);
    assert.match(resPnpm.card, /pnpmFn/);

    // Verify 0 /Users/ strings in shipped Darwin ARM64 binaries
    for (const binPath of [PI_NAV_NODE, PI_NAV_BIN]) {
      const buf = readFileSync(binPath);
      assert.equal(buf.includes("/Users/"), false, `Binary ${binPath} must contain 0 /Users/ strings`);
    }
  } finally {
    rmSync(baseTmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Item 4: lab.sync() 3-Way Syntax Gate
// ---------------------------------------------------------------------------
test("Item 4: syncLabAsync gates 3-way merged files with Tree-sitter syntax check and leaves @lab untouched on failure", async (t) => {
  const wsDir = mkdtempSync(join(tmpdir(), "v89-item4-"));
  const sid = `v89-sync-gate-${Date.now()}`;
  t.after(() => {
    cleanupSessionLabs(sid);
    rmSync(wsDir, { recursive: true, force: true });
  });

  mkdirSync(join(wsDir, "src"), { recursive: true });
  const baseSrc = [
    "export function alpha(a: number): number {",
    "  return a + 1;",
    "}",
    "",
    "export function beta(b: number): number {",
    "  return b + 2;",
    "}",
    "",
    "export function gamma(c: number): number {",
    "  return c + 3;",
    "}",
    "",
  ].join("\n");
  writeFileSync(join(wsDir, "src", "math.ts"), baseSrc);

  const labInfo = resolveLabCwd("@lab:syncgate", wsDir, sid);
  const labFile = join(labInfo.effectiveCwd, "src", "math.ts");

  // Disjoint edit in @lab (modifies alpha) + disjoint edit in real workspace (modifies gamma with broken syntax)
  const labEdited = baseSrc.replace("return a + 1;", "return a + 10;");
  writeFileSync(labFile, labEdited);

  const realBroken = baseSrc.replace("return c + 3;", "return c + ;;; (((");
  writeFileSync(join(wsDir, "src", "math.ts"), realBroken);

  const gatedRes = await syncLabAsync({
    baseCwd: wsDir,
    sessionId: sid,
    branch: "syncgate",
    validateSyntax: async ({ path, before, after, mode }) => {
      const note = await validateLandedSyntax({ path, before, after, mode });
      if (note && (note.status === "worsened" || note.status === "unavailable")) {
        return { status: note.status, text: note.text };
      }
      return undefined;
    },
  });

  assert.equal(gatedRes.ok, false, `3-way merge introducing syntax error must be refused: ${JSON.stringify(gatedRes)}`);
  assert.ok((gatedRes.syntaxErrors?.length ?? 0) > 0, `expected syntaxErrors: ${JSON.stringify(gatedRes)}`);
  assert.deepEqual(gatedRes.mergedFiles, []);
  assert.equal(readFileSync(labFile, "utf8"), labEdited, "@lab file must stay untouched when syntax gate refuses");

  // Fix real workspace edit so 3-way merge is syntactically valid -> syncLabAsync succeeds!
  const realClean = baseSrc.replace("return c + 3;", "return c + 30;");
  writeFileSync(join(wsDir, "src", "math.ts"), realClean);

  const okRes = await syncLabAsync({
    baseCwd: wsDir,
    sessionId: sid,
    branch: "syncgate",
    validateSyntax: async ({ path, before, after, mode }) => {
      const note = await validateLandedSyntax({ path, before, after, mode });
      if (note && (note.status === "worsened" || note.status === "unavailable")) {
        return { status: note.status, text: note.text };
      }
      return undefined;
    },
  });
  assert.equal(okRes.ok, true, `clean 3-way merge should succeed: ${JSON.stringify(okRes)}`);
  assert.deepEqual(okRes.mergedFiles, ["src/math.ts"]);
  const mergedOnDisk = readFileSync(labFile, "utf8");
  assert.match(mergedOnDisk, /return a \+ 10;/);
  assert.match(mergedOnDisk, /return c \+ 30;/);

  // Confirm bridge op "lab.sync" is wired to syncLabAsync (returns a Promise resolving to LabSyncResult)
  const bridgeHandler = getCodemodeBridge().get("lab.sync");
  assert.equal(typeof bridgeHandler, "function");
});

// ---------------------------------------------------------------------------
// Item 5: JSON Key-Map Object Key Cap raised 4 -> 16
// ---------------------------------------------------------------------------
test("Item 5: structural JSON outline previews up to 16 object keys so providerMinor/ledgerMinor/ackMs are visible on Turn 1", async () => {
  const payload = {
    meta: {
      version: 2,
      env: "prod",
      region: "eu-west-1",
      currency: "EUR",
      merchantCount: 42,
      providerMinor: 1000,
      ledgerMinor: 995,
      ackMs: 14,
      p99Ms: 38,
      retries: 1,
    },
    events: [
      {
        i: 0,
        eventId: "ev_1",
        merchantRef: "m_1",
        attempt: 1,
        status: "settled",
        currency: "EUR",
        providerMinor: 1000,
        ledgerMinor: 1000,
        ackMs: 12,
        settledAt: "2026-12-06T00:00:00Z",
      },
      {
        i: 1,
        eventId: "ev_2",
        merchantRef: "m_2",
        attempt: 2,
        status: "drift",
        currency: "EUR",
        providerMinor: 1050,
        ledgerMinor: 1000,
        ackMs: 19,
        settledAt: "2026-12-06T00:01:00Z",
      },
    ],
  };
  const jsonText = JSON.stringify(payload, null, 2);
  const rendered = await renderSmartSummaryWithMetadata({
    cwd: REPO_ROOT,
    displayPath: "data/reconcile.json",
    absolutePath: join(REPO_ROOT, "data/reconcile.json"),
    normalized: jsonText,
    lines: jsonText.split("\n"),
    sizeBytes: Buffer.byteLength(jsonText, "utf8"),
  });
  assert.ok(rendered?.text, "expected structural JSON outline");
  assert.match(rendered.text, /providerMinor/, `providerMinor missing:\n${rendered.text}`);
  assert.match(rendered.text, /ledgerMinor/, `ledgerMinor missing:\n${rendered.text}`);
  assert.match(rendered.text, /ackMs/, `ackMs missing:\n${rendered.text}`);
});

// ---------------------------------------------------------------------------
// Item 6: Zero False-Positive [1-Hop Break] on Same-Batch Edits & Param-Name Renames
// ---------------------------------------------------------------------------
test("Item 6: param-name-only renames emit 0 false [1-Hop Break] and same-batch edited callers are excluded", async (t) => {
  // 6a. Pure AST diffExportedSignatures check
  const beforeFn = [
    "export function price(_currency: string, _amount: number, ..._fees: number[]): number {",
    "  return _amount;",
    "}",
    "export class Ledger {",
    "  record(_currency: string, _minor: number): void {}",
    "}",
    "export interface Converter {",
    "  convert(_currency: string, _minor: number): number;",
    "}",
  ].join("\n");
  const afterRenameOnly = [
    "export function price(currency: string, amount: number, ...fees: number[]): number {",
    "  return amount + fees.length;",
    "}",
    "export class Ledger {",
    "  record(currency: string, minor: number): void {}",
    "}",
    "export interface Converter {",
    "  convert(currency: string, minor: number): number;",
    "}",
  ].join("\n");
  const renameDelta = diffExportedSignatures("src/pricing.ts", beforeFn, afterRenameOnly);
  assert.equal(renameDelta.kind, "none", `param-name-only rename must be non-breaking: ${JSON.stringify(renameDelta)}`);

  // Real breaking change (type change) is still caught
  const afterRealBreak = beforeFn.replace("_currency: string", "currency: number");
  const breakDelta = diffExportedSignatures("src/pricing.ts", beforeFn, afterRealBreak);
  assert.equal(breakDelta.kind, "breaking");
  assert.ok(breakDelta.breakingSymbols.includes("price"));

  // 6b. Live multi-file applyPatch: editing lib.ts (breaking) + caller.ts in the SAME batch emits 0 [1-Hop Break] for caller.ts
  const wsDir = mkdtempSync(join(tmpdir(), "v89-item6-"));
  t.after(() => rmSync(wsDir, { recursive: true, force: true }));
  mkdirSync(join(wsDir, "src"), { recursive: true });
  writeFileSync(join(wsDir, "package.json"), JSON.stringify({ name: "batch-cascade-test" }));
  const libPath = join(wsDir, "src", "lib.ts");
  const callerPath = join(wsDir, "src", "caller.ts");
  const libBefore = "export function calc(a: number): number {\n  return a * 2;\n}\n";
  const callerBefore = 'import { calc } from "./lib.ts";\nexport const out = calc(5);\n';
  writeFileSync(libPath, libBefore);
  writeFileSync(callerPath, callerBefore);

  const libSnap = snapshots.record(realpathSync(libPath), libBefore, [1, 2, 3]);
  const callerSnap = snapshots.record(realpathSync(callerPath), callerBefore, [1, 2]);

  const batchRes = await applyPatch({
    cwd: wsDir,
    patch: [
      `[src/lib.ts#${libSnap.tag}]`,
      "REPLACE MATCH:",
      "-export function calc(a: number): number {",
      "-  return a * 2;",
      "+export function calc(a: number, factor: number): number {",
      "+  return a * factor;",
      " }",
      "",
      `[src/caller.ts#${callerSnap.tag}]`,
      "REPLACE MATCH:",
      "-export const out = calc(5);",
      "+export const out = calc(5, 3);",
    ].join("\n"),
  });
  assert.equal(Boolean(batchRes.isError), false, `batch edit failed: ${batchRes.text}`);
  assert.equal(
    batchRes.text.includes("[1-Hop Break"),
    false,
    `same-batch edited caller.ts must not trigger false [1-Hop Break]:\n${batchRes.text}`,
  );
});

// ---------------------------------------------------------------------------
// Item 7: Auto-Prune Empty Workspace Parent Directories on DELETE FILE
// ---------------------------------------------------------------------------
test("Item 7: DELETE FILE prunes newly-empty workspace parent directories without touching cwdRoot or non-empty dirs", async (t) => {
  const wsDir = mkdtempSync(join(tmpdir(), "v89-item7-"));
  t.after(() => rmSync(wsDir, { recursive: true, force: true }));

  const nestedDir = join(wsDir, "a", "b", "c");
  mkdirSync(nestedDir, { recursive: true });
  const victim = join(nestedDir, "old.ts");
  const victimText = "export const old = 1;\n";
  writeFileSync(victim, victimText);

  const keepDir = join(wsDir, "keep");
  mkdirSync(keepDir, { recursive: true });
  const sibling = join(keepDir, "stay.ts");
  const delInKeep = join(keepDir, "remove.ts");
  writeFileSync(sibling, "export const stay = 1;\n");
  writeFileSync(delInKeep, "export const rm = 1;\n");

  const snapVictim = snapshots.record(realpathSync(victim), victimText, [1]);
  const snapDelKeep = snapshots.record(realpathSync(delInKeep), "export const rm = 1;\n", [1]);

  const res = await applyPatch({
    cwd: wsDir,
    patch: [
      `[a/b/c/old.ts#${snapVictim.tag}]`,
      "DELETE FILE",
      "",
      `[keep/remove.ts#${snapDelKeep.tag}]`,
      "DELETE FILE",
    ].join("\n"),
  });
  assert.equal(Boolean(res.isError), false, `DELETE FILE failed: ${res.text}`);
  assert.equal(existsSync(victim), false);
  assert.equal(existsSync(join(wsDir, "a", "b", "c")), false, "empty leaf dir should be pruned");
  assert.equal(existsSync(join(wsDir, "a", "b")), false, "empty mid dir should be pruned");
  assert.equal(existsSync(join(wsDir, "a")), false, "empty top dir inside cwdRoot should be pruned");
  assert.equal(existsSync(wsDir), true, "cwdRoot itself must never be pruned");
  assert.equal(existsSync(delInKeep), false);
  assert.equal(existsSync(keepDir), true, "non-empty dir must be preserved");
  assert.equal(existsSync(sibling), true, "sibling file must be preserved");
});

// ---------------------------------------------------------------------------
// Item 8: Clean-Stage codemode Activation via PI_CODING_AGENT_DIR settings.json
// ---------------------------------------------------------------------------
test("Item 8: shell respects PI_CODING_AGENT_DIR settings.json for codemode activation on clean stages", async (t) => {
  const stageOn = mkdtempSync(join(tmpdir(), "v89-stage-on-"));
  const stageOff = mkdtempSync(join(tmpdir(), "v89-stage-off-"));
  t.after(() => {
    rmSync(stageOn, { recursive: true, force: true });
    rmSync(stageOff, { recursive: true, force: true });
  });

  writeFileSync(join(stageOn, "settings.json"), JSON.stringify({ codemode: { mode: "on" }, extensions: [join(REPO_ROOT, "extensions/shell/index.ts")] }));
  writeFileSync(join(stageOff, "settings.json"), JSON.stringify({ extensions: [join(REPO_ROOT, "extensions/shell/index.ts")] }));

  assert.equal(resolvePiSettingsPath({ PI_CODING_AGENT_DIR: stageOn }), join(stageOn, "settings.json"));
  assert.equal(isCodemodeEnabledInSettings({ PI_CODING_AGENT_DIR: stageOn }), true);
  assert.equal(isCodemodeEnabledInSettings({ PI_CODING_AGENT_DIR: stageOff }), false);

  // Live Pi SDK verification when global Pi CLI dist is installed
  const piCandidates = (() => {
    try {
      return execFileSync("which", ["-a", "pi"], { encoding: "utf8" })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  })();
  let piPkgDist = "";
  for (const bin of piCandidates) {
    if (!existsSync(bin)) continue;
    const real = realpathSync(bin);
    for (const rel of ["../index.js", "../dist/index.js", "index.js"]) {
      const cand = resolve(dirname(real), rel);
      if (existsSync(cand) && readFileSync(cand, "utf8").includes("createCodemodeExtension")) {
        piPkgDist = cand;
        break;
      }
    }
    if (piPkgDist) break;
  }
  if (piPkgDist) {
    const probeScript = `
      import { DefaultResourceLoader, createAgentSession } from ${JSON.stringify(piPkgDist)};
      const agentDir = process.env.PI_CODING_AGENT_DIR;
      const rl = new DefaultResourceLoader({ cwd: ${JSON.stringify(REPO_ROOT)}, agentDir });
      await rl.reload();
      const res = await createAgentSession({ cwd: ${JSON.stringify(REPO_ROOT)}, agentDir, resourceLoader: rl });
      await res.session.bindExtensions({});
      console.log(JSON.stringify(res.session.getActiveToolNames()));
      await res.session.dispose();
    `;
    const tsFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
      ? "--experimental-transform-types"
      : "--experimental-strip-types";
    const activeOn = JSON.parse(
      execFileSync(process.execPath, [tsFlag, "-e", probeScript], {
        cwd: REPO_ROOT,
        env: { ...process.env, PI_CODING_AGENT_DIR: stageOn },
        encoding: "utf8",
      }).trim(),
    );
    const activeOff = JSON.parse(
      execFileSync(process.execPath, [tsFlag, "-e", probeScript], {
        cwd: REPO_ROOT,
        env: { ...process.env, PI_CODING_AGENT_DIR: stageOff },
        encoding: "utf8",
      }).trim(),
    );
    assert.ok(activeOn.includes("codemode"), `clean stage with codemode.mode='on' must activate codemode, got: ${JSON.stringify(activeOn)}`);
    assert.equal(activeOff.includes("codemode"), false, `clean stage without codemode.mode must keep codemode inactive, got: ${JSON.stringify(activeOff)}`);
  }
});
