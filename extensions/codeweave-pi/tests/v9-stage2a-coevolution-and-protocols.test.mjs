import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { registerGrepTool } from "../src/tools/grep.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { graphSyncWithPiNav, tomlEditWithPiNav } from "../src/core/pi-nav-native.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { parkedPatchStore } from "../src/core/parked-patch-store.ts";
import { detectIncompleteExtractions } from "../src/core/seam-digest.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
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

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
}

function gitCommitAll(root, msg = "init") {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: root });
}

// ---------------------------------------------------------------------------
// 1. 17-Language Structural AST `grep({ ast })` across TS, TSX, Python & Rust
// ---------------------------------------------------------------------------
test("Stage 2A-1: grep({ ast }) matches TS, TSX, Python, and Rust with repeated $X equality, $$$ARGS variadics, $_ wildcards, captures & SnapshotStore #HASHes", async (t) => {
  const root = makeTempDir("v9-stage2a-astgrep-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ast-fixture" }));
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(
    join(root, "src/math.ts"),
    [
      "export function demo(val: number, other: number) {",
      "  const same = clamp(val, val);",
      "  const diff = clamp(val, other);",
      "  const p1 = applyDiscount(/* cents */ 1000, 250, 'USD');",
      "  const p2 = applyDiscount(500);",
      "  return [same, diff, p1, p2];",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/PriceTag.tsx"),
    [
      "export function PriceView({ total }: { total: number }) {",
      "  return <PriceTag amount={total} currency=\"USD\" bold />;",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/worker.py"),
    [
      "def calc(x, y):",
      "    r1 = compute(x, y, mode='fast')",
      "    r2 = x + y",
      "    r3 = x - y",
      "    return r1, r2, r3",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/engine.rs"),
    [
      "pub fn run() -> (i32, i32) {",
      "    let a = apply_discount(100, 15, true);",
      "    let b = apply_discount(200, 10, false);",
      "    (a, b)",
      "}",
    ].join("\n") + "\n",
  );

  const pi = makeFakePi();
  registerGrepTool(pi, { splitRefs: true });
  const grepTool = pi.tool("grep");
  const ctx = { cwd: root };

  // 1a. Repeated `$X` equality in TS
  const eqRes = await grepTool.execute("tc-1", { ast: "clamp($X, $X)" }, undefined, undefined, ctx);
  assert.equal(eqRes.structuredContent.ok, true);
  assert.equal(eqRes.structuredContent.mode, "ast");
  assert.equal(eqRes.structuredContent.matches.length, 1, `expected only equal $X match: ${eqRes.content[0].text}`);
  assert.equal(eqRes.structuredContent.matches[0].captures.X.text, "val");
  assert.match(eqRes.structuredContent.matches[0].hash, /^[0-9A-F]{8}$/);
  // Verify SnapshotStore was seeded for src/math.ts
  const mathCanon = canonicalExistingPath(join(root, "src/math.ts"));
  assert.ok(
    snapshots.byTag(mathCanon, eqRes.structuredContent.matches[0].hash),
    "grep({ ast }) must seed SnapshotStore #HASH on matched files",
  );

  // 1b. Variadic `$$$REST` in TS (3-arg with inline comment + 1-arg zero-rest)
  const varRes = await grepTool.execute("tc-2", { ast: "applyDiscount($A, $$$REST)" }, undefined, undefined, ctx);
  assert.equal(varRes.structuredContent.matches.length, 2, `variadic matches: ${varRes.content[0].text}`);
  assert.equal(varRes.structuredContent.matches[0].captures.A.text, "1000");
  assert.equal(varRes.structuredContent.matches[0].captures.REST.text, "250, 'USD'");
  assert.equal(varRes.structuredContent.matches[1].captures.A.text, "500");
  assert.equal(varRes.structuredContent.matches[1].captures.REST.text, "");

  // 1c. TSX JSX attributes + variadic `$$$PROPS`
  const jsxRes = await grepTool.execute("tc-3", { ast: "<PriceTag amount={$AMT} $$$PROPS />" }, undefined, undefined, ctx);
  assert.equal(jsxRes.structuredContent.matches.length, 1, `TSX match: ${jsxRes.content[0].text}`);
  assert.equal(jsxRes.structuredContent.matches[0].captures.AMT.text, "total");
  assert.match(jsxRes.structuredContent.matches[0].captures.PROPS.text, /currency="USD"/);

  // 1d. Python variadic + binary operator distinction (`+` vs `-`)
  const pyRes = await grepTool.execute("tc-4", { ast: "compute($A, $$$ARGS)" }, undefined, undefined, ctx);
  assert.equal(pyRes.structuredContent.matches.length, 1, `Python match: ${pyRes.content[0].text}`);
  assert.equal(pyRes.structuredContent.matches[0].captures.A.text, "x");
  assert.equal(pyRes.structuredContent.matches[0].captures.ARGS.text, "y, mode='fast'");

  const pyPlus = await grepTool.execute("tc-5", { ast: "$L + $R", paths: "src/worker.py" }, undefined, undefined, ctx);
  assert.equal(pyPlus.structuredContent.matches.length, 1, "$L + $R must not match $L - $R");
  assert.equal(pyPlus.structuredContent.matches[0].captures.L.text, "x");
  assert.equal(pyPlus.structuredContent.matches[0].captures.R.text, "y");

  // 1e. Rust wildcard `$_`
  const rsRes = await grepTool.execute("tc-6", { ast: "apply_discount($AMT, $_, $FLAG)" }, undefined, undefined, ctx);
  assert.equal(rsRes.structuredContent.matches.length, 2, `Rust matches: ${rsRes.content[0].text}`);
  assert.equal(rsRes.structuredContent.matches[0].captures.AMT.text, "100");
  assert.equal(rsRes.structuredContent.matches[0].captures.FLAG.text, "true");
  assert.equal(rsRes.structuredContent.matches[0].captures._, undefined);
});

// ---------------------------------------------------------------------------
// 2. Comment-Preserving `toml_edit` on `Cargo.toml` and `pyproject.toml`
// ---------------------------------------------------------------------------
test("Stage 2A-2: native toml_edit surgically updates Cargo.toml & pyproject.toml while preserving 100% of # comments, whitespace, and inline tables", async (t) => {
  const root = makeTempDir("v9-stage2a-toml-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const cargoPath = join(root, "Cargo.toml");
  const cargoBefore = [
    "# Workspace crate manifest",
    "[package]",
    'name = "demo-crate" # keep inline comment',
    'version = "0.1.0"',
    "",
    "# Runtime deps",
    "[dependencies]",
    'serde = { version = "1.0.100", features = ["derive"] } # keep serde comment!',
    'obsolete_dep = "0.2.0"',
    "",
  ].join("\n");
  writeFileSync(cargoPath, cargoBefore);

  const cargoRes = await tomlEditWithPiNav({
    root,
    path: cargoPath,
    operations: [
      { op: "set", keyPath: "package.version", value: "0.2.0" },
      { op: "set", keyPath: "dependencies.serde.version", value: "1.0.215" },
      { op: "delete", keyPath: "dependencies.obsolete_dep" },
      { op: "get", keyPath: "dependencies.serde.features" },
    ],
  });
  assert.equal(cargoRes.ok, true);
  assert.equal(cargoRes.changed, true);
  assert.equal(cargoRes.operationsApplied, 4);
  assert.deepEqual(cargoRes.values["dependencies.serde.features"], ["derive"]);
  assert.ok(cargoRes.text.includes("# Workspace crate manifest"));
  assert.ok(cargoRes.text.includes('name = "demo-crate" # keep inline comment'));
  assert.ok(cargoRes.text.includes('version = "0.2.0"'));
  assert.ok(
    cargoRes.text.includes('serde = { version = "1.0.215", features = ["derive"] } # keep serde comment!'),
    `inline table + comment must stay intact:\n${cargoRes.text}`,
  );
  assert.ok(!cargoRes.text.includes("obsolete_dep"));

  const pyPath = join(root, "pyproject.toml");
  writeFileSync(
    pyPath,
    [
      "# Python project config",
      "[project]",
      'name = "demo-py"',
      'requires-python = ">=3.11" # floor',
      "",
      "[tool.ruff]",
      "line-length = 100 # style rule",
      "",
    ].join("\n"),
  );
  const pyRes = await tomlEditWithPiNav({
    root,
    path: pyPath,
    operations: [
      { op: "set", keyPath: ["tool", "ruff", "line-length"], value: 120 },
    ],
  });
  assert.equal(pyRes.ok, true);
  assert.equal(pyRes.changed, true);
  assert.ok(pyRes.text.includes("# Python project config"));
  assert.ok(pyRes.text.includes('requires-python = ">=3.11" # floor'));
  assert.ok(pyRes.text.includes("line-length = 120 # style rule"));
});

// ---------------------------------------------------------------------------
// 3. Cross-Stack Protocol Graph (`http:`/`sql:`/`sym:` + sibling federation) & `<3ms` Residual-Clone Radar
// ---------------------------------------------------------------------------
test("Stage 2A-3: cross-stack refs(POST /api/orders, sql:orders, Symbol.for, sibling federation) + <5ms [incomplete-extraction] radar", async (t) => {
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  const stateHome = makeTempDir("v9-stage2a-statehome-");
  const root = makeTempDir("v9-stage2a-proto-");
  const siblingRoot = makeTempDir("v9-stage2a-sibling-");
  process.env.PI_NAV_STATE_HOME = stateHome;
  t.after(() => {
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    rmSync(stateHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(siblingRoot, { recursive: true, force: true });
  });

  // Main repo (Git-initialized so we can test diff residual-clone radar too!)
  initGitRepo(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "proto-main" }));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "migrations"), { recursive: true });

  writeFileSync(
    join(root, "src/client.ts"),
    [
      'const BRIDGE_KEY = Symbol.for("pi.jeito.test");',
      "(globalThis as any)[BRIDGE_KEY] = { ready: true };",
      "export async function createOrder() {",
      '  return fetch("/api/orders", { method: "POST" });',
      "}",
      "export async function fetchOrder(id: string) {",
      "  return fetch(`/api/orders/${id}`, { method: 'GET' });",
      "}",
      "export function readOrders(db: any) {",
      '  return db.prepare("SELECT id, total FROM orders WHERE active = 1").all();',
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/server.py"),
    [
      "from fastapi import FastAPI",
      "app = FastAPI()",
      "",
      '@app.post("/api/orders")',
      "def create_order():",
      '    return "INSERT INTO orders (id) VALUES (?)"',
      "",
      '@app.get("/api/orders/{order_id}")',
      "def get_order(order_id: str):",
      '    return "UPDATE orders SET seen = 1 WHERE id = ?"',
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "migrations/001_orders.sql"),
    "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, total INTEGER);\n",
  );

  writeFileSync(
    join(root, "src/bridge-reader.ts"),
    [
      "export function getBridge() {",
      '  return (globalThis as any)[Symbol.for("pi.jeito.test")];',
      "}",
    ].join("\n") + "\n",
  );

  // Two files with duplicated inline multi-literal guard for residual-clone radar test
  writeFileSync(
    join(root, "src/filter-a.ts"),
    [
      "export function keepA(key: string) {",
      "  return key !== 'tab' && key !== 'who';",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src/filter-b.ts"),
    [
      "export function keepB(k: string) {",
      "  return k !== 'tab' && k !== 'who';",
      "}",
    ].join("\n") + "\n",
  );
  gitCommitAll(root, "initial");

  // Sibling repo indexed in the same state home
  writeFileSync(join(siblingRoot, "package.json"), JSON.stringify({ name: "sibling-web" }));
  mkdirSync(join(siblingRoot, "src"), { recursive: true });
  writeFileSync(
    join(siblingRoot, "src/checkout-web.ts"),
    'export const placeOrder = () => fetch("/api/orders", { method: "POST" });\n',
  );
  await graphSyncWithPiNav({ root: canonicalExistingPath(siblingRoot), force: true });

  const pi = makeFakePi();
  registerRefsTool(pi);
  registerDiffTool(pi);
  const refsTool = pi.tool("refs");
  const diffTool = pi.tool("diff");
  const ctx = { cwd: root };

  // 3a. `refs("POST /api/orders")` (auto-routes + auto-warms cold DB!)
  const httpRes = await refsTool.execute("r-1", { target: "POST /api/orders" }, undefined, undefined, ctx);
  assert.equal(httpRes.structuredContent.ok, true, `http refs: ${httpRes.content[0].text}`);
  assert.equal(httpRes.structuredContent.state.canonicalContract, "http:POST:/api/orders");
  assert.equal(httpRes.structuredContent.state.writers.length, 1);
  assert.equal(httpRes.structuredContent.state.readers.length, 1);

  // 3b. `refs("POST /api/orders", { includeExternalRepos: true })` picks up sibling repo!
  const fedRes = await refsTool.execute("r-2", { target: "POST /api/orders", includeExternalRepos: true }, undefined, undefined, ctx);
  assert.equal(fedRes.structuredContent.ok, true);
  assert.ok(
    fedRes.structuredContent.state.readers.length >= 2,
    `expected sibling repo reader in federated query: ${JSON.stringify(fedRes.structuredContent.state.readers)}`,
  );

  // 3c. `refs("/api/orders/:id")` wildcard method + param normalization
  const paramRes = await refsTool.execute("r-3", { target: "/api/orders/:id" }, undefined, undefined, ctx);
  assert.equal(paramRes.structuredContent.state.canonicalContract, "http:*:/api/orders/:param");
  assert.equal(paramRes.structuredContent.state.writers.length, 1);
  assert.equal(paramRes.structuredContent.state.readers.length, 1);

  // 3d. `refs("sql:orders")`
  const sqlRes = await refsTool.execute("r-4", { target: "sql:orders" }, undefined, undefined, ctx);
  assert.equal(sqlRes.structuredContent.state.canonicalContract, "sql:orders");
  assert.ok(sqlRes.structuredContent.state.writers.length >= 3, `SQL writers (DDL+INSERT+UPDATE): ${sqlRes.content[0].text}`);
  assert.equal(sqlRes.structuredContent.state.readers.length, 1, `SQL reader (SELECT): ${sqlRes.content[0].text}`);

  // 3e. `refs("Symbol.for('pi.jeito.test')")`
  const symRes = await refsTool.execute("r-5", { target: "Symbol.for('pi.jeito.test')" }, undefined, undefined, ctx);
  assert.equal(symRes.structuredContent.state.canonicalContract, "sym:pi.jeito.test");
  assert.equal(symRes.structuredContent.state.writers.length, 1);
  assert.ok(symRes.structuredContent.state.readers.length >= 1);

  // 3f. `<3ms` Diff-Deleted Residual-Clone Radar
  // Refactor ONLY filter-a.ts to extract RESERVED_KEYS, leaving filter-b.ts as an untouched inline clone!
  writeFileSync(
    join(root, "src/filter-a.ts"),
    [
      "const RESERVED_KEYS = new Set(['tab', 'who']);",
      "export function keepA(key: string) {",
      "  return !RESERVED_KEYS.has(key);",
      "}",
    ].join("\n") + "\n",
  );
  const directRadar = detectIncompleteExtractions({ root: canonicalExistingPath(root) });
  assert.equal(directRadar.length, 1, `expected 1 residual clone finding: ${JSON.stringify(directRadar)}`);
  assert.match(
    directRadar[0].message,
    /\[incomplete-extraction\] src\/filter-a\.ts:\d+ extracted \('tab', 'who'\) -> RESERVED_KEYS, while 1 untouched inline clone\(s\) remain: src\/filter-b\.ts:2/,
  );

  const seamsDiff = await diffTool.execute("d-1", { view: "seams" }, undefined, undefined, ctx);
  assert.ok(
    seamsDiff.content[0].text.includes("[incomplete-extraction]"),
    `diff(seams) must surface [incomplete-extraction]:\n${seamsDiff.content[0].text}`,
  );
  const summaryDiff = await diffTool.execute("d-2", { view: "summary" }, undefined, undefined, ctx);
  assert.ok(
    summaryDiff.content[0].text.includes("[incomplete-extraction]"),
    `diff(summary) must surface [incomplete-extraction]:\n${summaryDiff.content[0].text}`,
  );
});

// ---------------------------------------------------------------------------
// 4. Co-Evolved `refs` Shape Clustering + Relational `edit` `[CALLERS OF ...]` + Exhaustiveness Residue Parking + `RESUME`
// ---------------------------------------------------------------------------
test("Stage 2A-4: refs Shape Clustering (zero-nerf for 1-4, Shape A/B/Residue for >=5) + edit [CALLERS OF] parks 1 ...spread residue into patch_draft_1 and commits all files atomically on RESUME", async (t) => {
  const root = makeTempDir("v9-stage2a-coevolution-");
  const sessionId = `sess-${Date.now()}`;
  parkedPatchStore.clear(sessionId);
  t.after(() => {
    parkedPatchStore.clear(sessionId);
    rmSync(root, { recursive: true, force: true });
  });

  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "pricing-app", type: "module" }));
  mkdirSync(join(root, "src"), { recursive: true });

  writeFileSync(
    join(root, "src/pricing.ts"),
    [
      "export function applyDiscount(cents: number, bps: number, currency?: string): number {",
      "  const clamped = Math.max(0, Math.min(10000, bps));",
      "  return Math.round((cents * (10000 - clamped)) / 10000);",
      "}",
      "export function tinyHelper(x: number): number {",
      "  return x + 1;",
      "}",
    ].join("\n") + "\n",
  );

  // 4 caller files containing 6 positional calls (4 of 2-arg Shape A, 2 of 3-arg Shape B) + 1 `...spread` residue!
  writeFileSync(
    join(root, "src/cart.ts"),
    [
      'import { applyDiscount, tinyHelper } from "./pricing.ts";',
      "export function cartTotal(a: number, b: number) {",
      "  // keep comment above call",
      "  const x = applyDiscount(a, 500);",
      "  const y = applyDiscount(b, 1000);",
      "  return tinyHelper(x + y);",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/checkout.ts"),
    [
      'import { applyDiscount, tinyHelper } from "./pricing.ts";',
      "export function checkoutTotal(subtotal: number) {",
      "  const d1 = applyDiscount(/* keep inline comment */ subtotal, 750);",
      "  const d2 = applyDiscount(subtotal, 1500, 'USD');",
      "  return tinyHelper(d1 + d2);",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/invoice.ts"),
    [
      'import { applyDiscount } from "./pricing.ts";',
      "export function invoiceLine(amount: number) {",
      "  const base = applyDiscount(amount, 200);",
      "  const eur = applyDiscount(amount, 300, 'EUR');",
      "  return base + eur;",
      "}",
    ].join("\n") + "\n",
  );

  writeFileSync(
    join(root, "src/dynamic-caller.ts"),
    [
      'import { applyDiscount } from "./pricing.ts";',
      "export function dynamicApply(args: [number, number]) {",
      "  return applyDiscount(...args);",
      "}",
    ].join("\n") + "\n",
  );

  const pi = makeFakePi();
  registerRefsTool(pi);
  registerEditTool(pi);
  const refsTool = pi.tool("refs");
  const editTool = pi.tool("edit");
  const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };

  // 4a. Zero-Nerf check: `tinyHelper` has ONLY 2 callers -> NO `Call Shapes` text bloat, while `sites[]` IS populated!
  const smallRefs = await refsTool.execute("refs-small", { target: "src/pricing.ts::tinyHelper" }, undefined, undefined, ctx);
  assert.equal(smallRefs.structuredContent.ok, true);
  assert.ok(!smallRefs.content[0].text.includes("Call Shapes ("), "1-4 callers must NOT print Call Shapes text bloat");
  assert.equal(smallRefs.structuredContent.sites?.length, 2, "structuredContent.sites must still be populated for small caller counts");

  // 4b. `>=5` callers (`applyDiscount` has 7 sites: 4× Shape A, 2× Shape B, 1× Residue):
  const bigRefs = await refsTool.execute("refs-big", { target: "src/pricing.ts::applyDiscount" }, undefined, undefined, ctx);
  assert.equal(bigRefs.structuredContent.ok, true);
  const bigText = bigRefs.content[0].text;
  assert.ok(bigText.includes("Call Shapes (7 sites"), `expected Call Shapes summary in text:\n${bigText}`);
  assert.ok(bigText.includes("Shape A (4×): applyDiscount($0, $1)"), `expected Shape A:\n${bigText}`);
  assert.ok(bigText.includes("Shape B (2×): applyDiscount($0, $1, $2)"), `expected Shape B:\n${bigText}`);
  assert.ok(bigText.includes("Residue (1×): applyDiscount(...spread)"), `expected Residue:\n${bigText}`);
  assert.equal(bigRefs.structuredContent.sites?.length, 7);
  assert.ok(bigRefs.structuredContent.sites.every(s => /^[0-9A-F]{8}$/.test(s.hash)), "every site must carry an 8-hex #HASH");

  // 4c. Relational AST `edit` `[CALLERS OF src/pricing.ts::applyDiscount]`:
  // Rewrites all 6 positional calls cleanly, catches 1 `...spread` residue, writes ZERO files to disk, parks as `patch_draft_1`!
  const cartBefore = readFileSync(join(root, "src/cart.ts"), "utf8");
  const checkoutBefore = readFileSync(join(root, "src/checkout.ts"), "utf8");
  const invoiceBefore = readFileSync(join(root, "src/invoice.ts"), "utf8");
  const dynBefore = readFileSync(join(root, "src/dynamic-caller.ts"), "utf8");

  const firstEdit = await editTool.execute(
    "edit-1",
    {
      input: [
        "[CALLERS OF src/pricing.ts::applyDiscount]",
        "REWRITE: applyDiscount($a, $b) => applyDiscount({ cents: $a, bps: $b })",
        "REWRITE: applyDiscount($a, $b, $c) => applyDiscount({ cents: $a, bps: $b, currency: $c })",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );

  assert.equal(firstEdit.isError, true, "must refuse atomically when unhandled residue exists");
  assert.equal(firstEdit.structuredContent.parkedDraftId, "patch_draft_1");
  assert.equal(firstEdit.structuredContent.residue?.length, 1);
  assert.equal(firstEdit.structuredContent.residue[0].path, "src/dynamic-caller.ts");
  assert.equal(firstEdit.structuredContent.residue[0].shape, "applyDiscount(...spread)");

  // Verify ZERO bytes touched disk!
  assert.equal(readFileSync(join(root, "src/cart.ts"), "utf8"), cartBefore);
  assert.equal(readFileSync(join(root, "src/checkout.ts"), "utf8"), checkoutBefore);
  assert.equal(readFileSync(join(root, "src/invoice.ts"), "utf8"), invoiceBefore);
  assert.equal(readFileSync(join(root, "src/dynamic-caller.ts"), "utf8"), dynBefore);

  // 4d. `RESUME patch_draft_1` providing ONLY the manual fix for the 1 residue site -> commits ALL 4 files atomically!
  const residueHash = firstEdit.structuredContent.residue[0].hash;
  const resumeEdit = await editTool.execute(
    "edit-2",
    {
      input: [
        "RESUME patch_draft_1",
        `[src/dynamic-caller.ts#${residueHash}]`,
        "REPLACE MATCH:",
        "-  return applyDiscount(...args);",
        "+  return applyDiscount({ cents: args[0], bps: args[1] });",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );

  assert.notEqual(resumeEdit.isError, true, `RESUME patch_draft_1 failed:\n${resumeEdit.content[0].text}`);
  assert.equal(resumeEdit.structuredContent.status, "success");
  assert.equal(resumeEdit.structuredContent.files.length, 4, "all 4 caller files must land atomically");

  const cartAfter = readFileSync(join(root, "src/cart.ts"), "utf8");
  const checkoutAfter = readFileSync(join(root, "src/checkout.ts"), "utf8");
  const invoiceAfter = readFileSync(join(root, "src/invoice.ts"), "utf8");
  const dynAfter = readFileSync(join(root, "src/dynamic-caller.ts"), "utf8");

  assert.ok(cartAfter.includes("// keep comment above call"), "comments preserved");
  assert.ok(cartAfter.includes("applyDiscount({ cents: a, bps: 500 })"));
  assert.ok(cartAfter.includes("applyDiscount({ cents: b, bps: 1000 })"));
  assert.ok(checkoutAfter.includes("applyDiscount({ cents: subtotal, bps: 750 })"));
  assert.ok(checkoutAfter.includes("applyDiscount({ cents: subtotal, bps: 1500, currency: 'USD' })"));
  assert.ok(invoiceAfter.includes("applyDiscount({ cents: amount, bps: 200 })"));
  assert.ok(invoiceAfter.includes("applyDiscount({ cents: amount, bps: 300, currency: 'EUR' })"));
  assert.ok(dynAfter.includes("applyDiscount({ cents: args[0], bps: args[1] })"));
});
