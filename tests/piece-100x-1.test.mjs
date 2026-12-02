import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CODEMODE_PRELUDE,
  injectCodemodePrelude,
  prepareNodeSource,
  registerShellBridgeOps,
  stripQuickJsTypeScript,
} from "../extensions/shell/codemode-adapter.ts";
import {
  runBridgedInterpreterProcess,
  startCodemodeSocketBridge,
  writeNodeBridgeClient,
  writePythonBridgeDir,
} from "../extensions/shell/codemode-node-bridge.ts";
import { runProbeTest } from "../extensions/shell/codemode-probe.ts";
import { parsePatch } from "../extensions/codeweave-pi/src/core/patch-parser.ts";
import { renderRead } from "../extensions/codeweave-pi/src/core/read-renderer.ts";
import { graphSyncWithPiNav, isSafeGraphSyncRoot } from "../extensions/codeweave-pi/src/core/pi-nav-native.ts";
import { findSameFileSymbolCallers } from "../extensions/codeweave-pi/src/core/graph-primitives.ts";
import { projectNavigationGraphDbPath } from "../extensions/codeweave-pi/src/core/navigation-config.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { registerEditTool } from "../extensions/codeweave-pi/src/tools/edit.ts";
import { registerRefsTool } from "../extensions/codeweave-pi/src/tools/refs.ts";
import { registerGrepTool } from "../extensions/codeweave-pi/src/tools/grep.ts";
import { registerFindTool } from "../extensions/codeweave-pi/src/tools/find.ts";
import { registerDocsSearchTool } from "../extensions/codeweave-pi/src/tools/docs-search.ts";
import { registerReadTool } from "../extensions/codeweave-pi/src/tools/read.ts";
import { registerLsTool } from "../extensions/codeweave-pi/src/tools/ls.ts";

function makeToolHost(registerFn) {
  let tool;
  registerFn({ registerTool(def) { tool = def; } });
  assert.ok(tool, "expected tool to register");
  return tool;
}

