import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerReadTool } from "../src/tools/read.ts";
import { registerFindTool } from "../src/tools/find.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { parsePatch } from "../src/core/patch-parser.ts";
import { computeTag } from "../src/core/snapshot-store.ts";
import { refactorRenameSymbol } from "../src/core/refactor-rename.ts";
import { shutdownAllLspServices } from "../src/core/lsp-client.ts";
import { resetRepoPulseState } from "../src/core/frozen-project-map.ts";
import { resolvePath } from "../src/core/path-resolve.ts";
import { renderSmartSummaryWithMetadata } from "../src/core/summary-renderer.ts";
import { graphSyncWithPiNav, graphQueryWithPiNav } from "../src/core/pi-nav-native.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
}

function makeRegistry() {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on() {},
    registerCommand() {},
  };
  registerReadTool(pi);
  registerFindTool(pi);
  registerEditTool(pi);
  registerRefsTool(pi);
  registerDiffTool(pi);
  return tools;
}

function makeCtx(cwd, sessionId) {
  return {
    cwd,
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => [],
    },
  };
}

test("1. P1 #4 Barrel re-export refactor.rename updates src/caller.ts without leaving an `as` alias", async (t) => {
  const root = makeTempDir("w7a-barrel-rename-");
  t.after(async () => {
    await shutdownAllLspServices();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
      },
      include: ["src/**/*"],
    }, null, 2),
  );
  writeFileSync(
    join(root, "src/pricing.ts"),
    "export function computePrice(cents: number): number {\n  return cents * 2;\n}\n",
  );
  writeFileSync(
    join(root, "src/index.ts"),
    'export { computePrice } from "./pricing";\n',
  );
  writeFileSync(
    join(root, "src/caller.ts"),
    'import { computePrice } from "./index";\nexport const out = computePrice(42);\n',
  );

  const res = await refactorRenameSymbol({
    cwd: root,
    path: "src/pricing.ts",
    line: 1,
    symbol: "computePrice",
    newName: "calculateTotal",
    dryRun: false,
  });
  assert.equal(res.ok, true, res.text);
  const pricingAfter = readFileSync(join(root, "src/pricing.ts"), "utf8");
  const indexAfter = readFileSync(join(root, "src/index.ts"), "utf8");
  const callerAfter = readFileSync(join(root, "src/caller.ts"), "utf8");

  assert.match(pricingAfter, /export function calculateTotal\(/);
  assert.match(indexAfter, /export \{ calculateTotal \} from "\.\/pricing"/, `index.ts must NOT keep 'as computePrice' alias: ${indexAfter}`);
  assert.doesNotMatch(indexAfter, /\bas\s+computePrice\b/, `index.ts must not leave alias: ${indexAfter}`);
  assert.match(callerAfter, /import \{ calculateTotal \} from "\.\/index"/, `caller.ts must update import: ${callerAfter}`);
  assert.match(callerAfter, /calculateTotal\(42\)/, `caller.ts must update call site: ${callerAfter}`);
});

