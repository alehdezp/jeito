import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { formatAffectedTestsHint, findAffectedTests } from "../src/core/affected-tests.ts";
import { probeTestInWorld, cleanupSessionWorlds } from "../src/core/world-engine.ts";
import { runDiffMutants } from "../src/core/diff-mutants.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { clearEdgesFooterShown } from "../src/core/edges-footer.ts";
import { registerReadTool, readParams } from "../src/tools/read.ts";
import { editParams } from "../src/tools/edit.ts";
import { registerRefsTool, refsParams } from "../src/tools/refs.ts";
import { registerGrepTool, grepParams, splitGrepParams } from "../src/tools/grep.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { graphSyncWithPiNav } from "../src/core/pi-nav-native.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@jeito.dev"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: root });
}

function gitCommitAll(root, msg) {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: root });
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
}

function textOf(res) {
  return (res?.content ?? []).filter(b => b.type === "text").map(b => b.text).join("\n");
}

test("1. Rust cross-file inherent impl `self.method()` + same-file prod caller resolution (0 false [0 prod callers])", async (t) => {
  const root = makeTempDir("wave-e1-rust-delta-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  initGitRepo(root);
  mkdirSync(join(root, "src", "handlers"), { recursive: true });
  writeFileSync(join(root, "Cargo.toml"), '[package]\nname = "delta-mini"\nversion = "0.1.0"\nedition = "2021"\n');
  writeFileSync(
    join(root, "src", "delta.rs"),
    [
      "pub struct StateMachine {",
      "    pub line: String,",
      "}",
      "impl StateMachine {",
      "    pub fn handle_line(&mut self) -> bool {",
      "        self.handle_submodule_short_line()",
      "    }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "handlers", "submodule.rs"),
    [
      "use crate::delta::StateMachine;",
      "impl StateMachine {",
      "    pub fn handle_submodule_short_line(&mut self) -> bool {",
      "        let _commit = get_submodule_short_commit(&self.line);",
      "        true",
      "    }",
      "}",
      "pub fn get_submodule_short_commit(line: &str) -> &str {",
      "    line",
      "}",
      "pub fn only_called_in_cfg_test() -> usize {",
      "    7",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "    #[test]",
      "    fn t_cfg() {",
      "        assert_eq!(only_called_in_cfg_test(), 7);",
      "    }",
      "}",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "initial delta-shaped crate");

  // Modify submodule.rs to touch both methods and the cfg(test)-only function
  writeFileSync(
    join(root, "src", "handlers", "submodule.rs"),
    [
      "use crate::delta::StateMachine;",
      "impl StateMachine {",
      "    pub fn handle_submodule_short_line(&mut self) -> bool {",
      "        let _commit = get_submodule_short_commit(&self.line);",
      "        !self.line.is_empty()",
      "    }",
      "}",
      "pub fn get_submodule_short_commit(line: &str) -> &str {",
      "    line.trim()",
      "}",
      "pub fn only_called_in_cfg_test() -> usize {",
      "    9",
      "}",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "    #[test]",
      "    fn t_cfg() {",
      "        assert_eq!(only_called_in_cfg_test(), 9);",
      "    }",
      "}",
      "",
    ].join("\n"),
  );

  const digest = await computeSeamDigest({ root });
  assert.equal(digest.ok, true, digest.error);
  const byName = new Map(digest.seams.exportedSurface.map(s => [s.symbol.split(/::|\./).pop(), s]));

  const handleSm = byName.get("handle_submodule_short_line");
  assert.ok(handleSm, `expected handle_submodule_short_line in exportedSurface: ${JSON.stringify(digest.seams.exportedSurface)}`);
  assert.ok(handleSm.prodCallers >= 1, `expected >=1 prod caller for cross-file inherent impl method, got: ${JSON.stringify(handleSm)}`);
  assert.equal(handleSm.unwiredInProd, false);

  const getCommit = byName.get("get_submodule_short_commit");
  assert.ok(getCommit, `expected get_submodule_short_commit in exportedSurface`);
  assert.ok(getCommit.prodCallers >= 1, `expected >=1 same-file prod caller for get_submodule_short_commit, got: ${JSON.stringify(getCommit)}`);
  assert.equal(getCommit.unwiredInProd, false);

  const cfgTestOnly = byName.get("only_called_in_cfg_test");
  assert.ok(cfgTestOnly, `expected only_called_in_cfg_test in exportedSurface`);
  assert.equal(cfgTestOnly.prodCallers, 0, `#[cfg(test)] caller must NOT count as prod: ${JSON.stringify(cfgTestOnly)}`);
  assert.ok(cfgTestOnly.testCallers >= 1, `#[cfg(test)] caller must count as test: ${JSON.stringify(cfgTestOnly)}`);

  // Optional live replay against real Wave-D 05-rust-delta artifact if present on this machine!
  const realDeltaWorkspace = "/private/tmp/jeito-frontier-2026-runs/waved-60adbe05/05-rust-delta-submodule-dirty-state/workspace";
  if (existsSync(join(realDeltaWorkspace, ".git"))) {
    await graphSyncWithPiNav({ root: realDeltaWorkspace, force: true, timeoutMs: 15_000 }).catch(() => undefined);
    const realDigest = await computeSeamDigest({ root: realDeltaWorkspace });
    assert.equal(realDigest.ok, true, realDigest.error);
    const realByName = new Map(realDigest.seams.exportedSurface.map(s => [s.symbol.split(/::|\./).pop(), s]));
    for (const sym of ["handle_submodule_short_line", "get_submodule_short_commit", "should_compute_syntax_highlighting"]) {
      const hit = realByName.get(sym);
      if (hit) {
        assert.ok(hit.prodCallers >= 1, `Real 05-rust-delta replay: ${sym} must have >=1 prod caller, got: ${JSON.stringify(hit)}`);
      }
    }
  }
});

test("2. Fused diff(seams) auto verify.claims on edited .md + diff-mutants skipped_slow_suite", async (t) => {
  const root = makeTempDir("wave-e1-seams-fused-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "src", "HostedCart.tsx"), "export function HostedCart() { return null; }\n");
  writeFileSync(join(root, "docs", "guide.md"), "# Guide\n\nSee `src/HostedCart.tsx`.\n");
  gitCommitAll(root, "baseline");

  writeFileSync(join(root, "docs", "guide.md"), "# Guide\n\nSee `src/HostedCart.tsx` and `src/nonexistent-ghost-file.ts`.\n");

  const digest = await computeSeamDigest({ root });
  assert.equal(digest.ok, true, digest.error);
  const kinds = new Set(digest.seams.alerts.map(a => a.kind));
  assert.ok(kinds.has("doc-claim-broken"), `expected auto verify.claims doc-claim-broken alert in seams: ${JSON.stringify(digest.seams.alerts)}`);
  // 2e. diff-mutants: baseline timeout must return `skipped_slow_suite` (NEVER `baseline_failing`!)
  const mutRoot = makeTempDir("wave-e1-mut-timeout-");
  t.after(() => rmSync(mutRoot, { recursive: true, force: true }));
  initGitRepo(mutRoot);
  writeFileSync(join(mutRoot, "math.mjs"), "export function ok(x) { return x > 0; }\n");
  gitCommitAll(mutRoot, "init math");
  writeFileSync(join(mutRoot, "math.mjs"), "export function ok(x) { return x >= 1; }\n");
  const mutRes = await runDiffMutants({
    cwd: mutRoot,
    testCmd: 'node -e "setTimeout(() => {}, 5000)"',
    timeoutMs: 600,
    sessionId: "e1-mut-timeout",
  });
  assert.equal(mutRes.status, "skipped_slow_suite", `timed-out baseline must return skipped_slow_suite, got: ${JSON.stringify(mutRes)}`);
  assert.equal(mutRes.timedOut, true);
  assert.doesNotMatch(mutRes.text, /baseline_failing/i);
});

test("3. Pre-disk Python IndentationError atomic refusal (0 __pycache__) + Boundary-Eat Pinpointing + monorepo [Scoped check]", async (t) => {
  const root = makeTempDir("wave-e1-edit-gates-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 3a. Python IndentationError refused atomically before disk write with 0 __pycache__
  const pyPath = join(root, "calc.py");
  const pyOrig = "def add(a, b):\n    return a + b\n";
  writeFileSync(pyPath, pyOrig);
  const pyHash = computeTag(pyOrig);

  const pyRes = await applyPatch({
    cwd: root,
    patch: `[calc.py#${pyHash}]\nREPLACE 2:\n+  return a + b\n+    bad = 1\n`,
  });
  assert.equal(pyRes.details.status, "error", `expected Python IndentationError refusal, got: ${pyRes.text}`);
  assert.match(pyRes.text, /IndentationError|syntax_regression_refused/);
  assert.equal(readFileSync(pyPath, "utf8"), pyOrig, "disk must remain untouched on Python syntax refusal");
  assert.equal(computeTag(readFileSync(pyPath, "utf8")), pyHash, "#HASH must remain untouched");
  assert.equal(existsSync(join(root, "__pycache__")), false, "0 __pycache__ artifacts may be created");

  // 3b. Boundary-Eat Pinpointing when REPLACE N..M clips structural opening boundary `export function box(...) {`
  const tsPath = join(root, "box.ts");
  const tsOrig = "export function box(n: number): number {\n  const x = n + 1;\n  return x;\n}\n";
  writeFileSync(tsPath, tsOrig);
  const tsHash = computeTag(tsOrig);

  const tsRes = await applyPatch({
    cwd: root,
    patch: `[box.ts#${tsHash}]\nREPLACE 1..2:\n+  const x = n * 2;\n`,
  });
  assert.equal(tsRes.details.status, "error", `expected opening-boundary syntax refusal, got: ${tsRes.text}`);
  assert.match(tsRes.text, /Boundary-eat hint.*L1/i, `expected Boundary-eat hint pinpointing L1, got:\n${tsRes.text}`);
  assert.equal(readFileSync(tsPath, "utf8"), tsOrig, "disk must remain untouched");
  // 3c. Monorepo [Scoped check: lsp_validate({ paths: [...] })] emitted even when tier1.length === 0
  const mono = makeTempDir("wave-e1-mono-");
  t.after(() => rmSync(mono, { recursive: true, force: true }));
  writeFileSync(join(mono, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  mkdirSync(join(mono, "packages", "react-components", "src"), { recursive: true });
  writeFileSync(
    join(mono, "packages", "react-components", "package.json"),
    JSON.stringify({ name: "@acme/react-components", devDependencies: { vitest: "^2.0.0" } }),
  );
  writeFileSync(join(mono, "packages", "react-components", "tsconfig.json"), "{}");
  const compPath = join(mono, "packages", "react-components", "src", "Widget.tsx");
  writeFileSync(compPath, "export const Widget = () => null;\n");

  const aff = await findAffectedTests({
    cwd: mono,
    targets: [{ path: "packages/react-components/src/Widget.tsx", ranges: [[1, 1]] }],
    syncIfCold: false,
  });
  assert.equal(aff.tier1.length, 0);
  const hint = formatAffectedTestsHint(aff, mono, [{ path: "packages/react-components/src/Widget.tsx" }]);
  assert.ok(hint, "expected scoped check hint even when tier1.length === 0");
  assert.match(hint, /\[Scoped check: lsp_validate\(\{ paths: \["packages\/react-components\/src\/Widget\.tsx"\] \}\)\]/);
});

test("4. Shallow-CoW world.probeTest runs TS test + Python editable .pth baseDiff:true in <3s with 0 git status dirt", async (t) => {
  t.after(() => cleanupSessionWorlds("e1-probe-sess"));

  // 4a. JS/TS probeTest with baseDiff: true (HEAD: FAIL -> WORKTREE: PASS) + 0 git dirt
  const jsRepo = makeTempDir("wave-e1-probe-js-");
  t.after(() => rmSync(jsRepo, { recursive: true, force: true }));
  initGitRepo(jsRepo);
  mkdirSync(join(jsRepo, "src"), { recursive: true });
  writeFileSync(join(jsRepo, "package.json"), JSON.stringify({ name: "probe-js", type: "module" }));
  writeFileSync(join(jsRepo, "src", "price.mjs"), "export function discounted(p) { return p; }\n");
  gitCommitAll(jsRepo, "buggy HEAD");

  // Fix in worktree
  writeFileSync(join(jsRepo, "src", "price.mjs"), "export function discounted(p) { return p * 0.9; }\n");

  const t0 = performance.now();
  const jsRes = await probeTestInWorld({
    cwd: jsRepo,
    near: "src/price.mjs",
    baseDiff: true,
    sessionId: "e1-probe-sess",
    code: [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { discounted } from './price.mjs';",
      "test('applies 10% discount', () => { assert.equal(discounted(100), 90); });",
      "",
    ].join("\n"),
  });
  const jsElapsed = performance.now() - t0;
  assert.equal(jsRes.ok, true, jsRes.text);
  assert.equal(jsRes.verdict, "fail_before_fix", jsRes.text);
  assert.equal(jsRes.discriminating, true, jsRes.text);
  assert.equal(jsRes.head?.passed, false, "HEAD must fail before fix");
  assert.equal(jsRes.worktree?.passed, true, "worktree must pass after fix");
  assert.ok(jsElapsed < 3_000, `expected <3s wall time, took ${jsElapsed.toFixed(0)}ms`);

  const jsGitDirty = execFileSync("git", ["status", "--porcelain"], { cwd: jsRepo, encoding: "utf8" }).trim();
  assert.equal(jsGitDirty, "M src/price.mjs", `world.probeTest must leave 0 probe files in source checkout: ${jsGitDirty}`);

  // 4b. Python editable .pth isolation (`sitecustomize.py` rewrites sourceCanon -> worldReal so baseDiff:true sees HEAD vs worktree!)
  let hasPytest = false;
  try {
    execFileSync("python3", ["-m", "pytest", "--version"], { stdio: "ignore", timeout: 2_000 });
    hasPytest = true;
  } catch {}
  if (hasPytest) {
    const pyRepo = makeTempDir("wave-e1-probe-py-");
    t.after(() => rmSync(pyRepo, { recursive: true, force: true }));
    initGitRepo(pyRepo);
    mkdirSync(join(pyRepo, "src", "mypkg"), { recursive: true });
    writeFileSync(join(pyRepo, "pyproject.toml"), '[project]\nname = "mypkg"\nversion = "0.1.0"\n');
    writeFileSync(join(pyRepo, "src", "mypkg", "__init__.py"), "def window_sum(xs):\n    return sum(xs) - 1\n");
    gitCommitAll(pyRepo, "buggy py HEAD");

    // Fix in worktree
    writeFileSync(join(pyRepo, "src", "mypkg", "__init__.py"), "def window_sum(xs):\n    return sum(xs)\n");

    const pyT0 = performance.now();
    const pyRes = await probeTestInWorld({
      cwd: pyRepo,
      near: "src/mypkg/__init__.py",
      baseDiff: true,
      sessionId: "e1-probe-sess",
      code: [
        "import os",
        "from mypkg import window_sum",
        "import mypkg",
        "def test_window_sum_isolated():",
        "    # Verify editable import resolves inside world, never leaking to sourceCanon!",
        "    assert os.environ['JEITO_WORLD_ROOT'] in os.path.realpath(mypkg.__file__)",
        "    assert window_sum([1, 2, 3]) == 6",
        "",
      ].join("\n"),
    });
    const pyElapsed = performance.now() - pyT0;
    assert.equal(pyRes.ok, true, pyRes.text);
    assert.equal(pyRes.verdict, "fail_before_fix", pyRes.text);
    assert.equal(pyRes.discriminating, true, pyRes.text);
    assert.ok(pyElapsed < 3_000, `expected Python probeTest <3s, took ${pyElapsed.toFixed(0)}ms`);

    const pyGitDirty = execFileSync("git", ["status", "--porcelain"], { cwd: pyRepo, encoding: "utf8" }).trim();
    assert.equal(pyGitDirty, "M src/mypkg/__init__.py", `Python probeTest must leave 0 dirt: ${pyGitDirty}`);
  }
});

test("5. Schema-Slim Parser-Tolerant + Neutral Boundary Inventory (never 'safe to delete') + non-hashed frames + docs_search ambient [CONFLICT]/[SUPERSEDED BY]", async (t) => {
  // 5a. Schema-slim assertions
  assert.deepEqual(Object.keys(readParams.properties).sort(), ["cwd", "full", "path", "paths", "redactSecrets"]);
  assert.deepEqual(Object.keys(editParams.properties).sort(), ["cwd", "input", "verify"]);

  const root = makeTempDir("wave-e1-boundary-docs-");
  t.after(() => {
    clearEdgesFooterShown();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, ".pi", "navigation", "frames", "sess1"), { recursive: true });

  writeFileSync(
    join(root, "src", "Cart.tsx"),
    [
      "import { useContext } from 'react';",
      "export function Cart() {",
      "  const { persistKey } = useContext(OrderStorageContext);",
      "  const val = localStorage.getItem(persistKey);",
      "  const t = setTimeout(() => {}, 300);",
      "  t.unref?.();",
      "  return val;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "Cart.spec.tsx"),
    "export const v = <OrderStorageContext.Provider value={{ persistKey: 'p', getLocalOrder: vi.fn() }} />;\n",
  );
  writeFileSync(
    join(root, ".pi", "navigation", "frames", "sess1", "sa-carbon.md"),
    "# Report\n\n## Findings\n\nDetail line.\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi);
  registerRefsTool(pi);
  registerDocsSearchTool(pi);
  const readTool = pi.tools.get("read");
  const refsTool = pi.tools.get("refs");
  const docsTool = pi.tools.get("docs_search");

  // 5b. read("file::Sym") emits Neutral Boundary Inventory and NEVER emits "safe to delete"
  const symRead = await readTool.execute("e1-r1", { path: "src/Cart.tsx::Cart" }, undefined, undefined, { cwd: root });
  const symText = textOf(symRead);
  assert.match(symText, /\[Boundary:.*ctx: OrderStorageContext\.\{persistKey\}.*effects:.*localStorage.*timer\.unref/);
  assert.match(symText, /\[Test mocks:.*getLocalOrder=vi\.fn\(\)/);
  assert.doesNotMatch(symText, /safe to delete|safe to collapse/i);
  assert.doesNotMatch(symText, /\[ADR\]/);

  // 5c. Parser-tolerant: legacy `connect: true` still works even though removed from advertised schema
  const legacyConnect = await readTool.execute("e1-r2", { path: "src/Cart.tsx", connect: true }, undefined, undefined, { cwd: root });
  assert.equal(legacyConnect.isError, undefined);

  // 5d. `/.pi/navigation/frames/` is read-only non-hashed AND supports Markdown ::section#2 slicing
  const frameRead = await readTool.execute("e1-r3", { path: ".pi/navigation/frames/sess1/sa-carbon.md::report/findings#2" }, undefined, undefined, { cwd: root });
  const frameText = textOf(frameRead);
  assert.match(frameText, /Detail line\./);
  assert.doesNotMatch(frameText, /sa-carbon\.md#[0-9A-F]{6,}/, "frames files must NOT mint edit #HASH");

  // 5e. default refs emits neutral boundary inventory without "safe to delete"
  const refsRes = await refsTool.execute("e1-refs1", { target: "src/Cart.tsx:Cart" }, undefined, undefined, { cwd: root });
  const refsText = textOf(refsRes);
  assert.match(refsText, /\[Boundary:.*OrderStorageContext/);
  assert.doesNotMatch(refsText, /safe to delete|safe to collapse/i);

  // 5f. docs_search emits ambient [CONFLICT] and [SUPERSEDED BY] markers without requiring view:"claims"
  writeFileSync(
    join(root, "docs", "policy-a.md"),
    "---\ntitle: Policy A\n---\n# Retry Policy\n\nmax_retries is 3 attempts for all gateway calls.\n",
  );
  writeFileSync(
    join(root, "docs", "policy-b.md"),
    "---\ntitle: Policy B\n---\n# Retry Policy\n\nmax_retries is 9 attempts for all gateway calls.\n",
  );
  writeFileSync(
    join(root, "docs", "old-policy.md"),
    "---\ntitle: Old Retry Policy\nsuperseded_by: docs/policy-a.md\n---\n# Old Retry Policy\n\nmax_retries is 1 attempts.\n",
  );
  await syncQmdDocs({ root, projectRoot: root, repo: "local/e1-conflicts", semanticProvider: "lexical" });
  const dsRes = await docsTool.execute("e1-ds1", { query: "max_retries attempts gateway" }, undefined, undefined, { cwd: root });
  const dsText = textOf(dsRes);
  assert.match(dsText, /\[CONFLICT\]/, `expected ambient [CONFLICT] marker in docs_search:\n${dsText}`);
  assert.match(dsText, /\[SUPERSEDED BY docs\/policy-a\.md\]/, `expected ambient [SUPERSEDED BY] marker in docs_search:\n${dsText}`);
});

test("6. Multiplayer Safe-Edit Guard (JEITO_STRICT_EXTERNAL_HASH=1) refuses silent line_remap/three_way on external disk drift while preserving solo line_remap & in-session recovery + slim grep/refs schemas", async (t) => {
  const prevStrict = process.env.JEITO_STRICT_EXTERNAL_HASH;
  const root = makeTempDir("wave-e1-multiplayer-hash-");
  t.after(() => {
    if (prevStrict === undefined) delete process.env.JEITO_STRICT_EXTERNAL_HASH;
    else process.env.JEITO_STRICT_EXTERNAL_HASH = prevStrict;
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  // 6a. Schema-slim verification for grep & refs + runtime parser tolerance for `expect`
  assert.equal(Object.hasOwn(splitGrepParams.properties, "expect"), false, "splitGrepParams must not advertise expect");
  assert.equal(Object.hasOwn(grepParams.properties, "expect"), false, "grepParams must not advertise expect");
  assert.equal(Object.hasOwn(refsParams.properties, "expect"), false, "refsParams must not advertise expect");

  const pi = makeFakePi();
  registerGrepTool(pi, { splitRefs: true });
  registerRefsTool(pi);
  const grepTool = pi.tools.get("grep");
  const refsTool = pi.tools.get("refs");

  const samplePath = join(root, "billing.ts");
  const initialText = [
    "export const taxRate = 0.08;",
    "export const currency = 'USD';",
    "export const region = 'US';",
    "export const tier = 'pro';",
    "export function computeTotal(price: number): number {",
    "  return price * 1.08;",
    "}",
    "export const footer = 'ok';",
    "",
  ].join("\n");
  writeFileSync(samplePath, initialText);

  // Prepare + execute with legacy `expect` must still succeed under additionalProperties:false
  const prepGrep = grepTool.prepareArguments({ pattern: "computeTotal", expect: "1 matches" });
  assert.equal(Object.hasOwn(prepGrep, "expect"), false, "prepareArguments must strip expect from enumerable keys");
  const grepRes = await grepTool.execute("e1-grep-expect", prepGrep, undefined, undefined, { cwd: root });
  assert.match(textOf(grepRes), /^\[Expectation CONFIRMED:/);

  const prepRefs = refsTool.prepareArguments({ target: "billing.ts:computeTotal", expect: "0 callers" });
  assert.equal(Object.hasOwn(prepRefs, "expect"), false, "refs prepareArguments must strip expect from enumerable keys");
  const refsRes = await refsTool.execute("e1-refs-expect", prepRefs, undefined, undefined, { cwd: root });
  assert.match(textOf(refsRes), /^\[Expectation CONFIRMED:/);

  // 6b. Record initial snapshot (as read() would), then simulate external collaborator drift
  //     that shifts target line 6 (`return price * 1.08;`) down by +1 AND edits line 3 (within 3-line context)
  //     so solo mode specifically exercises `line_remap` (not just `three_way`).
  snapshots.clear();
  const oldHash = computeTag(initialText);
  snapshots.record(samplePath, initialText);

  const externalDriftText = [
    "// Collaborator B updated tax rules",
    "export const taxRate = 0.10;",
    "export const currency = 'EUR';",
    "export const region = 'EU';",
    "export const tier = 'pro';",
    "export function computeTotal(price: number): number {",
    "  return price * 1.08;",
    "}",
    "export const footer = 'ok';",
    "",
  ].join("\n");
  writeFileSync(samplePath, externalDriftText);
  const currentHash = computeTag(externalDriftText);

  const stalePatch = `[billing.ts#${oldHash}]\nREPLACE 6:\n+  return price * 1.15;\n`;

  // Under JEITO_STRICT_EXTERNAL_HASH=1: MUST refuse silent line_remap on external disk drift
  process.env.JEITO_STRICT_EXTERNAL_HASH = "1";
  const strictRes = await applyPatch({ cwd: root, patch: stalePatch });
  assert.equal(strictRes.details.status, "error", `expected strict-hash refusal, got:\n${strictRes.text}`);
  assert.equal(strictRes.details.files[0].status, "failed");
  assert.match(strictRes.text, /stale_hash/);
  assert.match(strictRes.text, new RegExp(`\\[billing\\.ts#${currentHash}\\]`), `expected fresh [billing.ts#${currentHash}], got:\n${strictRes.text}`);
  assert.match(strictRes.text, /\[external edit detected under multiplayer strict-hash mode\]/, `expected multiplayer strict-hash note:\n${strictRes.text}`);
  assert.match(strictRes.text, /external changes at L1\.\.4/, `expected external changed line range L1..4:\n${strictRes.text}`);
  assert.match(strictRes.text, /7:\s*return price \* 1\.08;/, `expected numbered target context window:\n${strictRes.text}`);
  assert.equal(readFileSync(samplePath, "utf8"), externalDriftText, "disk must remain untouched on strict external-hash refusal");

  // Under JEITO_STRICT_EXTERNAL_HASH=1 with three_way-eligible external drift (far from target): ALSO refused!
  const farPath = join(root, "far.ts");
  const farInitial = Array.from({ length: 12 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(farPath, farInitial);
  const farOldHash = computeTag(farInitial);
  snapshots.record(farPath, farInitial);
  const farDrifted = "// external header 1\n// external header 2\n" + farInitial;
  writeFileSync(farPath, farDrifted);
  const farCurHash = computeTag(farDrifted);
  const farStrict = await applyPatch({ cwd: root, patch: `[far.ts#${farOldHash}]\nREPLACE 11:\n+export const line11 = 999;\n` });
  assert.equal(farStrict.details.status, "error", `expected strict-hash refusal for three_way external drift, got:\n${farStrict.text}`);
  assert.match(farStrict.text, new RegExp(`\\[far\\.ts#${farCurHash}\\]`));
  assert.match(farStrict.text, /\[external edit detected under multiplayer strict-hash mode\]/);
  assert.match(farStrict.text, /external changes at L1\.\.2/);
  assert.equal(readFileSync(farPath, "utf8"), farDrifted);

  // Under JEITO_STRICT_EXTERNAL_HASH=1 with IN-SESSION drift (not external): recovery MUST still work!
  const seqPath = join(root, "seq.ts");
  const seqInitial = Array.from({ length: 10 }, (_, i) => `export const s${i + 1} = ${i + 1};`).join("\n") + "\n";
  writeFileSync(seqPath, seqInitial);
  const seqHash1 = computeTag(seqInitial);
  snapshots.record(seqPath, seqInitial);
  const seqFirst = await applyPatch({ cwd: root, patch: `[seq.ts#${seqHash1}]\nINSERT BEFORE 1:\n+// local session header\n` });
  assert.equal(seqFirst.details.status, "success", seqFirst.text);
  const seqSecond = await applyPatch({ cwd: root, patch: `[seq.ts#${seqHash1}]\nREPLACE 9:\n+export const s9 = 900;\n` });
  assert.equal(seqSecond.details.status, "success", `in-session stale hash must still recover under strict external mode:\n${seqSecond.text}`);
  assert.match(readFileSync(seqPath, "utf8"), /export const s9 = 900;/);

  // Under normal solo mode (unset): MUST preserve silent line_remap on the exact same external drift!
  delete process.env.JEITO_STRICT_EXTERNAL_HASH;
  const soloRes = await applyPatch({ cwd: root, patch: stalePatch });
  assert.equal(soloRes.details.status, "success", `expected solo line_remap to succeed, got:\n${soloRes.text}`);
  assert.match(soloRes.text, /unchanged-line remapping/, `expected line_remap recovery warning:\n${soloRes.text}`);
  const soloDisk = readFileSync(samplePath, "utf8");
  assert.match(soloDisk, /Collaborator B updated tax rules/);
  assert.match(soloDisk, /return price \* 1\.15;/);
});

test("7. [BLOCKER-4] Rust String::new()/buf.len()/Self::new() never pollute Config::new/Config::len & out-of-line #[cfg(test)] mod classifies as test while self.handle_submodule_short_line() still resolves", async (t) => {
  const root = makeTempDir("wave-e1-blocker4-rust-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  initGitRepo(root);
  mkdirSync(join(root, "src", "prop_dir"), { recursive: true });
  mkdirSync(join(root, "src", "handlers"), { recursive: true });
  writeFileSync(join(root, "Cargo.toml"), '[package]\nname = "b4-mini"\nversion = "0.1.0"\nedition = "2021"\n');
  writeFileSync(
    join(root, "src", "lib.rs"),
    [
      "pub mod config;",
      "pub mod worker;",
      "pub mod other;",
      "pub mod delta;",
      "pub mod handlers;",
      "#[cfg(test)]",
      "mod prop_harness;",
      "#[cfg(test)]",
      "mod prop_dir;",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "config.rs"),
    [
      "pub struct Config { items: Vec<String> }",
      "impl Config {",
      "    pub fn new() -> Self { Self { items: Vec::new() } }",
      "    pub fn len(&self) -> usize { self.items.len() }",
      "    pub fn only_prop_tested(&self) -> usize { self.items.len() + 1 }",
      "    pub fn only_dir_prop_tested(&self) -> usize { self.items.len() + 2 }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "worker.rs"),
    [
      "pub fn build_payload() -> usize {",
      "    let s = String::new();",
      "    let v: Vec<u8> = Vec::new();",
      "    let _m: std::collections::HashMap<String, usize> = std::collections::HashMap::new();",
      "    let buf = s;",
      "    buf.len() + v.len()",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "other.rs"),
    [
      "pub struct Other;",
      "impl Other {",
      "    pub fn make() -> Self { Self::new() }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "prop_harness.rs"),
    [
      "use crate::config::Config;",
      "pub fn run_prop() {",
      "    let cfg = Config::new();",
      "    let _ = cfg.only_prop_tested();",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "prop_dir", "mod.rs"),
    [
      "use crate::config::Config;",
      "pub fn run_dir_prop() {",
      "    let cfg = Config::new();",
      "    let _ = cfg.only_dir_prop_tested();",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "delta.rs"),
    [
      "pub struct StateMachine { pub line: String }",
      "impl StateMachine {",
      "    pub fn handle_line(&mut self) -> bool { self.handle_submodule_short_line() }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "handlers", "submodule.rs"),
    [
      "use crate::delta::StateMachine;",
      "impl StateMachine {",
      "    pub fn handle_submodule_short_line(&mut self) -> bool { !self.line.is_empty() }",
      "}",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "baseline blocker4");

  // Touch src/config.rs and src/handlers/submodule.rs
  writeFileSync(
    join(root, "src", "config.rs"),
    [
      "pub struct Config { items: Vec<String> }",
      "impl Config {",
      "    pub fn new() -> Self { Self { items: Vec::with_capacity(4) } }",
      "    pub fn len(&self) -> usize { self.items.len() + 0 }",
      "    pub fn only_prop_tested(&self) -> usize { self.items.len() + 10 }",
      "    pub fn only_dir_prop_tested(&self) -> usize { self.items.len() + 20 }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "handlers", "submodule.rs"),
    [
      "use crate::delta::StateMachine;",
      "impl StateMachine {",
      "    pub fn handle_submodule_short_line(&mut self) -> bool { !self.line.trim().is_empty() }",
      "}",
      "",
    ].join("\n"),
  );
  const syncRes = await graphSyncWithPiNav({ root, force: true, timeoutMs: 15_000 });
  assert.equal(syncRes?.ok, true, `expected pi-nav graphSync ok, got: ${JSON.stringify(syncRes)}`);
  const digest = await computeSeamDigest({ root });
  assert.equal(digest.ok, true, digest.error);
  const byName = new Map(digest.seams.exportedSurface.map(s => [s.symbol.split(/::|\./).pop(), s]));

  const cfgNew = byName.get("new");
  assert.ok(cfgNew, `expected Config::new in exportedSurface: ${JSON.stringify(digest.seams.exportedSurface)}`);
  assert.equal(cfgNew.symbol, "Config::new", `expected native pi-nav Config::new (not TS fallback), got: ${JSON.stringify(cfgNew)}`);
  assert.equal(cfgNew.prodCallers, 0, `String::new()/Vec::new()/HashMap::new()/Other::Self::new() must NOT pollute Config::new: ${JSON.stringify(cfgNew)}`);
  assert.ok(cfgNew.testCallers >= 2, `out-of-line #[cfg(test)] mod prop_harness & prop_dir must count as test callers: ${JSON.stringify(cfgNew)}`);

  const cfgLen = byName.get("len");
  assert.ok(cfgLen, `expected Config::len in exportedSurface`);
  assert.equal(cfgLen.prodCallers, 0, `buf.len()/v.len() must NOT pollute Config::len: ${JSON.stringify(cfgLen)}`);

  const propOnly = byName.get("only_prop_tested");
  assert.ok(propOnly, `expected only_prop_tested in exportedSurface`);
  assert.equal(propOnly.prodCallers, 0, `src/prop_harness.rs must NOT count as prod: ${JSON.stringify(propOnly)}`);
  assert.ok(propOnly.testCallers >= 1, `src/prop_harness.rs must count as test: ${JSON.stringify(propOnly)}`);

  const dirPropOnly = byName.get("only_dir_prop_tested");
  assert.ok(dirPropOnly, `expected only_dir_prop_tested in exportedSurface`);
  assert.equal(dirPropOnly.prodCallers, 0, `src/prop_dir/mod.rs must NOT count as prod: ${JSON.stringify(dirPropOnly)}`);
  assert.ok(dirPropOnly.testCallers >= 1, `src/prop_dir/mod.rs must count as test: ${JSON.stringify(dirPropOnly)}`);

  const handleSm = byName.get("handle_submodule_short_line");
  assert.ok(handleSm, `expected handle_submodule_short_line in exportedSurface`);
  assert.ok(handleSm.prodCallers >= 1, `self.handle_submodule_short_line() must STILL resolve as prod caller: ${JSON.stringify(handleSm)}`);
});

test("8. [BLOCKER-3b & 3c] Hoisted root node_modules/@mono/lib symlink & Python PEP 660 _editable_mypkg.MAPPING both isolate headWorld cleanly (0 leak to sourceCanon)", async (t) => {
  t.after(() => cleanupSessionWorlds("e1-b3-sess"));

  // 8a. [BLOCKER-3b] Hoisted root `node_modules/@mono/lib -> ../../packages/lib` with ONLY 1 package edited!
  const mono = makeTempDir("wave-e1-b3b-mono-");
  t.after(() => rmSync(mono, { recursive: true, force: true }));
  initGitRepo(mono);
  mkdirSync(join(mono, "packages", "lib"), { recursive: true });
  mkdirSync(join(mono, "packages", "app"), { recursive: true });
  mkdirSync(join(mono, "node_modules", "@mono"), { recursive: true });
  writeFileSync(join(mono, "package.json"), JSON.stringify({ name: "mono-root", private: true, workspaces: ["packages/*"] }));
  writeFileSync(join(mono, "packages", "lib", "package.json"), JSON.stringify({ name: "@mono/lib", type: "module", main: "./index.mjs" }));
  writeFileSync(join(mono, "packages", "lib", "index.mjs"), "export function computeTax(x) { return x; }\n");
  writeFileSync(join(mono, "packages", "app", "package.json"), JSON.stringify({ name: "@mono/app", type: "module" }));
  writeFileSync(join(mono, "packages", "app", "index.mjs"), "import { computeTax } from '@mono/lib';\nexport const run = computeTax;\n");
  symlinkSync("../../packages/lib", join(mono, "node_modules", "@mono", "lib"), "dir");
  gitCommitAll(mono, "buggy hoisted monorepo HEAD");

  // Edit ONLY 1 package (`packages/lib/index.mjs`) in worktree
  writeFileSync(join(mono, "packages", "lib", "index.mjs"), "export function computeTax(x) { return x * 1.1; }\n");

  const monoRes = await probeTestInWorld({
    cwd: mono,
    near: "packages/app/index.mjs",
    baseDiff: true,
    sessionId: "e1-b3-sess",
    code: [
      "import assert from 'node:assert/strict';",
      "import { createRequire } from 'node:module';",
      "import { realpathSync } from 'node:fs';",
      "import test from 'node:test';",
      "import { computeTax } from '@mono/lib';",
      "const req = createRequire(import.meta.url);",
      "test('hoisted @mono/lib resolves inside world sandbox, never sourceCanon', () => {",
      "  const resolved = realpathSync(req.resolve('@mono/lib'));",
      "  assert.ok(resolved.startsWith(realpathSync(process.env.JEITO_WORLD_ROOT)), `leaked outside world: ${resolved}`);",
      "  assert.equal(Math.round(computeTax(100)), 110);",
      "});",
      "",
    ].join("\n"),
  });
  assert.equal(monoRes.ok, true, monoRes.text);
  assert.equal(monoRes.verdict, "fail_before_fix", `hoisted root workspace symlink must isolate headWorld:\n${monoRes.text}\nHEAD:\n${monoRes.head?.output}`);
  assert.equal(monoRes.discriminating, true, monoRes.text);
  assert.equal(monoRes.head?.passed, false, "headWorld must fail on buggy HEAD packages/lib");
  assert.equal(monoRes.worktree?.passed, true, "worktreeWorld must pass on fixed packages/lib");

  // 8b. [BLOCKER-3c] Python PEP 660 `_editable_mypkg.MAPPING` (module-level dict on finder's `__module__`, NOT `finder._mapping`, outside `src/`!)
  let hasPytest = false;
  try {
    execFileSync("python3", ["-m", "pytest", "--version"], { stdio: "ignore", timeout: 2_000 });
    hasPytest = true;
  } catch {}
  if (hasPytest) {
    const pyRepo = makeTempDir("wave-e1-b3c-pep660-");
    t.after(() => rmSync(pyRepo, { recursive: true, force: true }));
    initGitRepo(pyRepo);
    mkdirSync(join(pyRepo, "custom_libs", "mypkg"), { recursive: true });
    mkdirSync(join(pyRepo, "editable_site"), { recursive: true });
    writeFileSync(join(pyRepo, "pyproject.toml"), '[project]\nname = "mypkg"\nversion = "0.1.0"\n');
    writeFileSync(join(pyRepo, "custom_libs", "mypkg", "__init__.py"), "def scale(x):\n    return x\n");
    // Simulate setuptools PEP 660 `_EditableFinder` class whose `MAPPING` lives at module level in `_editable_mypkg`
    writeFileSync(
      join(pyRepo, "editable_site", "_editable_mypkg.py"),
      [
        "import importlib.util, sys",
        `MAPPING = {'mypkg': ${JSON.stringify(join(pyRepo, "custom_libs", "mypkg", "__init__.py"))}}`,
        "class _EditableFinder:",
        "    @classmethod",
        "    def find_spec(cls, fullname, path=None, target=None):",
        "        if fullname in MAPPING:",
        "            return importlib.util.spec_from_file_location(fullname, MAPPING[fullname])",
        "        return None",
        "def install():",
        "    if _EditableFinder not in sys.meta_path:",
        "        sys.meta_path.append(_EditableFinder)",
        "",
      ].join("\n"),
    );
    gitCommitAll(pyRepo, "buggy PEP 660 HEAD");

    // Fix in worktree
    writeFileSync(join(pyRepo, "custom_libs", "mypkg", "__init__.py"), "def scale(x):\n    return x * 2\n");

    const pyRes = await probeTestInWorld({
      cwd: pyRepo,
      near: "custom_libs/mypkg/__init__.py",
      baseDiff: true,
      sessionId: "e1-b3-sess",
      code: [
        "import os, sys",
        "sys.path.append(os.path.join(os.environ['JEITO_WORLD_ROOT'], 'editable_site'))",
        "import _editable_mypkg",
        "_editable_mypkg.install()",
        "import mypkg",
        "def test_pep660_mapping_isolated():",
        "    wld = os.path.realpath(os.environ['JEITO_WORLD_ROOT'])",
        "    pkg_file = os.path.realpath(mypkg.__file__)",
        "    assert pkg_file.startswith(wld + os.sep), f'leaked to sourceCanon: {pkg_file}'",
        "    assert mypkg.scale(5) == 10",
        "",
      ].join("\n"),
    });
    assert.equal(pyRes.ok, true, `${pyRes.text}\nWORKTREE:\n${pyRes.worktree?.output}`);
    assert.equal(pyRes.verdict, "fail_before_fix", `PEP 660 MAPPING must isolate headWorld:\n${pyRes.text}\nHEAD:\n${pyRes.head?.output}`);
    assert.equal(pyRes.discriminating, true, pyRes.text);
    assert.equal(pyRes.head?.passed, false, "headWorld must fail on buggy HEAD mypkg");
    assert.equal(pyRes.worktree?.passed, true, "worktreeWorld must pass on fixed mypkg");
  }
});

test("10. Python 3.10+ match/case passes pre-disk syntax validation while bad indentation still refuses atomically", async (t) => {
  const root = makeTempDir("wave-e1-py310-match-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const pyPath = join(root, "router.py");
  const orig = "def route(cmd):\n    return cmd\n";
  writeFileSync(pyPath, orig);
  const hash = computeTag(orig);

  const matchPatch = [
    `[router.py#${hash}]`,
    "REPLACE 2:",
    "+    match cmd:",
    "+        case 'start':",
    "+            return 1",
    "+        case _:",
    "+            return 0",
    "",
  ].join("\n");
  const okRes = await applyPatch({ cwd: root, patch: matchPatch });
  assert.equal(okRes.details.status, "success", `Python 3.10+ match/case must pass syntax validation, got:\n${okRes.text}`);
  const updated = readFileSync(pyPath, "utf8");
  assert.match(updated, /match cmd:/);

  // Now introduce an IndentationError inside the match/case file — must still refuse atomically!
  const updatedHash = computeTag(updated);
  const badPatch = [
    `[router.py#${updatedHash}]`,
    "REPLACE 4:",
    "+          return 1",
    "+            bad = 2",
    "",
  ].join("\n");
  const badRes = await applyPatch({ cwd: root, patch: badPatch });
  assert.equal(badRes.details.status, "error", `expected IndentationError refusal, got:\n${badRes.text}`);
  assert.match(badRes.text, /IndentationError|syntax_regression_refused/);
  assert.equal(readFileSync(pyPath, "utf8"), updated, "disk must remain untouched on Python syntax refusal");
});

test("11. [BLOCKER-4b] Production refs() tool returns 0 false callers on unimported Rust String::new/Vec::new/HashMap::new/buf.len & resolves crate-root #[cfg(test)] mod imports", async (t) => {
  const root = makeTempDir("wave-e1-b4b-refs-rust-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "Cargo.toml"), '[package]\nname = "b4b_probe"\nversion = "0.1.0"\nedition = "2021"\n');
  writeFileSync(
    join(root, "src", "lib.rs"),
    [
      "pub mod config;",
      "pub mod worker;",
      "pub fn internal_for_tests_only() -> usize { 42 }",
      "#[cfg(test)]",
      "mod prop_harness;",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "config.rs"),
    [
      "pub struct Config { pub items: Vec<u8> }",
      "impl Config {",
      "    pub fn new() -> Self { Self { items: Vec::new() } }",
      "    pub fn len(&self) -> usize { self.items.len() }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "worker.rs"),
    [
      "use std::collections::HashMap;",
      "pub fn process_items(items: &[u8]) -> usize {",
      "    let _m: HashMap<String, String> = HashMap::new();",
      "    let buf: Vec<u8> = Vec::new();",
      "    let _s = String::new();",
      "    buf.len() + items.len()",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "prop_harness.rs"),
    [
      "use crate::config::Config;",
      "use crate::internal_for_tests_only;",
      "#[test]",
      "fn checks_config_and_root_fn() {",
      "    let c = Config::new();",
      "    assert_eq!(c.len() + internal_for_tests_only(), 42);",
      "}",
      "",
    ].join("\n"),
  );
  gitCommitAll(root, "init rust crate");

  let refsDef;
  registerRefsTool({ registerTool(def) { refsDef = def; } });
  const newRefs = await refsDef.execute("b4b-1", { target: "src/config.rs:new", include: ["callers"], cwd: root }, undefined, undefined, { cwd: root });
  const lenRefs = await refsDef.execute("b4b-2", { target: "src/config.rs:len", include: ["callers"], cwd: root }, undefined, undefined, { cwd: root });
  const rootFnRefs = await refsDef.execute("b4b-3", { target: "src/lib.rs:internal_for_tests_only", include: ["callers"], cwd: root }, undefined, undefined, { cwd: root });

  const newCallerPaths = (newRefs.structuredContent.callers?.items ?? []).map(c => c.path);
  const lenCallerPaths = (lenRefs.structuredContent.callers?.items ?? []).map(c => c.path);
  const rootFnCallerPaths = (rootFnRefs.structuredContent.callers?.items ?? []).map(c => c.path);

  assert.equal(newCallerPaths.includes("src/worker.rs"), false, `unimported String::new/Vec::new/HashMap::new must NOT match Config::new: ${JSON.stringify(newRefs.structuredContent.callers)}`);
  assert.equal(lenCallerPaths.includes("src/worker.rs"), false, `unimported buf.len() must NOT match Config::len: ${JSON.stringify(lenRefs.structuredContent.callers)}`);
  assert.equal(newCallerPaths.includes("src/prop_harness.rs"), true, `prop_harness.rs must resolve Config::new: ${JSON.stringify(newCallerPaths)}`);
  assert.equal(rootFnCallerPaths.includes("src/prop_harness.rs"), true, `use crate::internal_for_tests_only must resolve to src/lib.rs: ${JSON.stringify(rootFnCallerPaths)}`);
});

test("12. [Wave E.1] probeTestInWorld allows Vite 7 <pkgRoot>/node_modules/.vite-temp & root .vite-temp writes under macOS Seatbelt while keeping sourceCanon & other node_modules entries read-only", async (t) => {
  t.after(() => cleanupSessionWorlds("e1-vite-temp-sess"));
  const mono = makeTempDir("wave-e1-vite-temp-");
  t.after(() => rmSync(mono, { recursive: true, force: true }));
  initGitRepo(mono);

  mkdirSync(join(mono, "node_modules", "sample-root-pkg"), { recursive: true });
  mkdirSync(join(mono, "node_modules", "@acme"), { recursive: true });
  mkdirSync(join(mono, "packages", "core"), { recursive: true });
  mkdirSync(join(mono, "packages", "react-components", "src"), { recursive: true });
  mkdirSync(join(mono, "packages", "react-components", "node_modules", "sample-sub-pkg"), { recursive: true });
  mkdirSync(join(mono, "packages", "react-components", "node_modules", "@acme"), { recursive: true });
  // Pre-existing .vite-temp in sourceCanon MUST NOT be symlinked into world!
  mkdirSync(join(mono, "packages", "react-components", "node_modules", ".vite-temp"), { recursive: true });
  writeFileSync(join(mono, "packages", "react-components", "node_modules", ".vite-temp", "stale-src.mjs"), "// src\n");

  writeFileSync(join(mono, "package.json"), JSON.stringify({ name: "vite-mono", private: true, workspaces: ["packages/*"] }));
  writeFileSync(join(mono, "packages", "core", "package.json"), JSON.stringify({ name: "@acme/core", type: "module", main: "./index.mjs" }));
  writeFileSync(join(mono, "packages", "core", "index.mjs"), "export const factor = 1;\n");
  writeFileSync(join(mono, "packages", "react-components", "package.json"), JSON.stringify({ name: "@acme/react-components", type: "module" }));
  writeFileSync(join(mono, "packages", "react-components", "src", "Cart.mjs"), "import { factor } from '@acme/core';\nexport const calc = (x) => x * factor;\n");
  writeFileSync(join(mono, "node_modules", "sample-root-pkg", "index.js"), "export const r = 1;\n");
  writeFileSync(join(mono, "packages", "react-components", "node_modules", "sample-sub-pkg", "index.js"), "export const s = 1;\n");
  symlinkSync("../../packages/core", join(mono, "node_modules", "@acme", "core"), "dir");
  symlinkSync("../../../core", join(mono, "packages", "react-components", "node_modules", "@acme", "core"), "dir");
  gitCommitAll(mono, "init vite7 monorepo");

  // Fix workspace package in worktree
  writeFileSync(join(mono, "packages", "core", "index.mjs"), "export const factor = 2;\n");

  const srcPkgViteTempFile = join(mono, "packages", "react-components", "node_modules", ".vite-temp", "vitest.config.mts.timestamp-1.mjs");
  const srcRootViteTempFile = join(mono, "node_modules", ".vite-temp", "root.config.mts.timestamp-1.mjs");
  const srcPkgPwnFile = join(mono, "packages", "react-components", "node_modules", "pwned.txt");

  const res = await probeTestInWorld({
    cwd: mono,
    near: "packages/react-components/src/Cart.mjs",
    baseDiff: true,
    sessionId: "e1-vite-temp-sess",
    code: [
      "import assert from 'node:assert/strict';",
      "import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';",
      "import { join, resolve } from 'node:path';",
      "import test from 'node:test';",
      "import { calc } from './Cart.mjs';",
      "test('Vite 7 .vite-temp writable in pkgRoot & root while node_modules & sourceCanon stay read-only', () => {",
      "  // 1. Vite 7 config bundling writes to <pkgRoot>/node_modules/.vite-temp/vitest.config.mts.timestamp-1.mjs",
      "  const pkgVtDir = resolve('node_modules', '.vite-temp');",
      "  mkdirSync(pkgVtDir, { recursive: true });",
      "  const pkgTsFile = join(pkgVtDir, 'vitest.config.mts.timestamp-1.mjs');",
      "  writeFileSync(pkgTsFile, 'export default { test: {} };\\n', 'utf8');",
      "  assert.match(readFileSync(pkgTsFile, 'utf8'), /export default/);",
      "  unlinkSync(pkgTsFile);",
      "  // 2. Root node_modules/.vite-temp, .vite, .cache also writable in world",
      "  const rootVtDir = resolve('..', '..', 'node_modules', '.vite-temp');",
      "  mkdirSync(rootVtDir, { recursive: true });",
      "  const rootTsFile = join(rootVtDir, 'root.config.mts.timestamp-1.mjs');",
      "  writeFileSync(rootTsFile, 'export default {};\\n', 'utf8');",
      "  assert.equal(existsSync(rootTsFile), true);",
      "  // 3. Arbitrary node_modules & sourceCanon writes MUST still fail under macOS Seatbelt",
      "  if (process.platform === 'darwin') {",
      "    assert.throws(() => writeFileSync(resolve('node_modules', 'pwned.txt'), 'no'), /EPERM|EACCES/);",
      "    assert.throws(() => writeFileSync(resolve('node_modules', 'sample-sub-pkg', 'pwned.txt'), 'no'), /EPERM|EACCES/);",
      `    assert.throws(() => writeFileSync(${JSON.stringify(srcPkgViteTempFile)}, 'no'), /EPERM|EACCES/);`,
      "  }",
      "  // 4. Workspace override still resolves inside world (HEAD=1 -> worktree=2)",
      "  assert.equal(calc(5), 10);",
      "});",
      "",
    ].join("\n"),
  });

  assert.equal(res.ok, true, `probeTestInWorld Vite 7 .vite-temp failed:\n${res.text}\nWORKTREE:\n${res.worktree?.output}`);
  assert.equal(res.verdict, "fail_before_fix", `expected fail_before_fix, got:\n${res.text}\nHEAD:\n${res.head?.output}`);
  assert.equal(existsSync(srcPkgViteTempFile), false, "sourceCanon pkgRoot .vite-temp must remain 100% untouched");
  assert.equal(existsSync(srcRootViteTempFile), false, "sourceCanon root .vite-temp must remain 100% untouched");
  assert.equal(existsSync(srcPkgPwnFile), false, "sourceCanon node_modules/pwned.txt must never exist");
});

test("probeTestInWorld walks up to nearest existing ancestor directory when near parent does not exist yet", async (t) => {
  const repo = makeTempDir("jeito-world-near-ancestor-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  mkdirSync(join(repo, "packages", "cart", "src"), { recursive: true });
  writeFileSync(join(repo, "packages", "cart", "package.json"), JSON.stringify({ name: "cart", type: "module" }) + "\n");
  writeFileSync(join(repo, "packages", "cart", "src", "math.mjs"), "export const double = (n) => n * 2;\n");
  gitCommitAll(repo, "init cart package");

  const res = await probeTestInWorld({
    cwd: repo,
    near: "packages/cart/src/future-dir/nested/NewCart.mjs",
    runner: "node",
    baseDiff: false,
    sessionId: "e1-near-ancestor-sess",
    code: [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { double } from './math.mjs';",
      "test('nearest existing ancestor dir', () => { assert.equal(double(21), 42); });",
    ].join("\n"),
  });
  assert.equal(res.ok, true, `expected world.probeTest to land in packages/cart/src:\n${res.text}\n${res.worktree?.output}`);
  assert.match(res.probeFile ?? "", /^packages\/cart\/src\/__jeito_probe_/);
  assert.equal(res.subCwd, "packages/cart");
});