test("100x-1.1 (Blockers 2A/2B/2C): real executeGrep({ output: 'ranked' }) works end-to-end across QuickJS, Node 24, and Python 3", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-ranked-"));
  let bridge;
  try {
    mkdirSync(join(dir, "src/orders"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ranked-probe", type: "module" }));
    writeFileSync(join(dir, "src/orders/math.ts"), [
      "export function clampBps(bps: number): number {",
      "  return Math.max(0, Math.min(10000, bps));",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/orders/pricing.ts"), [
      'import { clampBps } from "./math.ts";',
      "export function applyDiscount(cents: number, bps: number): number {",
      "  const clamped = clampBps(bps);",
      "  return Math.round((cents * (10000 - clamped)) / 10000);",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/orders/checkout.ts"), [
      'import { applyDiscount } from "./pricing.ts";',
      "export function computeTotal(cents: number, bps: number): number {",
      "  return applyDiscount(cents, bps);",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/orders/invoice.ts"), [
      'import { applyDiscount } from "./pricing.ts";',
      "export function renderInvoiceAmount(cents: number): number {",
      "  return applyDiscount(cents, 500);",
      "}",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const toolMap = {
      grep: makeToolHost(registerGrepTool),
      read: makeToolHost(registerReadTool),
      refs: makeToolHost(registerRefsTool),
      find: makeToolHost(registerFindTool),
      ls: makeToolHost(registerLsTool),
    };
    const runRealTool = async (name, args) => {
      const t = toolMap[name];
      assert.ok(t, `missing real tool ${name}`);
      const res = await t.execute(`t-${name}`, { cwd: dir, ...(args ?? {}) }, undefined, undefined, { cwd: dir });
      return res.structuredContent ?? { ok: true, text: res.content?.[0]?.text ?? "" };
    };

    // 1. Direct real executeGrep({ output: "ranked" }) (Blocker 2A)
    const directRanked = await runRealTool("grep", { pattern: "applyDiscount", output: "ranked" });
    assert.equal(directRanked.mode, "ranked");
    assert.ok(Array.isArray(directRanked.targets) && directRanked.targets.length >= 1, `expected real ranked targets, got: ${JSON.stringify(directRanked)}`);
    assert.ok(directRanked.targets.some(t => t.path.endsWith("src/orders/pricing.ts")), `expected pricing.ts in targets: ${JSON.stringify(directRanked.targets)}`);
    assert.ok(directRanked.connections?.definitions?.length >= 1, `expected real connections.definitions, got: ${JSON.stringify(directRanked.connections)}`);
    assert.ok(directRanked.connections?.callers?.length >= 1, `expected real connections.callers, got: ${JSON.stringify(directRanked.connections)}`);

    const directNatural = await runRealTool("grep", { pattern: "how does discount clamping work", output: "ranked" });
    assert.equal(directNatural.mode, "ranked");
    assert.ok(Array.isArray(directNatural.targets) && directNatural.targets.length >= 1, `expected natural-language ranked targets, got: ${JSON.stringify(directNatural)}`);

    // 2. QuickJS prelude path wired to REAL tools (Blockers 2A + 2B)
    const realToolsProxy = {
      grep: (a) => runRealTool("grep", a),
      read: (a) => runRealTool("read", a),
      refs: (a) => runRealTool("refs", a),
      find: (a) => runRealTool("find", a),
      ls: (a) => runRealTool("ls", a),
      __jeito_rt: async () => ({ ok: true }),
    };
    const savedGrep = globalThis.grep;
    const savedRead = globalThis.read;
    delete globalThis.grep;
    delete globalThis.read;
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    try {
      const script = injectCodemodePrelude([
        'const ranked = await grep("applyDiscount", { output: "ranked" });',
        'const filtered = await grep("applyDiscount", { output: "ranked" }).filter(t => t.path.endsWith("pricing.ts"));',
        'const top1 = await grep("applyDiscount", { output: "ranked" }).take(1);',
        'const readBack = await grep("applyDiscount", { output: "ranked" }).filter(t => t.path.endsWith("pricing.ts")).take(1).read();',
        'return {',
        '  rankedLen: ranked.length,',
        '  rankedMode: ranked.mode,',
        '  rankedTargets: ranked.targets,',
        '  rankedConnections: ranked.connections,',
        '  rankedJson: JSON.parse(JSON.stringify(ranked)),',
        '  filteredLen: filtered.length,',
        '  filteredMode: filtered.mode,',
        '  filteredConnections: filtered.connections,',
        '  filteredTargets: filtered.targets,',
        '  filteredJson: JSON.parse(JSON.stringify(filtered)),',
        '  top1Len: top1.length,',
        '  top1Mode: top1.mode,',
        '  top1Connections: top1.connections,',
        '  top1Json: JSON.parse(JSON.stringify(top1)),',
        '  readBackPaths: readBack.map(f => f.path),',
        '  readBackHasCode: readBack.some(f => String(f.text || "").includes("applyDiscount")),',
        '};',
      ].join("\n"));
      const fn = new AsyncFunction("tools", script);
      const out = await fn(realToolsProxy);
      assert.ok(out.rankedLen >= 1);
      assert.equal(out.rankedMode, "ranked");
      assert.ok(out.rankedConnections?.definitions?.length >= 1);
      assert.equal(Array.isArray(out.rankedJson), false);
      assert.equal(out.rankedJson.mode, "ranked");
      assert.ok(out.rankedJson.targets.length >= 1);
      assert.equal(out.filteredLen, 1);
      assert.equal(out.filteredMode, "ranked");
      assert.ok(out.filteredConnections?.definitions?.length >= 1, "Pipe.filter must forward .connections");
      assert.equal(out.filteredTargets.length, 1);
      assert.equal(out.filteredJson.mode, "ranked");
      assert.equal(out.filteredJson.targets.length, 1);
      assert.equal(out.top1Len, 1);
      assert.equal(out.top1Mode, "ranked");
      assert.ok(out.top1Connections?.definitions?.length >= 1, "Pipe.take must forward .connections");
      assert.equal(out.top1Json.mode, "ranked");
      assert.equal(out.top1Json.targets.length, 1);
      assert.equal(out.readBackHasCode, true, `Pipe.read() must resolve ranked target path: ${JSON.stringify(out.readBackPaths)}`);
    } finally {
      if (savedGrep === undefined) delete globalThis.grep; else globalThis.grep = savedGrep;
      if (savedRead === undefined) delete globalThis.read; else globalThis.read = savedRead;
    }

    // 3. Real Node 24 & Python 3 Unix-socket bridge wired to REAL tools (Blockers 2A + 2B + 2C)
    bridge = await startCodemodeSocketBridge({
      cwd: dir,
      storePath: join(dir, "store.json"),
      signal: new AbortController().signal,
      getBridge: () => new Map(),
      ctx: {
        cwd: dir,
        executeTool: async (toolName, args) => {
          const t = toolMap[toolName];
          if (!t) throw new Error(`Unknown tool: ${toolName}`);
          return await t.execute(`bridge-${toolName}`, { cwd: dir, ...(args ?? {}) }, undefined, undefined, { cwd: dir });
        },
      },
    });

    const nodeScript = join(dir, "cm-node-ranked.mjs");
    writeFileSync(nodeScript, prepareNodeSource([
      'const ranked = await grep("applyDiscount", { output: "ranked" });',
      'const piped = await grep("applyDiscount", { output: "ranked" }).filter(t => t.path.endsWith("pricing.ts")).take(1);',
      'const files = await grep("applyDiscount", { output: "ranked" }).filter(t => t.path.endsWith("pricing.ts")).take(1).read();',
      'console.log(JSON.stringify({',
      '  mode: ranked.mode,',
      '  targets: ranked.targets.length,',
      '  defs: ranked.connections?.definitions?.length ?? 0,',
      '  pipedMode: piped.mode,',
      '  pipedDefs: piped.connections?.definitions?.length ?? 0,',
      '  pipedJsonMode: JSON.parse(JSON.stringify(piped)).mode,',
      '  readOk: files.some(f => String(f.text || "").includes("clampBps")),',
      '}));',
    ].join("\n")));
    const nodeClient = writeNodeBridgeClient(dir);
    const nodeRes = await runBridgedInterpreterProcess({
      interpreter: "node",
      runtimeBin: process.execPath,
      scriptPath: nodeScript,
      clientPath: nodeClient,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: bridge.socketPath,
      token: bridge.token,
      storePath: join(dir, "store.json"),
    });
    assert.equal(nodeRes.exitCode, 0, `Node 24 ranked bridge failed: ${nodeRes.output}`);
    const nodeOut = JSON.parse(nodeRes.output.trim().split("\n").pop());
    assert.equal(nodeOut.mode, "ranked");
    assert.ok(nodeOut.targets >= 1);
    assert.ok(nodeOut.defs >= 1);
    assert.equal(nodeOut.pipedMode, "ranked");
    assert.ok(nodeOut.pipedDefs >= 1);
    assert.equal(nodeOut.pipedJsonMode, "ranked");
    assert.equal(nodeOut.readOk, true);

    const pyBridgeDir = writePythonBridgeDir(dir);
    const pyScript = join(dir, "cm-py-ranked.py");
    writeFileSync(pyScript, [
      'r = jeito.grep("applyDiscount", {"output": "ranked"})',
      'r_read = jeito.read("src/orders/pricing.ts", {"full": True})',
      'r_find = jeito.find("*.ts", {"scope": "src/orders"})',
      'r_refs = jeito.refs("src/orders/pricing.ts::applyDiscount", {"runtimeOnly": True})',
      '{',
      '  "mode": r.get("mode"),',
      '  "targets": len(r.get("targets") or []),',
      '  "defs": len((r.get("connections") or {}).get("definitions") or []),',
      '  "read_ok": "applyDiscount" in (r_read.get("text") or ""),',
      '  "find_count": len(r_find.get("entries") or []),',
      '  "refs_callers": len(((r_refs.get("callers") or {}).get("items")) or []),',
      '}',
    ].join("\n"));
    const pyRes = await runBridgedInterpreterProcess({
      interpreter: "python3",
      runtimeBin: "python3",
      scriptPath: pyScript,
      pythonBridgeDir: pyBridgeDir,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: bridge.socketPath,
      token: bridge.token,
      storePath: join(dir, "store.json"),
    });
    assert.equal(pyRes.exitCode, 0, `Python 3 ranked bridge failed: ${pyRes.output}`);
    const pyOut = JSON.parse(pyRes.output.trim().split("\n").pop());
    assert.equal(pyOut.mode, "ranked");
    assert.ok(pyOut.targets >= 1);
    assert.ok(pyOut.defs >= 1);
    assert.equal(pyOut.read_ok, true);
    assert.ok(pyOut.find_count >= 3);
    assert.ok(pyOut.refs_callers >= 2);
  } finally {
    await bridge?.close?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.2: refs resolves package.json #imports (8/8), workspace exports, tsconfig extends, and same-file Props precedence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-s3-"));
  try {
    mkdirSync(join(dir, "packages/hosted/src/context"), { recursive: true });
    mkdirSync(join(dir, "packages/hosted/src/utils"), { recursive: true });
    mkdirSync(join(dir, "packages/hosted/src/components"), { recursive: true });
    mkdirSync(join(dir, "packages/shared/src"), { recursive: true });

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }));
    writeFileSync(join(dir, "tsconfig.base.json"), JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@shared/*": ["packages/shared/src/*"] } },
    }));
    writeFileSync(join(dir, "packages/hosted/package.json"), JSON.stringify({
      name: "@mono/hosted",
      imports: {
        "#context/*": "./src/context/*",
        "#utils/*": "./src/utils/*",
        "#components/*": "./src/components/*",
      },
    }));
    writeFileSync(join(dir, "packages/hosted/tsconfig.json"), JSON.stringify({ extends: "../../tsconfig.base.json" }));
    writeFileSync(join(dir, "packages/shared/package.json"), JSON.stringify({
      name: "@mono/shared",
      exports: { ".": "./src/index.ts", "./util": "./src/util.ts" },
    }));
    writeFileSync(join(dir, "packages/shared/src/index.ts"), "export const SHARED_FLAG = 'on';\n");
    writeFileSync(join(dir, "packages/shared/src/util.ts"), "export const formatShared = (x: string) => x.trim();\n");

    writeFileSync(join(dir, "packages/hosted/src/context/cart.ts"), "export const useCart = () => ({ id: 'c1' });\n");
    writeFileSync(join(dir, "packages/hosted/src/context/auth.ts"), "export const useAuth = () => ({ user: 'u1' });\n");
    writeFileSync(join(dir, "packages/hosted/src/context/theme.ts"), "export const useTheme = () => 'light';\n");
    writeFileSync(join(dir, "packages/hosted/src/utils/storage.ts"), "export const readStorage = () => 'local';\n");
    writeFileSync(join(dir, "packages/hosted/src/utils/getApplicationLink.ts"), [
      "export interface Props { unrelatedExternalUrl: string; }",
      "export function getApplicationLink(p: Props) { return p.unrelatedExternalUrl; }",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "packages/hosted/src/components/Header.tsx"), "export default function Header() { return 'hdr'; }\n");
    writeFileSync(join(dir, "packages/hosted/src/components/HostedCart.tsx"), [
      'import { useCart } from "#context/cart";',
      'import { useAuth } from "#context/auth";',
      'import { useTheme } from "#context/theme";',
      'import { readStorage } from "#utils/storage";',
      'import { getApplicationLink } from "#utils/getApplicationLink";',
      'import Header from "#components/Header";',
      'import { formatShared } from "@mono/shared/util";',
      'import { SHARED_FLAG } from "@shared/index";',
      "",
      "interface Props {",
      "  hostedOpen: boolean;",
      "  cartOrderId: string;",
      "}",
      "",
      "export function HostedCart(props: Props) {",
      "  const c = useCart();",
      "  const a = useAuth();",
      "  const t = useTheme();",
      "  const s = readStorage();",
      "  const h = Header();",
      "  return formatShared(getApplicationLink({ unrelatedExternalUrl: `${c.id}:${a.user}:${t}:${s}:${h}:${SHARED_FLAG}:${props.hostedOpen}:${props.cartOrderId}` }));",
      "}",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);
    const res = await refsTool.execute("t-refs-s3", {
      target: "packages/hosted/src/components/HostedCart.tsx::HostedCart",
      cwd: dir,
    }, undefined, undefined, { cwd: dir });

    const sc = res.structuredContent;
    assert.equal(sc.ok, true);
    const impPaths = new Set((sc.imports?.items ?? []).map(i => i.path));
    for (const expected of [
      "packages/hosted/src/context/cart.ts",
      "packages/hosted/src/context/auth.ts",
      "packages/hosted/src/context/theme.ts",
      "packages/hosted/src/utils/storage.ts",
      "packages/hosted/src/utils/getApplicationLink.ts",
      "packages/hosted/src/components/Header.tsx",
      "packages/shared/src/util.ts",
      "packages/shared/src/index.ts",
    ]) {
      assert.ok(impPaths.has(expected), `expected ${expected} in resolved imports, got: ${JSON.stringify([...impPaths])}`);
    }
    // Same-file `interface Props` MUST win over external `getApplicationLink.ts::Props`!
    const nbTypes = sc.neighborhood?.types ?? [];
    const propsTypes = nbTypes.filter(t => t.symbol === "Props");
    assert.ok(propsTypes.length >= 1, `expected HostedCart.tsx::Props in neighborhood types, got: ${JSON.stringify(nbTypes)}`);
    assert.equal(propsTypes[0].path, "packages/hosted/src/components/HostedCart.tsx");
    assert.equal(
      nbTypes.some(t => t.symbol === "Props" && t.path.includes("getApplicationLink")),
      false,
      "getApplicationLink.ts::Props must NOT shadow HostedCart.tsx::Props",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.3: refs and grep Connections resolve Rust State::SubmoduleShort enum variant callers across files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-s6-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "delta-probe"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, "src/delta.rs"), [
      "pub enum State {",
      "    SubmoduleShort(String),",
      "    HunkHeader,",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/handler.rs"), [
      "use crate::delta::State;",
      "pub fn handle(state: &State) -> bool {",
      "    match state {",
      "        State::SubmoduleShort(_) => true,",
      "        State::HunkHeader => false,",
      "    }",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/painter.rs"), [
      "use crate::delta::State;",
      "pub fn paint(state: &State) -> &'static str {",
      "    if matches!(state, State::SubmoduleShort(_)) { \"short\" } else { \"other\" }",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/main.rs"), [
      "mod delta;",
      "mod handler;",
      "mod painter;",
      "use crate::delta::State;",
      "fn main() {",
      '    let s = State::SubmoduleShort("git".into());',
      "    let _ = handler::handle(&s);",
      "    let _ = painter::paint(&s);",
      "}",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);
    const bareRes = await refsTool.execute("t-rs-bare", { target: "src/delta.rs::SubmoduleShort", cwd: dir }, undefined, undefined, { cwd: dir });
    const qualRes = await refsTool.execute("t-rs-qual", { target: "src/delta.rs::State::SubmoduleShort", cwd: dir }, undefined, undefined, { cwd: dir });

    const barePaths = new Set((bareRes.structuredContent.callers?.items ?? []).map(c => c.path));
    const qualPaths = new Set((qualRes.structuredContent.callers?.items ?? []).map(c => c.path));
    assert.ok(barePaths.has("src/handler.rs"), `bare variant should find handler.rs: ${JSON.stringify([...barePaths])}`);
    assert.ok(barePaths.has("src/main.rs"), `bare variant should find main.rs: ${JSON.stringify([...barePaths])}`);
    assert.ok(qualPaths.has("src/handler.rs"), `qualified variant should find handler.rs: ${JSON.stringify([...qualPaths])}`);
    assert.ok(qualPaths.has("src/main.rs"), `qualified variant should find main.rs: ${JSON.stringify([...qualPaths])}`);

    const grepTool = makeToolHost(registerGrepTool);
    const grepRes = await grepTool.execute("t-rs-grep", { pattern: "SubmoduleShort", cwd: dir }, undefined, undefined, { cwd: dir });
    const grepText = grepRes.content[0].text;
    assert.match(grepText, /Connections:/, `grep("SubmoduleShort") should include Connections block:\n${grepText}`);
    assert.match(grepText, /@def src\/delta\.rs:2\b.*SubmoduleShort/, `Connections should include Rust enum_variant @def:\n${grepText}`);
    assert.match(grepText, /callers:.*src\/handler\.rs:4.*src\/main\.rs:6.*src\/painter\.rs:3/, `Connections should include all 3 cross-file callers:\n${grepText}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.4: Precision hub cues appear on >20-file repos with >=3 callers, 0 cues on <=20-file repos, and probe.test receipt includes promote reminder", async () => {
  const smallDir = mkdtempSync(join(tmpdir(), "piece-100x1-small-"));
  const bigDir = mkdtempSync(join(tmpdir(), "piece-100x1-big-"));
  try {
    // Small repo (<=20 files): 0 hub cues even with 4 callers
    mkdirSync(join(smallDir, "src"), { recursive: true });
    writeFileSync(join(smallDir, "package.json"), JSON.stringify({ name: "small" }));
    writeFileSync(join(smallDir, "src/hub.ts"), "export function computeHub(n: number) { return n * 2; }\n");
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(smallDir, `src/c${i}.ts`), `import { computeHub } from "./hub";\nexport const v${i} = () => computeHub(${i});\n`);
    }
    await graphSyncWithPiNav({ root: smallDir, force: true });
    const findTool = makeToolHost(registerFindTool);
    const smallFind = await findTool.execute("t-find-small", { pattern: "hub.ts", cwd: smallDir }, undefined, undefined, { cwd: smallDir });
    assert.equal(smallFind.content[0].text.includes("-> refs("), false, "small repo (<=20 files) must emit 0 hub cues");

    // Multi-file repo (>20 files): hub with 4 callers emits compact cue; leaf emits 0 cues
    mkdirSync(join(bigDir, "src"), { recursive: true });
    writeFileSync(join(bigDir, "package.json"), JSON.stringify({ name: "big" }));
    writeFileSync(join(bigDir, "src/hub.ts"), "export function computeHub(n: number) { return n * 2; }\n");
    writeFileSync(join(bigDir, "src/leaf.ts"), "export function leafHelper() { return 1; }\n");
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(bigDir, `src/caller${i}.ts`), `import { computeHub } from "./hub";\nexport const call${i} = () => computeHub(${i});\n`);
    }
    for (let i = 1; i <= 18; i++) {
      writeFileSync(join(bigDir, `src/mod${i}.ts`), `export const m${i} = ${i};\n`);
    }
    await graphSyncWithPiNav({ root: bigDir, force: true });
    const bigFindHub = await findTool.execute("t-find-big-hub", { pattern: "hub.ts", cwd: bigDir }, undefined, undefined, { cwd: bigDir });
    assert.match(bigFindHub.content[0].text, /\[Graph: \d+ callers.*-> refs\("src\/hub\.ts"\)\]/);

    const bigFindLeaf = await findTool.execute("t-find-big-leaf", { pattern: "leaf.ts", cwd: bigDir }, undefined, undefined, { cwd: bigDir });
    assert.equal(bigFindLeaf.content[0].text.includes("-> refs("), false, "leaf file must emit 0 hub cues");

    // Passing probe.test receipt includes `-> probe.promote("<id>", "<dest>")`
    const probeRes = await runProbeTest({
      id: "hub-spec",
      code: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("passes", () => assert.equal(2 + 2, 4));\n',
      cwd: smallDir,
      runner: "node",
    });
    assert.equal(probeRes.ok, true);
    assert.match(String(probeRes.text ?? ""), /-> probe\.promote\("hub-spec", "<dest>"\)/);
  } finally {
    rmSync(smallDir, { recursive: true, force: true });
    rmSync(bigDir, { recursive: true, force: true });
  }
});

test("100x-1.5: REPLACE MATCH handles blank lines inside -OLD, +NEW, separator, and ' ' context blocks cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-patch-"));
  try {
    const filePath = join(dir, "sample.ts");
    writeFileSync(filePath, [
      "export function alpha() {",
      "  const a = 1;",
      "",
      "  return a;",
      "}",
      "",
      "export function beta() {",
      "  return 2;",
      "}",
      "",
    ].join("\n"));

    // 1. Blank line inside pure +NEW block (previously polluted oldRows and failed with match_not_found!)
    const pPlus = parsePatch([
      "[sample.ts#12345678]",
      "REPLACE MATCH:",
      "-export function beta() {",
      "-  return 2;",
      "-}",
      "+export function beta() {",
      "+  const b = 2;",
      "",
      "+  return b;",
      "+}",
    ].join("\n"));
    assert.equal(pPlus.failures.length, 0);
    const hunkPlus = pPlus.sections[0].hunks[0];
    assert.deepEqual(hunkPlus.oldLines, ["export function beta() {", "  return 2;", "}"]);
    assert.deepEqual(hunkPlus.body, ["export function beta() {", "  const b = 2;", "", "  return b;", "}"]);

    // 2. Blank line inside pure -OLD block (must NOT pollute newRows!)
    const pMinus = parsePatch([
      "[sample.ts#12345678]",
      "REPLACE MATCH:",
      "-export function alpha() {",
      "-  const a = 1;",
      "",
      "-  return a;",
      "-}",
      "+export function alpha() { return 10; }",
    ].join("\n"));
    assert.equal(pMinus.failures.length, 0);
    const hunkMinus = pMinus.sections[0].hunks[0];
    assert.deepEqual(hunkMinus.oldLines, ["export function alpha() {", "  const a = 1;", "", "  return a;", "}"]);
    assert.deepEqual(hunkMinus.body, ["export function alpha() { return 10; }"]);

    // 3. Separator blank line between -OLD and +NEW + live edit execution on disk
    const readRes = await renderRead({ cwd: dir, path: "sample.ts:full" });
    const editTool = makeToolHost(registerEditTool);
    const editRes = await editTool.execute("t-edit-blank", {
      cwd: dir,
      input: [
        `[sample.ts#${readRes.tag}]`,
        "REPLACE MATCH:",
        "-export function alpha() {",
        "-  const a = 1;",
        "",
        "-  return a;",
        "-}",
        "",
        "+export function alpha() {",
        "+  const a = 10;",
        "",
        "+  return a;",
        "+}",
      ].join("\n"),
    }, undefined, undefined, { cwd: dir });
    assert.equal(editRes.structuredContent.ok, true, `edit with blank lines failed: ${JSON.stringify(editRes.structuredContent)}`);
    const after = readFileSync(filePath, "utf8");
    assert.ok(after.includes("  const a = 10;\n\n  return a;"), `unexpected file after edit:\n${after}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.6: Node 24 interpreter transforms TS enum + parameter properties natively", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-node-"));
  try {
    writeFileSync(join(dir, "box.ts"), [
      "export enum Mode { Fast = 7, Safe = 11 }",
      "export class Box {",
      "  constructor(private readonly x: number, public readonly mode: Mode) {}",
      "  value() { return this.x * this.mode; }",
      "}",
      "",
    ].join("\n"));
    const scriptPath = join(dir, "cm-exec.mjs");
    const userCode = [
      'import { Box, Mode } from "./box.ts";',
      "const b = new Box(6, Mode.Fast);",
      'console.log(JSON.stringify({ val: b.value(), mode: b.mode }));',
    ].join("\n");
    writeFileSync(scriptPath, prepareNodeSource(userCode));
    const clientPath = writeNodeBridgeClient(dir);
    const res = await runBridgedInterpreterProcess({
      interpreter: "node",
      runtimeBin: process.execPath,
      scriptPath,
      clientPath,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.equal(res.exitCode, 0, `node transform failed: ${res.output}`);
    assert.match(res.output, /\{"val":42,"mode":7\}/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.7: Python 3 runner auto-returns last expression and preserves exact 1:1 traceback line numbers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-py-"));
  try {
    const pyBridgeDir = writePythonBridgeDir(dir);
    // Case A: last-expression auto-return
    const scriptOk = join(dir, "ok.py");
    writeFileSync(scriptOk, "x = [i*i for i in range(4)]\nx\n");
    const okRes = await runBridgedInterpreterProcess({
      interpreter: "python3",
      runtimeBin: "python3",
      scriptPath: scriptOk,
      pythonBridgeDir: pyBridgeDir,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.equal(okRes.exitCode, 0, `python auto-return failed: ${okRes.output}`);
    assert.equal(okRes.output.trim(), "[0, 1, 4, 9]");

    // Case B: print() / None does not double-print
    const scriptPrint = join(dir, "pr.py");
    writeFileSync(scriptPrint, 'print("hello")\n');
    const prRes = await runBridgedInterpreterProcess({
      interpreter: "python3",
      runtimeBin: "python3",
      scriptPath: scriptPrint,
      pythonBridgeDir: pyBridgeDir,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.equal(prRes.exitCode, 0);
    assert.equal(prRes.output.trim(), "hello");

    // Case C: error on exact line 4 preserves 1:1 line number in traceback
    const scriptErr = join(dir, "err.py");
    writeFileSync(scriptErr, "a = 1\nb = 2\nc = 3\n1 / 0\n");
    const errRes = await runBridgedInterpreterProcess({
      interpreter: "python3",
      runtimeBin: "python3",
      scriptPath: scriptErr,
      pythonBridgeDir: pyBridgeDir,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.notEqual(errRes.exitCode, 0);
    assert.match(errRes.output, /err\.py", line 4/, `expected exact line 4 traceback, got:\n${errRes.output}`);
    assert.equal(errRes.output.includes("_jeito_runner.py"), false, `runner frame should not leak:\n${errRes.output}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.8: docs_search surfaces corpus.nonDocFilesInScope and citedPathsMissing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-docs-"));
  try {
    mkdirSync(join(dir, "docs/adrs"), { recursive: true });
    mkdirSync(join(dir, "docs/config"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/retry.ts"), "export const MAX_RETRIES = 3;\n");
    writeFileSync(join(dir, "docs/config/overrides.yaml"), "retry_budget: 5\n");
    writeFileSync(join(dir, "docs/config/limits.toml"), "timeout_ms = 2500\n");
    writeFileSync(join(dir, "docs/adrs/ADR-042.md"), [
      "---",
      "title: ADR-042 Retry Policy",
      "status: active",
      "---",
      "# ADR-042 Retry Policy",
      "Production retries live in `src/retry.ts` and legacy overrides were removed from `src/legacy/deleted-retry.ts`.",
      "",
    ].join("\n"));

    const docsTool = makeToolHost(registerDocsSearchTool);
    const res = await docsTool.execute("t-docs-100x1", {
      query: "retry policy overrides",
      scope: "docs",
      cwd: dir,
    }, undefined, undefined, { cwd: dir });

    const sc = res.structuredContent;
    assert.equal(sc.ok, true);
    assert.ok(sc.corpus?.nonDocFilesInScope, `expected corpus.nonDocFilesInScope, got: ${JSON.stringify(sc.corpus)}`);
    assert.equal(sc.corpus.nonDocFilesInScope.total, 2);
    assert.equal(sc.corpus.nonDocFilesInScope.byExt[".yaml"], 1);
    assert.equal(sc.corpus.nonDocFilesInScope.byExt[".toml"], 1);
    assert.ok(sc.corpus.nonDocFilesInScope.examples.some(p => p.endsWith("overrides.yaml")));
    assert.ok(Array.isArray(sc.citedPathsMissing), `expected citedPathsMissing array, got: ${JSON.stringify(sc)}`);
    assert.ok(sc.citedPathsMissing.includes("src/legacy/deleted-retry.ts"), `expected missing path cited: ${JSON.stringify(sc.citedPathsMissing)}`);
    assert.equal(sc.citedPathsMissing.includes("src/retry.ts"), false, "existing src/retry.ts must not be flagged missing");
    assert.match(res.content[0].text, /nonDocFiles=2/);
    assert.match(res.content[0].text, /\[CITED_PATHS_MISSING\].*src\/legacy\/deleted-retry\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.9 (Blockers 1A-1/1A-2): Rust Option::None never collides with Mode::None, and qualified Alpha::None never falls back to Beta::None", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-rs-enum-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "enum-guard"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, "src/multi.rs"), [
      "pub enum Mode { None, Fast }",
      "pub enum Alpha { None, One }",
      "pub enum Beta { None, Two }",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/std_only.rs"), [
      "pub fn std_none() -> Option<i32> {",
      "    let a: Option<i32> = Option::None;",
      "    let b: Option<i32> = None;",
      "    if a.is_none() { b } else { Option::None }",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/explicit_use.rs"), [
      "use crate::multi::Mode;",
      "use crate::multi::Mode::None;",
      "pub fn explicit_mode() -> Mode {",
      "    None",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/beta_caller.rs"), [
      "use crate::multi::Beta;",
      "pub fn use_beta() -> Beta {",
      "    Beta::None",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/lib.rs"), "pub mod multi;\npub mod std_only;\npub mod explicit_use;\npub mod beta_caller;\n");

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);

    // 1A-1: Option::None and unqualified bare None must NEVER collide with Mode::None
    const modeRes = await refsTool.execute("t-mode-none", { target: "src/multi.rs::Mode::None", cwd: dir }, undefined, undefined, { cwd: dir });
    const modeCallers = new Set((modeRes.structuredContent.callers?.items ?? []).map(c => c.path));
    assert.equal(modeCallers.has("src/std_only.rs"), false, `Option::None / bare None polluted Mode::None: ${JSON.stringify([...modeCallers])}`);

    // 1A-2: Alpha::None has 0 callers and must NEVER fall back to unqualified None (which would match Beta::None!)
    const alphaRes = await refsTool.execute("t-alpha-none", { target: "src/multi.rs::Alpha::None", cwd: dir }, undefined, undefined, { cwd: dir });
    const alphaCallers = (alphaRes.structuredContent.callers?.items ?? []).map(c => c.path);
    assert.deepEqual(alphaCallers, [], `Alpha::None must have 0 callers and never collide with Beta::None, got: ${JSON.stringify(alphaCallers)}`);

    // Positive control: Beta::None still finds beta_caller.rs
    const betaRes = await refsTool.execute("t-beta-none", { target: "src/multi.rs::Beta::None", cwd: dir }, undefined, undefined, { cwd: dir });
    const betaCallers = new Set((betaRes.structuredContent.callers?.items ?? []).map(c => c.path));
    assert.ok(betaCallers.has("src/beta_caller.rs"), `Beta::None should find beta_caller.rs, got: ${JSON.stringify([...betaCallers])}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.10 (Blockers 1B-1/1B-2): aliased Props imports preserve local interface Props and never scan unimported sibling CompB.tsx", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-props-alias-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "props-alias", type: "module" }));
    writeFileSync(join(dir, "src/other.ts"), "export interface Props { otherOnly: boolean; }\n");
    writeFileSync(join(dir, "src/shared.ts"), "export interface SharedProps { sharedLabel: string; }\n");
    writeFileSync(join(dir, "src/CompC.tsx"), [
      'import type { Props as OtherProps } from "./other";',
      "",
      "interface Props {",
      "  localTitle: string;",
      "}",
      "",
      "export function CompC(props: Props, _aux?: OtherProps) {",
      "  return props.localTitle;",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/CompA.tsx"), [
      'import type { SharedProps as Props } from "./shared";',
      "",
      "export function CompA(props: Props) {",
      "  return props.sharedLabel;",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/CompB.tsx"), [
      "export interface Props {",
      "  siblingTrapField: number;",
      "}",
      "export function CompB(props: Props) {",
      "  return props.siblingTrapField;",
      "}",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);
    const readTool = makeToolHost(registerReadTool);

    // 1B-1: CompC imports `Props as OtherProps` — local `interface Props` must still win!
    const compCRefs = await refsTool.execute("t-compc-refs", { target: "src/CompC.tsx::CompC", cwd: dir }, undefined, undefined, { cwd: dir });
    const compCTypes = compCRefs.structuredContent.neighborhood?.types ?? [];
    assert.ok(
      compCTypes.some(t => t.symbol === "Props" && t.path === "src/CompC.tsx"),
      `CompC.tsx local interface Props must win over aliased import Props as OtherProps: ${JSON.stringify(compCTypes)}`,
    );
    assert.equal(
      compCTypes.some(t => t.symbol === "Props" && t.path.endsWith("other.ts")),
      false,
      `other.ts::Props must not shadow CompC.tsx::Props: ${JSON.stringify(compCTypes)}`,
    );

    // 1B-2: CompA imports `SharedProps as Props` — neither read() footer nor refs() may include unimported sibling CompB.tsx!
    const compARead = await readTool.execute("t-compa-read", { path: "src/CompA.tsx::CompA", cwd: dir }, undefined, undefined, { cwd: dir });
    const compAReadText = compARead.content[0].text;
    assert.equal(compAReadText.includes("CompB.tsx"), false, `read(CompA::CompA) must NEVER scan unimported sibling CompB.tsx:\n${compAReadText}`);
    assert.ok(compAReadText.includes("shared.ts"), `read(CompA::CompA) should resolve SharedProps from shared.ts:\n${compAReadText}`);

    const compARefs = await refsTool.execute("t-compa-refs", { target: "src/CompA.tsx::CompA", cwd: dir }, undefined, undefined, { cwd: dir });
    const compATypes = compARefs.structuredContent.neighborhood?.types ?? [];
    assert.equal(compATypes.some(t => t.path.includes("CompB.tsx")), false, `refs(CompA::CompA) must NEVER include CompB.tsx: ${JSON.stringify(compATypes)}`);
    assert.ok(compATypes.some(t => t.path.endsWith("shared.ts") && t.symbol === "SharedProps"), `refs(CompA::CompA) should resolve shared.ts::SharedProps: ${JSON.stringify(compATypes)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.11 (Blocker 1C): package.json #imports enforces ./ prefix, rejects .. traversal, and enforces pkg_canon containment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-subpath-"));
  try {
    mkdirSync(join(dir, "packages/app/src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "root-mono", private: true, workspaces: ["packages/*"] }));
    writeFileSync(join(dir, "secret.ts"), "export const SECRET = 'top-secret';\n");
    writeFileSync(join(dir, "packages/app/src/ok.ts"), "export const OK = 'safe';\n");
    symlinkSync(join(dir, "secret.ts"), join(dir, "packages/app/src/escaped-link.ts"));
    writeFileSync(join(dir, "packages/app/package.json"), JSON.stringify({
      name: "@mono/app",
      imports: {
        "#ok": "./src/ok.ts",
        "#escape": "../../secret.ts",
        "#bare": "src/ok.ts",
        "#wild/*": "./src/*",
        "#symlink": "./src/escaped-link.ts",
      },
    }));
    writeFileSync(join(dir, "packages/app/src/consumer.ts"), [
      'import { OK } from "#ok";',
      'import { SECRET as S1 } from "#escape";',
      'import { OK as BARE } from "#bare";',
      'import { SECRET as S2 } from "#wild/../../secret";',
      'import { SECRET as S3 } from "#symlink";',
      "export const out = [OK, S1, BARE, S2, S3];",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);
    const res = await refsTool.execute("t-subpath-sec", { target: "packages/app/src/consumer.ts", cwd: dir }, undefined, undefined, { cwd: dir });
    const impPaths = new Set((res.structuredContent.imports?.items ?? []).map(i => i.path));
    assert.ok(impPaths.has("packages/app/src/ok.ts"), `valid #ok must resolve: ${JSON.stringify([...impPaths])}`);
    assert.equal(impPaths.has("secret.ts"), false, `forbidden #escape / #wild/../../secret / #symlink must NEVER resolve outside pkg_canon: ${JSON.stringify([...impPaths])}`);
    // Verify #bare did NOT resolve either by checking a consumer with ONLY #bare
    writeFileSync(join(dir, "packages/app/src/bare_only.ts"), 'import { OK } from "#bare";\nexport const x = OK;\n');
    await graphSyncWithPiNav({ root: dir, force: true });
    const bareRes = await refsTool.execute("t-subpath-bare", { target: "packages/app/src/bare_only.ts", cwd: dir }, undefined, undefined, { cwd: dir });
    assert.deepEqual(bareRes.structuredContent.imports?.items ?? [], [], `non-./ target #bare must not resolve as local file`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.12 (Blockers 3A/3B/3C): REPLACE MATCH handles trailing space line, +NEW then blank then ' ' context, and +hdr then blank then -old", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-patch-3abc-"));
  try {
    const filePath = join(dir, "target.ts");
    writeFileSync(filePath, [
      "export function first() {",
      "  return 1;",
      "}",
      "export function second() {",
      "  return 2;",
      "}",
      "",
    ].join("\n"));

    // 3A: Trailing whitespace-only ' ' line before next REPLACE MATCH: or EOF is discarded
    const p3a = parsePatch([
      "[target.ts#12345678]",
      "REPLACE MATCH:",
      "-  return 1;",
      "+  return 10;",
      " ",
      "REPLACE MATCH:",
      "-  return 2;",
      "+  return 20;",
      "   ",
    ].join("\n"));
    assert.equal(p3a.failures.length, 0);
    assert.deepEqual(p3a.sections[0].hunks[0].oldLines, ["  return 1;"]);
    assert.deepEqual(p3a.sections[0].hunks[0].body, ["  return 10;"]);
    assert.deepEqual(p3a.sections[0].hunks[1].oldLines, ["  return 2;"]);
    assert.deepEqual(p3a.sections[0].hunks[1].body, ["  return 20;"]);

    // 3B: prevKind === '+' && nextKind === ' ' pushes blank ONLY to newRows
    const p3b = parsePatch([
      "[target.ts#12345678]",
      "REPLACE MATCH:",
      " export function first() {",
      "-  return 1;",
      "+  const x = 1;",
      "+  return x;",
      "",
      " }",
    ].join("\n"));
    assert.equal(p3b.failures.length, 0);
    assert.deepEqual(p3b.sections[0].hunks[0].oldLines, ["export function first() {", "  return 1;", "}"]);
    assert.deepEqual(p3b.sections[0].hunks[0].body, ["export function first() {", "  const x = 1;", "  return x;", "", "}"]);

    // 3C: prevKind === '+' && nextKind === '-' (+hdr\n\n-old) pushes blank ONLY to newRows (no phantom leading "" in oldRows!)
    const p3c = parsePatch([
      "[target.ts#12345678]",
      "REPLACE MATCH:",
      '+import { tag } from "./tag";',
      "",
      "-export function first() {",
      "+export function first() { // tagged",
    ].join("\n"));
    assert.equal(p3c.failures.length, 0);
    assert.deepEqual(p3c.sections[0].hunks[0].oldLines, ["export function first() {"]);
    assert.deepEqual(p3c.sections[0].hunks[0].body, ['import { tag } from "./tag";', "", "export function first() { // tagged"]);

    // Real L3 disk execution of all 3 patterns in one atomic edit call!
    const readRes = await renderRead({ cwd: dir, path: "target.ts:full" });
    const editTool = makeToolHost(registerEditTool);
    const editRes = await editTool.execute("t-edit-3abc", {
      cwd: dir,
      input: [
        `[target.ts#${readRes.tag}]`,
        "REPLACE MATCH:",
        '+import { tag } from "./tag";',
        "",
        "-export function first() {",
        "+export function first() {",
        " ",
        "REPLACE MATCH:",
        " export function second() {",
        "-  return 2;",
        "+  const y = 20;",
        "+  return y;",
        "",
        " }",
        " ",
      ].join("\n"),
    }, undefined, undefined, { cwd: dir });
    assert.equal(editRes.structuredContent.ok, true, `real L3 edit failed: ${JSON.stringify(editRes.structuredContent)}`);
    const updated = readFileSync(filePath, "utf8");
    assert.ok(updated.startsWith('import { tag } from "./tag";\n\nexport function first() {'));
    assert.ok(updated.includes("  const y = 20;\n  return y;\n\n}"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.13 (Blockers 4A/4B/4C): Python compile SyntaxError & __future__ flags, Node .cts export enum loader, and QuickJS TS enum/param-props", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-runtimes-"));
  try {
    // 4A: Python compile-time SyntaxError (yield / await / misplaced __future__) never leaks _jeito_runner.py, and __future__ flags inherit into last expr
    const pyBridgeDir = writePythonBridgeDir(dir);
    for (const [name, src] of [
      ["yield_err.py", "yield 1\n"],
      ["await_err.py", "await foo()\n"],
      ["future_err.py", "x = 1\nfrom __future__ import annotations\n"],
    ]) {
      const sp = join(dir, name);
      writeFileSync(sp, src);
      const r = await runBridgedInterpreterProcess({
        interpreter: "python3",
        runtimeBin: "python3",
        scriptPath: sp,
        pythonBridgeDir: pyBridgeDir,
        cwd: dir,
        signal: new AbortController().signal,
        socketPath: join(dir, "unused.sock"),
        token: "tok",
        storePath: join(dir, "store.json"),
      });
      assert.notEqual(r.exitCode, 0, `${name} should fail`);
      assert.match(r.output, /SyntaxError/, `${name} should report SyntaxError:\n${r.output}`);
      assert.equal(r.output.includes("_jeito_runner.py"), false, `${name} must NOT leak _jeito_runner.py:\n${r.output}`);
    }

    const futureOk = join(dir, "future_ok.py");
    writeFileSync(futureOk, [
      "from __future__ import annotations",
      "import __future__",
      "bool((lambda: None).__code__.co_flags & __future__.annotations.compiler_flag)",
      "",
    ].join("\n"));
    const futRes = await runBridgedInterpreterProcess({
      interpreter: "python3",
      runtimeBin: "python3",
      scriptPath: futureOk,
      pythonBridgeDir: pyBridgeDir,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.equal(futRes.exitCode, 0, `future_ok failed: ${futRes.output}`);
    assert.equal(futRes.output.trim(), "true", `expr_tree must inherit __future__ annotations flag, got: ${futRes.output}`);

    // 4B: Node 24 resilient loader handles .cts with `export enum` cleanly
    writeFileSync(join(dir, "status.cts"), [
      "export enum Status { Active = 9, Idle = 2 }",
      "export class Box {",
      "  constructor(private readonly n: number, public readonly st: Status) {}",
      "  score() { return this.n * this.st; }",
      "}",
      "",
    ].join("\n"));
    const ctsScript = join(dir, "use-cts.mjs");
    writeFileSync(ctsScript, prepareNodeSource([
      'import { Box, Status } from "./status.cts";',
      "const b = new Box(4, Status.Active);",
      'console.log(JSON.stringify({ score: b.score(), st: b.st }));',
    ].join("\n")));
    const nodeClient = writeNodeBridgeClient(dir);
    const ctsRes = await runBridgedInterpreterProcess({
      interpreter: "node",
      runtimeBin: process.execPath,
      scriptPath: ctsScript,
      clientPath: nodeClient,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.equal(ctsRes.exitCode, 0, `.cts export enum load failed: ${ctsRes.output}`);
    assert.match(ctsRes.output, /\{"score":36,"st":9\}/);

    // 4C: QuickJS TS transform fallback handles `enum` + constructor parameter properties
    const tsCode = [
      "enum Mode { Fast = 3, Safe = 5 }",
      "class QuickBox {",
      "  constructor(private readonly x: number, public readonly m: Mode) {}",
      "  calc(): number { return this.x * this.m; }",
      "}",
      "return new QuickBox(5, Mode.Fast).calc();",
    ].join("\n");
    const transformed = stripQuickJsTypeScript(tsCode);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const val = await new AsyncFunction(transformed)();
    assert.equal(val, 15);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.14 (Blockers 5A/5B): docs_search rejects non-workspace citations & symlink escapes, and grep hub cue locks onto real def owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-5ab-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "piece-100x1-outside-"));
  try {
    // 5A: docs_search citedPathsMissing precision + realpath containment
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(outsideDir, "outside.ts"), "export const OUTSIDE = 1;\n");
    writeFileSync(join(dir, "src/exists.ts"), "export const OK = true;\n");
    symlinkSync(join(outsideDir, "outside.ts"), join(dir, "src/escaped-link.ts"));
    writeFileSync(join(dir, "docs/guide.md"), [
      "# Deployment Guide",
      "Existing file: `src/exists.ts`",
      "Real missing file: `src/missing-real.ts`",
      "Symlink escape: `src/escaped-link.ts`",
      "Flags: `--config=config/app.yaml`, `-f/tmp/out.json`",
      "Traversal: `../outside/outside.ts`, `src/../../etc/hosts.conf`",
      "Scoped pkg: `@acme/sdk/client.ts`",
      "Node modules: `packages/web/node_modules/pkg/index.js`",
      "Domains: `github.com/org/repo/README.md`, `docs.example.io/api/spec.yaml`",
      "",
    ].join("\n"));

    const docsTool = makeToolHost(registerDocsSearchTool);
    const docsRes = await docsTool.execute("t-docs-5a", { query: "Deployment Guide", scope: "docs", cwd: dir }, undefined, undefined, { cwd: dir });
    const missing = docsRes.structuredContent.citedPathsMissing ?? [];
    assert.ok(missing.includes("src/missing-real.ts"), `real missing path must be flagged: ${JSON.stringify(missing)}`);
    assert.ok(missing.includes("src/escaped-link.ts"), `symlink escaping workspace must not pass containment: ${JSON.stringify(missing)}`);
    assert.equal(missing.includes("src/exists.ts"), false, `existing file must not be flagged: ${JSON.stringify(missing)}`);
    for (const bad of [
      "--config=config/app.yaml",
      "-f/tmp/out.json",
      "../outside/outside.ts",
      "src/../../etc/hosts.conf",
      "@acme/sdk/client.ts",
      "packages/web/node_modules/pkg/index.js",
      "github.com/org/repo/README.md",
      "docs.example.io/api/spec.yaml",
    ]) {
      assert.equal(missing.includes(bad), false, `false-positive citation '${bad}' must be rejected: ${JSON.stringify(missing)}`);
    }

    // 5B: grep hub cue locks onto real def owner `src/z_hub.ts` even when 5 earlier caller files have `export const v = () => computeHub(...)`!
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "hub-owner-test", type: "module" }));
    writeFileSync(join(dir, "src/z_hub.ts"), "export function computeHub(n: number) { return n * 2; }\n");
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(dir, `src/a_caller${i}.ts`), `import { computeHub } from "./z_hub.ts";\nexport const call${i} = () => computeHub(${i});\n`);
    }
    // Add a barrel re-export caller missed by literal grep so `hasUnshownFanOut` triggers the hub cue!
    writeFileSync(join(dir, "src/barrel.ts"), 'export { computeHub as runHub } from "./z_hub.ts";\n');
    writeFileSync(join(dir, "src/via_barrel.ts"), 'import { runHub } from "./barrel.ts";\nexport const viaBarrel = () => runHub(9);\n');
    for (let i = 1; i <= 16; i++) {
      writeFileSync(join(dir, `src/pad${i}.ts`), `export const pad${i} = ${i};\n`);
    }
    await graphSyncWithPiNav({ root: dir, force: true });
    const grepTool = makeToolHost(registerGrepTool);
    const grepRes = await grepTool.execute("t-grep-5b", { pattern: "computeHub", cwd: dir }, undefined, undefined, { cwd: dir });
    const grepText = grepRes.content[0].text;
    assert.match(grepText, /\[Graph: \d+ callers.*-> refs\("src\/z_hub\.ts::computeHub"\)\]/, `hub cue must lock onto src/z_hub.ts::computeHub, got:\n${grepText}`);
    assert.equal(grepText.includes('refs("src/a_caller'), false, `hub cue must NEVER attribute to caller file:\n${grepText}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("100x-1.15 (Transcript Catch 1): cold >20-file repos get live [Graph] hub cues on Turn-1 find & grep without prior graphSync", async () => {
  const coldFindDir = mkdtempSync(join(tmpdir(), "piece-100x1-cold-find-"));
  const coldGrepDir = mkdtempSync(join(tmpdir(), "piece-100x1-cold-grep-"));
  const seedColdRepo = (dir) => {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cold-repo", type: "module" }));
    writeFileSync(join(dir, "src/hub.ts"), "export function computeColdHub(n: number) { return n * 3; }\n");
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(dir, `src/caller${i}.ts`), `import { computeColdHub } from "./hub.ts";\nexport const c${i} = () => computeColdHub(${i});\n`);
    }
    writeFileSync(join(dir, "src/barrel.ts"), 'export { computeColdHub as runColdHub } from "./hub.ts";\n');
    writeFileSync(join(dir, "src/via_barrel.ts"), 'import { runColdHub } from "./barrel.ts";\nexport const via = () => runColdHub(5);\n');
    for (let i = 1; i <= 16; i++) {
      writeFileSync(join(dir, `src/pad${i}.ts`), `export const pad${i} = ${i};\n`);
    }
  };
  try {
    seedColdRepo(coldFindDir);
    seedColdRepo(coldGrepDir);

    // Turn-1 find on a completely cold repo (NO prior graphSyncWithPiNav!)
    const findTool = makeToolHost(registerFindTool);
    const findRes = await findTool.execute("t-cold-find", { pattern: "hub.ts", cwd: coldFindDir }, undefined, undefined, { cwd: coldFindDir });
    assert.match(findRes.content[0].text, /\[Graph: \d+ callers.*-> refs\("src\/hub\.ts"\)\]/, `cold Turn-1 find must emit live [Graph] cue:\n${findRes.content[0].text}`);

    // Turn-1 grep on a completely cold repo (NO prior graphSyncWithPiNav!)
    const grepTool = makeToolHost(registerGrepTool);
    const grepRes = await grepTool.execute("t-cold-grep", { pattern: "computeColdHub", cwd: coldGrepDir }, undefined, undefined, { cwd: coldGrepDir });
    assert.match(grepRes.content[0].text, /\[Graph: \d+ callers.*-> refs\("src\/hub\.ts::computeColdHub"\)\]/, `cold Turn-1 grep must emit live [Graph] cue:\n${grepRes.content[0].text}`);
  } finally {
    rmSync(coldFindDir, { recursive: true, force: true });
    rmSync(coldGrepDir, { recursive: true, force: true });
  }
});

test("100x-1.16 (Transcript Catch 2): docs_search emits proof-carrying zeroes and hiddenDocsSkipped for dot-directory docs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-docs-zeroes-"));
  try {
    mkdirSync(join(dir, "docs/guides"), { recursive: true });
    mkdirSync(join(dir, "docs/.mintlify"), { recursive: true });
    mkdirSync(join(dir, "docs/.pi"), { recursive: true });
    mkdirSync(join(dir, "docs/.git"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/ok.ts"), "export const OK = 1;\n");
    writeFileSync(join(dir, "docs/guides/auth.md"), [
      "---",
      "title: Auth Guide",
      "status: active",
      "---",
      "# Auth Guide",
      "Token validation lives in `src/ok.ts`.",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "docs/.mintlify/AGENTS.md"), "# Mintlify agent notes\n");
    writeFileSync(join(dir, "docs/.pi/ignored.md"), "# Internal pi state\n");
    writeFileSync(join(dir, "docs/.git/ignored.md"), "# Internal git state\n");

    const docsTool = makeToolHost(registerDocsSearchTool);
    const res = await docsTool.execute("t-docs-zeroes", { query: "Auth Guide", scope: "docs", cwd: dir }, undefined, undefined, { cwd: dir });
    const sc = res.structuredContent;
    assert.equal(sc.ok, true);
    assert.deepEqual(sc.corpus?.nonDocFilesInScope, { total: 0, byExt: {}, examples: [] });
    assert.deepEqual(sc.citedPathsMissing, []);
    assert.equal(sc.corpus?.citedPathsChecked, 1);
    assert.equal(sc.corpus?.hiddenDocsSkipped?.count, 1, `expected 1 hidden doc (.mintlify/AGENTS.md), got: ${JSON.stringify(sc.corpus?.hiddenDocsSkipped)}`);
    assert.ok(sc.corpus.hiddenDocsSkipped.examples.some(p => p.endsWith(".mintlify/AGENTS.md")));
    assert.equal(sc.corpus.hiddenDocsSkipped.examples.some(p => p.includes(".pi/") || p.includes(".git/")), false);
    const txt = res.content[0].text;
    assert.match(txt, /non-doc configs: 0/);
    assert.match(txt, /missing cited paths: 0\/1 checked/);
    assert.match(txt, /hiddenDocsSkipped=1 \(.*AGENTS\.md\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.17 (Transcript Catch 3): refs same-file callers truth, bare @@ REPLACE MATCH separator, and probe.edit graduateHint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-catch3-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "catch3", type: "module" }));

    // 3a. Same-file callers on refs when external callers === 0
    writeFileSync(join(dir, "src/local.ts"), [
      "function localHelper(x: number): number {",
      "  return x + 1;",
      "}",
      "",
      "export function entryA() {",
      "  return localHelper(10);",
      "}",
      "",
      "export function entryB() {",
      "  return localHelper(20);",
      "}",
      "",
    ].join("\n"));
    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);
    const refsRes = await refsTool.execute("t-refs-samefile", { target: "src/local.ts::localHelper", cwd: dir }, undefined, undefined, { cwd: dir });
    const sc = refsRes.structuredContent;
    assert.equal(sc.callers.items.length, 0);
    assert.deepEqual((sc.callers.sameFileCallers ?? []).map(c => c.line), [6, 10]);
    const refsText = refsRes.content[0].text;
    assert.equal(refsText.includes("Callers: none [verified: planted_canary]"), false, `must NEVER print Callers: none [verified: planted_canary] when same-file callers exist:\n${refsText}`);
    assert.match(refsText, /External callers: none.*Same-file callers \(2\): L6, L10/, `expected explicit same-file callers summary:\n${refsText}`);

    // 3b. Bare `@@` and `@@ ... @@` separators inside REPLACE MATCH flush and start next hunk
    const patchFile = join(dir, "src/multi.ts");
    writeFileSync(patchFile, [
      "export const a = 1;",
      "export const keep1 = 'k1';",
      "export const b = 2;",
      "export const keep2 = 'k2';",
      "export const c = 3;",
      "",
    ].join("\n"));
    const readMulti = await renderRead({ cwd: dir, path: "src/multi.ts:full" });
    const editTool = makeToolHost(registerEditTool);
    const editRes = await editTool.execute("t-edit-at-sep", {
      cwd: dir,
      input: [
        `[src/multi.ts#${readMulti.tag}]`,
        "REPLACE MATCH:",
        "-export const a = 1;",
        "+export const a = 10;",
        "@@",
        "-export const b = 2;",
        "+export const b = 20;",
        "@@ -5,1 +5,1 @@",
        "-export const c = 3;",
        "+export const c = 30;",
        "@@",
      ].join("\n"),
    }, undefined, undefined, { cwd: dir });
    assert.equal(editRes.structuredContent.ok, true, `@@ hunk separator edit failed: ${JSON.stringify(editRes.structuredContent)}`);
    const afterMulti = readFileSync(patchFile, "utf8");
    assert.ok(afterMulti.includes("export const a = 10;"));
    assert.ok(afterMulti.includes("export const b = 20;"));
    assert.ok(afterMulti.includes("export const c = 30;"));

    // 3c. probe.edit receipts include graduateHint + `-> probe.promote(...)` (both with and without run:true)
    registerShellBridgeOps({ fallbackSessionKey: `catch3-${Date.now()}` });
    const bridge = globalThis[Symbol.for("pi.agent.jeito.codemodeBridge.v1")];
    const ctx = { cwd: dir };
    const pTest = bridge.get("probe.test");
    const pEdit = bridge.get("probe.edit");
    const rTest = await pTest({
      id: "cart-g2",
      code: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("init", () => assert.equal(1 + 1, 3));\n',
      runner: "node",
      cwd: dir,
    }, ctx, new AbortController().signal);
    assert.equal(rTest.ok, false);
    const rEditRun = await pEdit({
      id: "cart-g2",
      patch: "REPLACE MATCH:\n-test(\"init\", () => assert.equal(1 + 1, 3));\n+test(\"init\", () => assert.equal(1 + 1, 2));",
      runOpts: { run: true },
    }, ctx, new AbortController().signal);
    assert.equal(rEditRun.ok, true, `probe.edit run failed: ${JSON.stringify(rEditRun)}`);
    assert.ok(String(rEditRun.graduateHint ?? "").includes('probe.promote("cart-g2"'));
    assert.match(String(rEditRun.text ?? ""), /-> probe\.promote\("cart-g2", "<dest>"\)/);

    const rEditNoRun = await pEdit({
      id: "cart-g2",
      patch: "REPLACE MATCH:\n-test(\"init\", () => assert.equal(1 + 1, 2));\n+test(\"fixed\", () => assert.equal(1 + 1, 2));",
    }, ctx, new AbortController().signal);
    assert.equal(rEditNoRun.ok, true);
    assert.ok(String(rEditNoRun.graduateHint ?? "").includes('probe.promote("cart-g2"'));
    assert.match(String(rEditNoRun.text ?? ""), /-> probe\.promote\("cart-g2", "<dest>"\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.18 (R2-1): space-prefixed ' @@' unified context line stays literal context and never splits REPLACE MATCH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-1-"));
  try {
    const filePath = join(dir, "sample.txt");
    writeFileSync(filePath, ["header", "@@", "old-value", "footer", ""].join("\n"));
    const parsed = parsePatch([
      "[sample.txt#12345678]",
      "REPLACE MATCH:",
      " header",
      " @@",
      "-old-value",
      "+new-value",
      " footer",
    ].join("\n"));
    assert.equal(parsed.failures.length, 0);
    assert.equal(parsed.sections[0].hunks.length, 1, "space-prefixed ' @@' must NOT split hunk");
    assert.deepEqual(parsed.sections[0].hunks[0].oldLines, ["header", "@@", "old-value", "footer"]);
    assert.deepEqual(parsed.sections[0].hunks[0].body, ["header", "@@", "new-value", "footer"]);

    const readRes = await renderRead({ cwd: dir, path: "sample.txt:full" });
    const editTool = makeToolHost(registerEditTool);
    const editRes = await editTool.execute("t-r2-1", {
      cwd: dir,
      input: [
        `[sample.txt#${readRes.tag}]`,
        "REPLACE MATCH:",
        " header",
        " @@",
        "-old-value",
        "+new-value",
        " footer",
      ].join("\n"),
    }, undefined, undefined, { cwd: dir });
    assert.equal(editRes.structuredContent.ok, true, `edit with literal ' @@' failed: ${JSON.stringify(editRes.structuredContent)}`);
    assert.equal(readFileSync(filePath, "utf8"), "header\n@@\nnew-value\nfooter\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.19 (R2-2): isSafeGraphSyncRoot blocks /usr, ~/Downloads, node_modules/*, and unmarked scratch folders from auto-creating graph.sqlite", async () => {
  const scratchDir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-2-scratch-"));
  const markedDir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-2-marked-"));
  try {
    mkdirSync(join(markedDir, "node_modules/some-pkg"), { recursive: true });
    writeFileSync(join(markedDir, "package.json"), JSON.stringify({ name: "marked-ok" }));
    writeFileSync(join(markedDir, "node_modules/some-pkg/package.json"), JSON.stringify({ name: "dep" }));

    assert.equal(isSafeGraphSyncRoot("/usr"), false, "/usr must be refused");
    assert.equal(isSafeGraphSyncRoot(join(homedir(), "Downloads")), false, "~/Downloads must be refused");
    assert.equal(isSafeGraphSyncRoot(join(markedDir, "node_modules/some-pkg")), false, "node_modules/* must be refused");
    assert.equal(isSafeGraphSyncRoot(scratchDir), false, "unmarked scratch dir must be refused");
    assert.equal(isSafeGraphSyncRoot(markedDir), true, "marked workspace repo must be allowed");

    // Unmarked >20-file scratch folder: Turn-1 find must NOT create graph.sqlite!
    mkdirSync(join(scratchDir, "src"), { recursive: true });
    writeFileSync(join(scratchDir, "src/hub.ts"), "export function scratchHub() { return 1; }\n");
    for (let i = 1; i <= 24; i++) {
      writeFileSync(join(scratchDir, `src/f${i}.ts`), `import { scratchHub } from "./hub.ts";\nexport const x${i} = scratchHub();\n`);
    }
    const dbPath = projectNavigationGraphDbPath(scratchDir);
    const findTool = makeToolHost(registerFindTool);
    await findTool.execute("t-r2-2-find", { pattern: "hub.ts", cwd: scratchDir }, undefined, undefined, { cwd: scratchDir });
    assert.equal(existsSync(dbPath), false, `unmarked scratch dir must NOT auto-create graph.sqlite at ${dbPath}`);
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
    rmSync(markedDir, { recursive: true, force: true });
  }
});

test("100x-1.20 (R2-3): docs_search skips toolchain/cache dot-dirs (.cargo/.npm/.pytest_cache/...) and bounds hidden Dirent scans", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-3-"));
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs/guide.md"), "# Guide\nMain handbook.\n");
    for (const skipDir of [".rustup", ".cargo", ".npm", ".pnpm-store", ".yarn", ".gradle", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", ".parcel-cache"]) {
      mkdirSync(join(dir, "docs", skipDir), { recursive: true });
      writeFileSync(join(dir, "docs", skipDir, "README.md"), `# Ignored ${skipDir}\n`);
    }
    mkdirSync(join(dir, "docs/.mintlify"), { recursive: true });
    writeFileSync(join(dir, "docs/.mintlify/AGENTS.md"), "# Real hidden doc\n");
    // Large hidden noise directory (>1600 files) to verify hard Dirent scan cap stays bounded
    mkdirSync(join(dir, "docs/.zzzz-bulk"), { recursive: true });
    for (let i = 0; i < 1650; i++) {
      writeFileSync(join(dir, "docs/.zzzz-bulk", `item_${String(i).padStart(4, "0")}.txt`), "x\n");
    }

    const docsTool = makeToolHost(registerDocsSearchTool);
    const res = await docsTool.execute("t-r2-3", { query: "Guide", scope: "docs", cwd: dir }, undefined, undefined, { cwd: dir });
    const hidden = res.structuredContent.corpus?.hiddenDocsSkipped;
    assert.ok(hidden && hidden.count >= 1, `expected .mintlify/AGENTS.md in hiddenDocsSkipped, got: ${JSON.stringify(hidden)}`);
    assert.ok(hidden.examples.some(p => p.endsWith(".mintlify/AGENTS.md")));
    for (const skipDir of [".rustup", ".cargo", ".npm", ".pnpm-store", ".yarn", ".gradle", ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", ".parcel-cache"]) {
      assert.equal(hidden.examples.some(p => p.includes(`${skipDir}/`)), false, `${skipDir} must be excluded from hiddenDocsSkipped`);
    }
    assert.ok(hidden.count <= 200, `hiddenDocsSkipped must stay bounded, got ${hidden.count}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.21 (R2-4): unused multi-line TS methods, multi-line Python defs, Rust const/static/enum variants, and TS enum members report 0 same-file callers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-4-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "r2-4", type: "module" }));
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "r2-4"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, "src/ts_unused.ts"), [
      "export enum Color {",
      "  UnusedCrimson = 1,",
      "  ActiveBlue = 2,",
      "}",
      "export class Svc {",
      "  public async unusedMultiLine(",
      "    alpha: string,",
      "    beta: number,",
      "  ): Promise<string> {",
      "    return `${alpha}:${beta}`;",
      "  }",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/py_unused.py"), [
      "def unused_py_fn(",
      "    alpha: int,",
      "    beta: int,",
      ") -> int:",
      "    # Recursive mention or inner reference inside own body must NOT count as external/same-file caller",
      "    if alpha <= 0:",
      "        return unused_py_fn(1, beta)",
      "    return alpha + beta",
      "",
      "def other_fn() -> int:",
      "    return 42",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "src/rs_unused.rs"), [
      "pub const UNUSED_CONST: u32 = 99;",
      "pub static UNUSED_STATIC: &str = \"idle\";",
      "pub enum Kind {",
      "    UnusedVariant,",
      "    UsedVariant,",
      "}",
      "pub fn check() -> Kind { Kind::UsedVariant }",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);

    for (const target of [
      "src/ts_unused.ts::Svc.unusedMultiLine",
      "src/ts_unused.ts::Color.UnusedCrimson",
      "src/py_unused.py::unused_py_fn",
      "src/rs_unused.rs::UNUSED_CONST",
      "src/rs_unused.rs::UNUSED_STATIC",
      "src/rs_unused.rs::Kind::UnusedVariant",
    ]) {
      const res = await refsTool.execute(`t-r2-4-${target}`, { target, cwd: dir }, undefined, undefined, { cwd: dir });
      const sc = res.structuredContent;
      assert.equal(sc.callers?.items?.length ?? 0, 0, `${target} should have 0 external callers`);
      assert.equal(sc.callers?.sameFileCallers?.length ?? 0, 0, `${target} should have 0 same-file callers, got: ${JSON.stringify(sc.callers?.sameFileCallers)}`);
      assert.equal(res.content[0].text.includes("Same-file callers"), false, `${target} must not emit false Same-file callers:\n${res.content[0].text}`);
      if (!target.includes(".")) {
        assert.match(res.content[0].text, /Callers: none.*\[verified: planted_canary\]/, `${target} should keep planted_canary zero-caller proof:\n${res.content[0].text}`);
      }
    }
    // Also prove fallback scanner (no graph.sqlite on a cold unmarked dir) reports 0 for all 6 definitions!
    const coldFallbackDir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-4-cold-"));
    try {
      writeFileSync(join(coldFallbackDir, "ts_unused.ts"), readFileSync(join(dir, "src/ts_unused.ts"), "utf8"));
      writeFileSync(join(coldFallbackDir, "py_unused.py"), readFileSync(join(dir, "src/py_unused.py"), "utf8"));
      writeFileSync(join(coldFallbackDir, "rs_unused.rs"), readFileSync(join(dir, "src/rs_unused.rs"), "utf8"));
      for (const [file, sym] of [
        ["ts_unused.ts", "Svc.unusedMultiLine"],
        ["ts_unused.ts", "Color.UnusedCrimson"],
        ["py_unused.py", "unused_py_fn"],
        ["rs_unused.rs", "UNUSED_CONST"],
        ["rs_unused.rs", "UNUSED_STATIC"],
        ["rs_unused.rs", "Kind::UnusedVariant"],
      ]) {
        const hits = await findSameFileSymbolCallers(join(coldFallbackDir, file), sym, { projectRoot: coldFallbackDir });
        assert.deepEqual(hits, [], `cold fallback findSameFileSymbolCallers(${file}::${sym}) must be [], got: ${JSON.stringify(hits)}`);
      }
    } finally {
      rmSync(coldFallbackDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.22 (R2-5): .cts compiles to CommonJS so default import, named import, require(), and __dirname all work in Node 24", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-r2-5-cts-"));
  try {
    writeFileSync(join(dir, "mod.cts"), [
      'const path = require("node:path");',
      "export enum CtsKind { Alpha = 7, Beta = 11 }",
      "export const baseDirName: string = path.basename(__dirname);",
      "export function scale(n: number, k: CtsKind): number { return n * k; }",
      "",
    ].join("\n"));
    const script = join(dir, "use-cts-cjs.mjs");
    writeFileSync(script, prepareNodeSource([
      'import pkg, { CtsKind, baseDirName, scale } from "./mod.cts";',
      "console.log(JSON.stringify({",
      "  namedKind: CtsKind.Alpha,",
      "  defaultKind: pkg.CtsKind.Beta,",
      "  scaled: scale(3, CtsKind.Alpha),",
      "  hasBaseDir: typeof baseDirName === 'string' && baseDirName.includes('piece-100x1-r2-5-cts-'),",
      "}));",
    ].join("\n")));
    const clientPath = writeNodeBridgeClient(dir);
    const res = await runBridgedInterpreterProcess({
      interpreter: "node",
      runtimeBin: process.execPath,
      scriptPath: script,
      clientPath,
      cwd: dir,
      signal: new AbortController().signal,
      socketPath: join(dir, "unused.sock"),
      token: "tok",
      storePath: join(dir, "store.json"),
    });
    assert.equal(res.exitCode, 0, `.cts CommonJS interop failed: ${res.output}`);
    const parsed = JSON.parse(res.output.trim().split("\n").pop());
    assert.deepEqual(parsed, { namedKind: 7, defaultKind: 11, scaled: 21, hasBaseDir: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("100x-1.23 (R3-1): qualified same-file symbol callers reject same-leaf collisions (Option::None, Beta::None, Other.None) while reporting real Mode::None / Mode.None callers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "piece-100x1-r3-1-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "r3-1"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "r3-1", type: "module" }));

    // 1. Carbon's exact same_col.rs: Mode::None is unused, while Option::None and Beta::None share leaf `None`
    const sameColPath = join(dir, "src/same_col.rs");
    writeFileSync(sameColPath, [
      "pub enum Mode { None, Fast }",
      "pub enum Beta { None, Two }",
      "pub fn check() -> (Option<u8>, Beta) {",
      "    (Option::None, Beta::None)",
      "}",
      "",
    ].join("\n"));

    await graphSyncWithPiNav({ root: dir, force: true });
    const refsTool = makeToolHost(registerRefsTool);

    const zeroRes = await refsTool.execute("t-r3-1-zero", { target: "src/same_col.rs::Mode::None", cwd: dir }, undefined, undefined, { cwd: dir });
    const zeroSc = zeroRes.structuredContent;
    assert.equal(zeroSc.callers?.items?.length ?? 0, 0, `expected 0 external callers, got: ${JSON.stringify(zeroSc.callers)}`);
    assert.equal(zeroSc.callers?.sameFileCallers?.length ?? 0, 0, `expected 0 same-file callers for Mode::None, got: ${JSON.stringify(zeroSc.callers?.sameFileCallers)}`);
    assert.match(zeroRes.content[0].text, /Callers: none.*\[verified: planted_canary\]/, `expected planted_canary zero-caller proof:\n${zeroRes.content[0].text}`);
    assert.equal(zeroRes.content[0].text.includes("Same-file callers"), false, `must NOT emit false Same-file callers:\n${zeroRes.content[0].text}`);

    // 2. Adding a real Mode::None usage in the same file MUST report Same-file callers (1)
    writeFileSync(sameColPath, [
      "pub enum Mode { None, Fast }",
      "pub enum Beta { None, Two }",
      "pub fn check() -> (Option<u8>, Beta) {",
      "    (Option::None, Beta::None)",
      "}",
      "pub fn default_mode() -> Mode {",
      "    Mode::None",
      "}",
      "",
    ].join("\n"));
    await graphSyncWithPiNav({ root: dir, force: true });
    const oneRes = await refsTool.execute("t-r3-1-one", { target: "src/same_col.rs::Mode::None", cwd: dir }, undefined, undefined, { cwd: dir });
    const oneSc = oneRes.structuredContent;
    assert.equal(oneSc.callers?.items?.length ?? 0, 0);
    assert.deepEqual((oneSc.callers?.sameFileCallers ?? []).map(c => c.line), [7], `expected Mode::None caller only on L7, got: ${JSON.stringify(oneSc.callers?.sameFileCallers)}`);
    assert.match(oneRes.content[0].text, /Same-file callers \(1\): L7/, `expected Same-file callers (1): L7:\n${oneRes.content[0].text}`);

    // 3. Rust `use ...::Mode::None;` brings unqualified `None` into scope while still rejecting Beta::None
    const importedPath = join(dir, "src/imported_mode.rs");
    writeFileSync(importedPath, [
      "pub enum Mode { None, Fast }",
      "pub enum Beta { None, Two }",
      "use self::Mode::None;",
      "pub fn only_beta() -> Beta { Beta::None }",
      "pub fn uses_unqualified() -> Mode { None }",
      "",
    ].join("\n"));
    const importedHits = await findSameFileSymbolCallers(importedPath, "Mode::None", { projectRoot: dir });
    assert.deepEqual(importedHits.map(h => h.line), [5], `expected unqualified Mode::None hit only on L5, got: ${JSON.stringify(importedHits)}`);

    // 4. Dot-qualified parent (Mode.None): reject Other.None / Beta.None, accept Mode.None & this.None
    const dotPath = join(dir, "src/dot_col.ts");
    writeFileSync(dotPath, [
      "export enum Mode { None = 0, Fast = 1 }",
      "export enum Beta { None = 0, Two = 2 }",
      "export function onlyOther() { return [Beta.None, Option.None]; }",
      "export function realUse() { return Mode.None; }",
      "",
    ].join("\n"));
    const dotHits = await findSameFileSymbolCallers(dotPath, "Mode.None", { projectRoot: dir });
    assert.deepEqual(dotHits.map(h => h.line), [4], `expected Mode.None hit only on L4, got: ${JSON.stringify(dotHits)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