test("2. P2 #6 REPLACE MATCH bare empty context line in Python & adjacent omitted-'-' const/let redeclaration guard", async (t) => {
  const root = makeTempDir("w7a-patch-blank-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pyOrig = [
    "def first():",
    "    x = 1",
    "    return x",
    "",
    "def second():",
    "    return 2",
    "",
  ].join("\n");
  writeFileSync(join(root, "worker.py"), pyOrig);
  const pyTag = computeTag(pyOrig);

  // 2a. Bare empty line "" between `+NEW` and `' ' def second():` acts as blank context `" "`!
  const applyRes = await applyPatch({
    cwd: root,
    patch: [
      `[worker.py#${pyTag}]`,
      "REPLACE MATCH:",
      " def first():",
      "-    x = 1",
      "+    x = 10",
      "     return x",
      "+    # done",
      "",
      " def second():",
    ].join("\n"),
  });
  assert.equal(applyRes.details.status, "success", applyRes.text);
  assert.match(readFileSync(join(root, "worker.py"), "utf8"), /x = 10\n    return x\n    # done\n\ndef second\(\):/);

  // 2b. Adjacent omitted-'-' same-name const/let redeclaration MUST fail!
  const parsedRedecl = parsePatch([
    `[src/a.ts#AABBCCDD]`,
    "REPLACE MATCH:",
    "   const total = oldTotal();",
    "+  const total = newTotal();",
  ].join("\n"));
  assert.equal(parsedRedecl.failures.length, 1, "same-name const redeclaration must be rejected");
  assert.match(String(parsedRedecl.failures[0].message ?? ""), /redeclare 'total'/);

  const parsedLetRedecl = parsePatch([
    `[src/a.ts#AABBCCDD]`,
    "REPLACE MATCH:",
    "   let retries = 1;",
    "+  let retries = 3;",
  ].join("\n"));
  assert.equal(parsedLetRedecl.failures.length, 1, "same-name let redeclaration must be rejected");
  assert.match(String(parsedLetRedecl.failures[0].message ?? ""), /redeclare 'retries'/);
});

test("3. Opus M2 auto-unwraps pure re-export stubs in read (1-2 hops: .js prefers runtime .js, .d.ts prefers .d.ts)", async (t) => {
  const root = makeTempDir("w7a-stub-unwrap-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = makeRegistry();
  const ctx = makeCtx(root, "w7a-stub-sess");

  // 2-hop node_modules stub: explicit `.js` unwraps to runtime `.js`, `.d.ts` unwraps to `.d.ts`
  mkdirSync(join(root, "node_modules/fake-nuqs/dist/adapters"), { recursive: true });
  writeFileSync(
    join(root, "node_modules/fake-nuqs/dist/adapters/v8.js"),
    '"use client";\nimport { NuqsAdapter } from "./v7.js";\nexport { NuqsAdapter };\n',
  );
  writeFileSync(
    join(root, "node_modules/fake-nuqs/dist/adapters/v7.js"),
    'export { NuqsAdapter } from "../core.js";\n',
  );
  writeFileSync(
    join(root, "node_modules/fake-nuqs/dist/adapters/v8.d.ts"),
    'export { NuqsAdapter } from "./v7.js";\n',
  );
  writeFileSync(
    join(root, "node_modules/fake-nuqs/dist/adapters/v7.d.ts"),
    'export { NuqsAdapter } from "../core.js";\n',
  );
  writeFileSync(
    join(root, "node_modules/fake-nuqs/dist/core.js"),
    "export function NuqsAdapter() { return null; }\n",
  );
  writeFileSync(
    join(root, "node_modules/fake-nuqs/dist/core.d.ts"),
    "export declare function NuqsAdapter(props: { fullPageNavigationOnShallowFalseUpdates?: boolean }): JSX.Element;\n",
  );

  const res = await tools.get("read").execute("r-stub", { path: "node_modules/fake-nuqs/dist/adapters/v8.js" }, undefined, undefined, ctx);
  const text = res.content[0].text;
  assert.match(text, /\[Auto-unwrapped re-export stub -> node_modules\/fake-nuqs\/dist\/core\.js\]/, text);
  assert.match(text, /export function NuqsAdapter\(\)/, text);

  const resDts = await tools.get("read").execute("r-stub-dts", { path: "node_modules/fake-nuqs/dist/adapters/v8.d.ts" }, undefined, undefined, ctx);
  const textDts = resDts.content[0].text;
  assert.match(textDts, /\[Auto-unwrapped re-export stub -> node_modules\/fake-nuqs\/dist\/core\.d\.ts\]/, textDts);
  assert.match(textDts, /fullPageNavigationOnShallowFalseUpdates/, textDts);
});

test("4. Opus M1 cross-file shared-state header on >=3-file batch read + duplicate counter warning", async (t) => {
  const root = makeTempDir("w7a-batch-state-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tools = makeRegistry();
  const ctx = makeCtx(root, "w7a-batch-sess");

  mkdirSync(join(root, "workers"), { recursive: true });
  writeFileSync(
    join(root, "workers/poller.py"),
    "class Worker:\n    def run(self, job):\n        self.pending_jobs.append(job)\n        job.attempts += 1\n",
  );
  writeFileSync(
    join(root, "workers/retry.py"),
    "from poller import Worker\nclass RetryQueue(Worker):\n    def schedule(self):\n        self._attempts = 0\n        return len(self.pending_jobs)\n",
  );
  writeFileSync(
    join(root, "workers/metrics.py"),
    "from poller import Worker\nclass Metrics(Worker):\n    def report(self):\n        return self.pending_jobs\n",
  );

  const res = await tools.get("read").execute("r-batch", {
    paths: ["workers/poller.py", "workers/retry.py", "workers/metrics.py"],
  }, undefined, undefined, ctx);
  const text = res.content[0].text;
  assert.match(text, /^\[Shared State Across Batch\]/m, text);
  assert.match(text, /self\.pending_jobs \(writers: poller\.py:3; readers: retry\.py:5, metrics\.py:4\)/, text);
  assert.match(text, /near-duplicate state names: .*attempts.*attempts/, text);
});

test("5. Opus M4 find({ scope }) prints repo-relative paths + resolvePath guards doubled scope + Subtree Pulse fires only on first edit/write (silent on find/read)", async (t) => {
  const root = makeTempDir("w7a-find-subtree-");
  t.after(() => {
    resetRepoPulseState("w7a-m34-sess");
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "frontend/src/workbench"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "monorepo" }));
  writeFileSync(join(root, "frontend/package.json"), JSON.stringify({ name: "frontend", scripts: { test: "vitest run" } }));
  writeFileSync(
    join(root, "frontend/vitest.config.ts"),
    [
      "export default {",
      "  test: {",
      "    projects: [",
      "      { extends: true, test: { name: 'dom', environment: 'jsdom' } },",
      "      { extends: true, test: { name: 'node', environment: 'node' } },",
      "      { extends: true, test: { name: 'browser' } },",
      "    ],",
      "  },",
      "};",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "frontend/src/workbench/OptionSwitcher.tsx"),
    "export function OptionSwitcher() { return <button data-testid=\"option-eliminate\">Eliminate</button>; }\n",
  );
  const tools = makeRegistry();
  const ctx = makeCtx(root, "w7a-m34-sess");

  const findRes = await tools.get("find").execute("f-m4", { pattern: "*.tsx", scope: "frontend/src/workbench" }, undefined, undefined, ctx);
  const findText = findRes.content[0].text;
  assert.match(findText, /frontend\/src\/workbench\/OptionSwitcher\.tsx/, `find({ scope }) must emit repo-relative paths:\n${findText}`);
  assert.doesNotMatch(findText, /\[Subtree Pulse/, `read-only find({ scope }) must NOT emit Subtree Pulse:\n${findText}`);

  // Read-only read also stays silent (0 Subtree Pulse)
  const readRes = await tools.get("read").execute("r-m3", { path: "frontend/src/workbench/OptionSwitcher.tsx" }, undefined, undefined, ctx);
  assert.doesNotMatch(readRes.content[0].text, /\[Subtree Pulse/, "read-only read must NOT emit Subtree Pulse");

  // First edit in frontend/ emits Subtree Pulse once; 2nd edit in same subtree does not repeat it
  const h1 = readRes.structuredContent.hash;
  const editRes1 = await tools.get("edit").execute(
    "e-m3-1",
    { input: `[frontend/src/workbench/OptionSwitcher.tsx#${h1}]\nREPLACE MATCH:\n-export function OptionSwitcher() { return <button data-testid="option-eliminate">Eliminate</button>; }\n+export function OptionSwitcher() { return <button data-testid="option-eliminate">Remove</button>; }` },
    undefined,
    undefined,
    ctx,
  );
  assert.match(editRes1.content[0].text, /\[Subtree Pulse · frontend · vitest projects: dom, node, browser/, `first edit in subpackage must emit Subtree Pulse:\n${editRes1.content[0].text}`);
  const h2 = editRes1.structuredContent.files[0].hash;
  const editRes2 = await tools.get("edit").execute(
    "e-m3-2",
    { input: `[frontend/src/workbench/OptionSwitcher.tsx#${h2}]\nREPLACE MATCH:\n-export function OptionSwitcher() { return <button data-testid="option-eliminate">Remove</button>; }\n+export function OptionSwitcher() { return <button data-testid="option-eliminate">Eliminate</button>; }` },
    undefined,
    undefined,
    ctx,
  );
  assert.doesNotMatch(editRes2.content[0].text, /\[Subtree Pulse/, "Subtree Pulse must emit only once per session+subtree");

  // Doubled-scope guard in resolvePath
  const deduped = resolvePath(root, "frontend/src/workbench/frontend/src/workbench/OptionSwitcher.tsx");
  assert.equal(deduped, join(root, "frontend/src/workbench/OptionSwitcher.tsx"));
});

test("6. Wave-6 refs seals: ExportedConst, Interface.method auto-follow, kebab testid, >15 overflow callers, & nonsense abstention", async (t) => {
  const root = makeTempDir("w7a-refs-seals-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "src/workbench"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });

  writeFileSync(
    join(root, "src/workbench/workbenchContext.ts"),
    [
      "export interface StudioOptionDecisionContextValue {",
      "  onEliminateOption: (id: string) => void;",
      "}",
      "export const StudioOptionDecisionContext = { Provider: null as unknown };",
      "export function sharedHelper(n: number) { return n + 1; }",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "src/workbench/OptionSwitcher.tsx"),
    [
      'import { StudioOptionDecisionContext, type StudioOptionDecisionContextValue } from "./workbenchContext";',
      "export function OptionSwitcher(ctx: StudioOptionDecisionContextValue) {",
      '  return <button data-testid="option-eliminate" onClick={() => ctx.onEliminateOption("opt1")}>{String(StudioOptionDecisionContext)}</button>;',
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(root, "tests/option.test.tsx"),
    [
      'import { OptionSwitcher } from "../src/workbench/OptionSwitcher";',
      'export const check = () => getByTestId("option-eliminate") && OptionSwitcher;',
      'export const fixtureTeleport = "teleport";',
    ].join("\n") + "\n",
  );
  // Create 18 callers of sharedHelper to verify Overflow callers tail (>15)
  for (let i = 1; i <= 18; i++) {
    writeFileSync(
      join(root, `src/caller_${String(i).padStart(2, "0")}.ts`),
      `import { sharedHelper } from "./workbench/workbenchContext";\nexport const v${i} = sharedHelper(${i});\n`,
    );
  }

  await graphSyncWithPiNav({ root, force: true });
  const tools = makeRegistry();
  const ctx = makeCtx(root, "w7a-refs-sess");

  // 6a. ExportedConst -> cross-file callers (NOT local-only value-trace!)
  const ctxRes = await tools.get("refs").execute("refs-ctx", { target: "src/workbench/workbenchContext.ts::StudioOptionDecisionContext" }, undefined, undefined, ctx);
  assert.doesNotMatch(ctxRes.content[0].text, /value-trace/i, `ExportedConst must NOT hijack to value-trace:\n${ctxRes.content[0].text}`);
  assert.match(ctxRes.content[0].text, /OptionSwitcher\.tsx/, `ExportedConst must show cross-file consumers:\n${ctxRes.content[0].text}`);

  // 6b. Unique Interface.method auto-follow (`onEliminateOption`)
  const memRes = await tools.get("refs").execute("refs-mem", { target: "onEliminateOption" }, undefined, undefined, ctx);
  assert.match(memRes.content[0].text, /SYMBOL-RESOLVED.*StudioOptionDecisionContextValue\.onEliminateOption/, memRes.content[0].text);
  assert.notEqual(memRes.isError, true, memRes.content[0].text);

  // 6c. Kebab testid literal (`option-eliminate`) -> implicit contract trace
  const tidRes = await tools.get("refs").execute("refs-tid", { target: "option-eliminate" }, undefined, undefined, ctx);
  assert.match(tidRes.content[0].text, /implicit-contract.*option-eliminate/, tidRes.content[0].text);
  assert.match(tidRes.content[0].text, /OptionSwitcher\.tsx/, tidRes.content[0].text);
  assert.match(tidRes.content[0].text, /option\.test\.tsx/, tidRes.content[0].text);

  // 6d. Overflow callers tail (>15 callers)
  const overRes = await tools.get("refs").execute("refs-over", { target: "src/workbench/workbenchContext.ts::sharedHelper" }, undefined, undefined, ctx);
  assert.match(overRes.content[0].text, /Overflow callers \(3\):/, overRes.content[0].text);

  // 6e. Nonsense concept question with 1-word test fixture match abstains cleanly
  const absRes = await tools.get("refs").execute("refs-abs", { target: "how purple elephants teleport quantum waffles into mars" }, undefined, undefined, ctx);
  assert.match(absRes.content[0].text, /low-confidence|no high-confidence|not found/i, `nonsense question must abstain cleanly:\n${absRes.content[0].text}`);
  assert.doesNotMatch(absRes.content[0].text, /clue-spine.*fixtureTeleport/i, absRes.content[0].text);
});

test("7. Wave-6 diff prod-first + class dedupe & JSON summary-renderer top-level keys + Narrow hint", async (t) => {
  const root = makeTempDir("w7a-diff-json-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  initGitRepo(root);
  mkdirSync(join(root, "tests"), { recursive: true });
  mkdirSync(join(root, "workers"), { recursive: true });

  writeFileSync(
    join(root, "tests/test_delivery.py"),
    [
      "class WebhookDeliveryTests:",
      "    def test_retry_a(self):",
      "        assert 1 == 1",
      "",
      "    def test_retry_b(self):",
      "        assert 2 == 2",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "workers/poller.py"),
    [
      "class RetryQueue:",
      "    def enqueue(self, job):",
      "        return job",
      "",
    ].join("\n"),
  );
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

  // Modify both test (alphabetically first: `tests/`) and prod (`workers/`)
  writeFileSync(
    join(root, "tests/test_delivery.py"),
    [
      "class WebhookDeliveryTests:",
      "    def test_retry_a(self):",
      "        assert 1 == 1",
      "        assert True",
      "",
      "    def test_retry_b(self):",
      "        assert 2 == 2",
      "        assert True",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "workers/poller.py"),
    [
      "class RetryQueue:",
      "    def enqueue(self, job):",
      "        job.attempts += 1",
      "        return job",
      "",
    ].join("\n"),
  );

  const tools = makeRegistry();
  const ctx = makeCtx(root, "w7a-diff-sess");
  const diffRes = await tools.get("diff").execute("d-py", {}, undefined, undefined, ctx);
  const diffText = diffRes.content[0].text;
  const pollerIdx = diffText.indexOf("CHANGE workers/poller.py");
  const testIdx = diffText.indexOf("CHANGE tests/test_delivery.py");
  assert.ok(pollerIdx >= 0, `diff must include workers/poller.py:\n${diffText}`);
  assert.ok(testIdx >= 0, `diff must include tests/test_delivery.py:\n${diffText}`);
  assert.ok(pollerIdx < testIdx, `prod workers/poller.py (${pollerIdx}) must appear BEFORE tests/test_delivery.py (${testIdx}):\n${diffText}`);
  assert.doesNotMatch(diffText, /CHANGE workers\/poller\.py::RetryQueue\n/, `covered parent class RetryQueue should be dropped:\n${diffText}`);

  // 7b. JSON summary-renderer top-level keys + Narrow hint
  const bigJson = JSON.stringify({
    name: "sample-app",
    version: "1.0.0",
    scripts: { build: "tsc", test: "vitest" },
    items: Array.from({ length: 40 }, (_, i) => ({ id: i, label: `item-${i}` })),
  }, null, 2);
  const jsonPath = join(root, "config.json");
  writeFileSync(jsonPath, bigJson);
  const summary = await renderSmartSummaryWithMetadata({
    cwd: root,
    displayPath: "config.json",
    absolutePath: jsonPath,
    normalized: bigJson,
    lines: bigJson.split("\n"),
  });
  assert.ok(summary?.text, "JSON smart summary must render");
  assert.match(summary.text, /\[JSON top-level keys \(4\): name, version, scripts \{2\}, items \[40\]\]/, summary.text);
  assert.match(summary.text, /Narrow: read\("config\.json::key"\) or read\("config\.json::\?term"\)/, summary.text);
});
