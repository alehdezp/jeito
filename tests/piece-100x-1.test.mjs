import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CODEMODE_PRELUDE,
  injectCodemodePrelude,
  prepareNodeSource,
} from "../extensions/shell/codemode-adapter.ts";
import {
  runBridgedInterpreterProcess,
  writeNodeBridgeClient,
  writePythonBridgeDir,
} from "../extensions/shell/codemode-node-bridge.ts";
import { runProbeTest } from "../extensions/shell/codemode-probe.ts";
import { parsePatch } from "../extensions/codeweave-pi/src/core/patch-parser.ts";
import { renderRead } from "../extensions/codeweave-pi/src/core/read-renderer.ts";
import { graphSyncWithPiNav } from "../extensions/codeweave-pi/src/core/pi-nav-native.ts";
import { registerEditTool } from "../extensions/codeweave-pi/src/tools/edit.ts";
import { registerRefsTool } from "../extensions/codeweave-pi/src/tools/refs.ts";
import { registerGrepTool } from "../extensions/codeweave-pi/src/tools/grep.ts";
import { registerFindTool } from "../extensions/codeweave-pi/src/tools/find.ts";
import { registerDocsSearchTool } from "../extensions/codeweave-pi/src/tools/docs-search.ts";

function makeToolHost(registerFn) {
  let tool;
  registerFn({ registerTool(def) { tool = def; } });
  assert.ok(tool, "expected tool to register");
  return tool;
}

test("100x-1.1: codemode globalThis.grep preserves ranked targets + connections instead of returning []", async () => {
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const fakeRanked = {
    ok: true,
    status: "success",
    mode: "ranked",
    complete: true,
    targets: [
      { target: "src/orders/pricing.ts::applyDiscount", status: "exact", matches: 4 },
      { target: "src/orders/checkout.ts::computeTotal", status: "exact", matches: 2 },
    ],
    connections: {
      definitions: ["src/orders/pricing.ts:1..18 function applyDiscount"],
      callers: ["src/orders/checkout.ts:42 (in computeTotal)"],
      callees: ["clampBps (src/orders/math.ts)"],
    },
    conceptLeads: [
      { path: "src/orders/pricing.ts", symbol: "applyDiscount", line: 1, preview: "export function applyDiscount" },
    ],
    text: "Ranked exact search",
  };
  const fakeMatches = {
    ok: true,
    status: "success",
    mode: "matches",
    complete: true,
    textFilesComplete: true,
    totalMatches: 2,
    matches: [
      { path: "src/a.ts", line: 10, text: "applyDiscount(100, 50)" },
      { path: "src/b.ts", line: 22, text: "applyDiscount(200, 100)" },
    ],
    groups: [{ path: "src/a.ts", matches: [{ line: 10, text: "applyDiscount(100, 50)" }] }],
    connections: fakeRanked.connections,
  };

  const fakeTools = {
    async grep(args) {
      return args?.output === "ranked" ? fakeRanked : fakeMatches;
    },
    async __jeito_rt() { return { ok: true }; },
  };
  const saved = globalThis.grep;
  delete globalThis.grep;
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  try {
    const script = injectCodemodePrelude([
      'const ranked = await grep("how does discount clamping work", { output: "ranked" });',
      'const pipedTop = await grep("how does discount clamping work", { output: "ranked" }).take(1);',
      'const matched = await grep("applyDiscount");',
      'return {',
      '  rankedLen: ranked.length,',
      '  rankedMode: ranked.mode,',
      '  rankedTargets: ranked.targets,',
      '  rankedConnections: ranked.connections,',
      '  rankedConceptLeads: ranked.conceptLeads,',
      '  rankedJson: JSON.parse(JSON.stringify(ranked)),',
      '  pipedTop,',
      '  matchedLen: matched.length,',
      '  matchedConnections: matched.connections,',
      '  matchedGroups: matched.groups,',
      '};',
    ].join("\n"));
    const fn = new AsyncFunction("tools", script);
    const out = await fn(fakeTools);
    assert.equal(out.rankedLen, 2);
    assert.equal(out.rankedMode, "ranked");
    assert.equal(out.rankedTargets.length, 2);
    assert.deepEqual(out.rankedConnections, fakeRanked.connections);
    assert.equal(out.rankedConceptLeads.length, 1);
    // Direct JSON projection (as when `return await grep(..., { output: "ranked" })`) must preserve targets & connections!
    assert.equal(Array.isArray(out.rankedJson), false, "ranked JSON projection must be an object, not []");
    assert.equal(out.rankedJson.mode, "ranked");
    assert.equal(out.rankedJson.targets.length, 2);
    assert.deepEqual(out.rankedJson.connections, fakeRanked.connections);
    assert.equal(out.pipedTop.length, 1);
    assert.equal(out.pipedTop[0].target, "src/orders/pricing.ts::applyDiscount");
    assert.equal(out.matchedLen, 2);
    assert.deepEqual(out.matchedConnections, fakeRanked.connections);
    assert.equal(out.matchedGroups.length, 1);
  } finally {
    if (saved === undefined) delete globalThis.grep;
    else globalThis.grep = saved;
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
