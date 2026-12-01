import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { classifyDiffReviewLayer } from "../src/tools/diff.ts";
import { auditTestFiles, verifyFailBeforeFix } from "../src/core/test-slop-audit.ts";
import { DIFF_OUTPUT_SCHEMA, GREP_OUTPUT_SCHEMA } from "../src/core/structured-output.ts";
import { getCodemodeBridge } from "../../shell/codemode-adapter.ts";

function makePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, { ...tool, sourceInfo: { source: "v5-iter8c-test" } }); },
    registerCommand() {},
    registerShortcut() {},
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getActiveTools() { return [...tools.keys()]; },
    getAllTools() { return [...tools.values()]; },
    setActiveTools() {},
    tool(name) {
      const t = tools.get(name);
      assert.ok(t, `missing tool ${name}`);
      return t;
    },
    async emit(event, payload, ctx) {
      let last;
      for (const fn of handlers.get(event) ?? []) {
        const res = await fn(payload, ctx);
        if (res !== undefined) last = res;
      }
      return last;
    },
  };
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Iter8C Tester",
      GIT_AUTHOR_EMAIL: "iter8c@example.com",
      GIT_COMMITTER_NAME: "Iter8C Tester",
      GIT_COMMITTER_EMAIL: "iter8c@example.com",
    },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function initRepo(root) {
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Iter8C Tester");
  git(root, "config", "user.email", "iter8c@example.com");
}

function makeCtx(cwd, sessionId = "sess-iter8c") {
  return {
    cwd,
    readOnly: true,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => [],
    },
  };
}

// ---------------------------------------------------------------------------
// 1A. Heavy-GitHub diff: dependency-layer grouping + lifting totalDirty <= 40 cliff
// ---------------------------------------------------------------------------
test("Iter 8C.1A: diff summary groups by dependency layer and preserves structural symbols despite 42 dirty snapshots + lockfile", async (t) => {
  assert.equal(classifyDiffReviewLayer("src/schema/invoice.ts"), "contracts");
  assert.equal(classifyDiffReviewLayer("Cargo.toml"), "contracts");
  assert.equal(classifyDiffReviewLayer("src/core/ledger.ts"), "core");
  assert.equal(classifyDiffReviewLayer("src/routes/billing.ts"), "wiring");
  assert.equal(classifyDiffReviewLayer("tests/ledger.test.ts"), "tests");
  assert.equal(classifyDiffReviewLayer("package-lock.json"), "generated_or_lock");
  assert.equal(classifyDiffReviewLayer("__snapshots__/ui-01.snap"), "generated_or_lock");
  assert.equal(classifyDiffReviewLayer("dist/bundle.js"), "generated_or_lock");

  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter8c-diff-layers-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  initRepo(root);

  await mkdir(join(root, "src/schema"), { recursive: true });
  await mkdir(join(root, "src/core"), { recursive: true });
  await mkdir(join(root, "src/routes"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  await mkdir(join(root, "__snapshots__"), { recursive: true });

  await writeFile(join(root, "src/schema/invoice.ts"), "export interface InvoiceContract {\n  id: string;\n}\n");
  await writeFile(join(root, "src/core/ledger.ts"), "export function settleLedger(amount: number) {\n  return amount * 100;\n}\n");
  await writeFile(join(root, "src/routes/billing.ts"), 'import { settleLedger } from "../core/ledger.ts";\nexport function handleBilling(n: number) { return settleLedger(n); }\n');
  await writeFile(join(root, "tests/ledger.test.ts"), 'import { settleLedger } from "../src/core/ledger.ts";\nconsole.log(settleLedger(1));\n');
  await writeFile(join(root, "package-lock.json"), '{"name":"demo","lockfileVersion":3}\n');
  for (let i = 1; i <= 42; i++) {
    await writeFile(join(root, `__snapshots__/snap-${String(i).padStart(2, "0")}.snap`), `snapshot v1 #${i}\n`);
  }

  git(root, "add", ".");
  git(root, "commit", "-m", "initial commit");

  // Dirty 47 tracked files: 42 snapshots + 1 lockfile + 4 real code/test files (>40 dirty cliff!).
  await writeFile(join(root, "src/schema/invoice.ts"), "export interface InvoiceContract {\n  id: string;\n  currency: string;\n}\n");
  await writeFile(join(root, "src/core/ledger.ts"), "export function settleLedger(amount: number, fee: number) {\n  return amount * 100 + fee;\n}\n");
  await writeFile(join(root, "src/routes/billing.ts"), 'import { settleLedger } from "../core/ledger.ts";\nexport function handleBilling(n: number) { return settleLedger(n, 5); }\n');
  await writeFile(join(root, "tests/ledger.test.ts"), 'import { settleLedger } from "../src/core/ledger.ts";\nconsole.log(settleLedger(2, 5));\n');
  await writeFile(join(root, "package-lock.json"), '{"name":"demo","lockfileVersion":3,"rev":2}\n');
  for (let i = 1; i <= 42; i++) {
    await writeFile(join(root, `__snapshots__/snap-${String(i).padStart(2, "0")}.snap`), `snapshot v2 #${i}\n`);
  }

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");

  const summary = await diffTool.execute("iter8c-summary", { root, view: "summary", budget: 20_000 }, undefined, undefined, { cwd: root });
  const text = summary.content[0].text;
  assert.match(text, /Changed files \(47\)/);
  assert.match(text, /Layers: contracts \(1\) · core \(1\) · wiring \(1\) · tests \(1\) · generated_or_lock \(43\)/);
  assert.ok(text.indexOf("[contracts]") < text.indexOf("[core]"), "contracts must precede core");
  assert.ok(text.indexOf("[core]") < text.indexOf("[generated_or_lock]"), "core must precede generated_or_lock");
  assert.match(text, /Changed-symbol structure/, "structural diff must stay alive despite 42 dirty .snap + lockfile");
  assert.match(text, /settleLedger/, "core symbol settleLedger must be reported");

  assert.ok(Array.isArray(summary.structuredContent?.files));
  const coreEntry = summary.structuredContent.files.find(f => f.path === "src/core/ledger.ts");
  assert.equal(coreEntry?.layer, "core");
  const lockEntry = summary.structuredContent.files.find(f => f.path === "package-lock.json");
  assert.equal(lockEntry?.layer, "generated_or_lock");
  assert.ok(Array.isArray(summary.structuredContent?.symbols));
  assert.ok(summary.structuredContent.symbols.some(s => s.name === "settleLedger"), "structured symbols must include settleLedger");
});

// ---------------------------------------------------------------------------
// 1B. Review Certificate: unmodifiedCallers on signature_changed symbol
// ---------------------------------------------------------------------------
test("Iter 8C.1B: diff impact & review flag unmodified external callers of signature_changed symbols", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter8c-certify-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  initRepo(root);

  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/pricing.ts"), "export function computePrice(amount: number): number {\n  return amount * 10;\n}\n");
  await writeFile(join(root, "src/checkout.ts"), 'import { computePrice } from "./pricing.ts";\nexport function checkoutTotal(n: number) {\n  return computePrice(n);\n}\n');
  await writeFile(join(root, "src/invoice.ts"), 'import { computePrice } from "./pricing.ts";\nexport function invoiceTotal(n: number) {\n  return computePrice(n);\n}\n');

  git(root, "add", ".");
  git(root, "commit", "-m", "initial commit");

  // Break computePrice signature and update src/invoice.ts, leaving src/checkout.ts untouched!
  await writeFile(join(root, "src/pricing.ts"), "export function computePrice(amount: number, currency: string): number {\n  return currency === 'EUR' ? amount * 10 : amount * 12;\n}\n");
  await writeFile(join(root, "src/invoice.ts"), 'import { computePrice } from "./pricing.ts";\nexport function invoiceTotal(n: number) {\n  return computePrice(n, "EUR");\n}\n');

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");

  assert.equal(DIFF_OUTPUT_SCHEMA.properties.impact.properties.unmodifiedCallers.type, "array");

  for (const view of ["impact", "review"]) {
    const res = await diffTool.execute(`iter8c-${view}`, { root, view, budget: 16_000 }, undefined, undefined, { cwd: root });
    const text = res.content[0].text;
    assert.match(text, /Unmodified callers of changed signatures/, `${view} must highlight unmodified callers`);
    assert.match(text, /src\/checkout\.ts:\d+ \(calls computePrice\)/, `${view} must name untouched caller src/checkout.ts`);
    assert.ok(Array.isArray(res.structuredContent?.impact?.unmodifiedCallers), `${view} structuredContent.impact.unmodifiedCallers must be populated`);
    assert.ok(
      res.structuredContent.impact.unmodifiedCallers.some(c => c.startsWith("src/checkout.ts:") && c.includes("(calls computePrice)")),
      `${view} unmodifiedCallers must include src/checkout.ts`,
    );
    assert.equal(
      res.structuredContent.impact.unmodifiedCallers.some(c => c.startsWith("src/invoice.ts:")),
      false,
      `${view} unmodifiedCallers must exclude modified caller src/invoice.ts`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2A. Anti-Slop Test Auditor: verify.testAudit
// ---------------------------------------------------------------------------
test("Iter 8C.2A: verify.testAudit flags uncalled matchers, unguarded catch assertions, zero-assertion tests, .only, and mock dominance while passing clean behavioral tests", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter8c-test-audit-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  initRepo(root);

  await mkdir(join(root, "tests"), { recursive: true });
  await writeFile(join(root, "tests/slop.test.ts"), [
    'import { describe, it, expect } from "vitest";',
    'describe("slop suite", () => {',
    '  it("uncalled matcher", () => {',
    '    const val = null;',
    '    expect(val).toBeNull;',
    '  });',
    '  it("catch without guard", () => {',
    '    try {',
    '      runMaybeThrows();',
    '    } catch (err) {',
    '      expect(err.message).toContain("boom");',
    '    }',
    '  });',
    '  it("zero assertions", () => {',
    '    const x = 1 + 2;',
    '    console.log(x);',
    '  });',
    '  it.only("leftover focus", () => {',
    '    expect(2 + 2).toBe(4);',
    '  });',
    '});',
  ].join("\n") + "\n");

  await writeFile(join(root, "tests/mock-heavy.test.ts"), [
    'import { test, expect, vi } from "vitest";',
    'vi.mock("./db");',
    'test("pins wiring only", () => {',
    '  const spy = vi.spyOn(svc, "save");',
    '  svc.run();',
    '  expect(spy).toHaveBeenCalled();',
    '  expect(spy).toHaveBeenCalledWith("a");',
    '  expect(spy).toHaveBeenCalledTimes(1);',
    '  expect(true).toBe(true);',
    '});',
  ].join("\n") + "\n");

  await writeFile(join(root, "tests/clean.test.ts"), [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    'test("behavioral calculation", () => {',
    '  // Comments mentioning expect(x).toBeNull; or .only( must be ignored.',
    '  const note = "it.only(\'not real\')";',
    '  assert.equal(2 + 3, 5);',
    '  assert.ok(note.includes("only"));',
    '});',
    'test("guarded error path", async () => {',
    '  await assert.rejects(async () => { throw new Error("boom"); }, /boom/);',
    '});',
  ].join("\n") + "\n");

  const slopRes = await auditTestFiles(root, ["tests/slop.test.ts", "tests/mock-heavy.test.ts"]);
  assert.equal(slopRes.ok, true);
  assert.equal(slopRes.clean, false);
  assert.equal(slopRes.filesChecked, 2);
  const kinds = new Set(slopRes.findings.map(f => f.kind));
  assert.ok(kinds.has("uncalled_assertion"), "must flag expect(val).toBeNull;");
  assert.ok(kinds.has("assertion_in_catch_without_guard"), "must flag catch assertion without guard");
  assert.ok(kinds.has("zero_assertion_test"), "must flag test with 0 assertions");
  assert.ok(kinds.has("skipped_or_focused_leftover"), "must flag it.only");
  assert.ok(kinds.has("mock_wiring_dominance"), "must flag >60% mock wiring dominance");
  const uncalled = slopRes.findings.find(f => f.kind === "uncalled_assertion");
  assert.equal(uncalled?.line, 5);

  const cleanRes = await auditTestFiles(root, ["tests/clean.test.ts"]);
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.clean, true, `clean test should have 0 findings, got: ${JSON.stringify(cleanRes.findings)}`);
  assert.equal(cleanRes.filesChecked, 1);

  // Also verify bridge registration via __jeito_rt (defaulting to git-dirty test files when paths omitted).
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const bridge = getCodemodeBridge();
  assert.ok(bridge.has("verify.testAudit"), "verify.testAudit must be registered on codemode bridge");
  const viaBridge = await bridge.get("verify.testAudit")({}, { cwd: root });
  assert.equal(viaBridge.ok, true);
  assert.equal(viaBridge.filesChecked, 3);
  assert.equal(viaBridge.clean, false);
});

// ---------------------------------------------------------------------------
// 2B. Anti-Slop Red-on-HEAD Verifier: verify.failBeforeFix
// ---------------------------------------------------------------------------
test("Iter 8C.2B: verify.failBeforeFix proves PROVEN_BUG_CATCHING vs TAUTOLOGICAL_PASSED_ON_UNPATCHED_HEAD with zero working-tree mutation", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter8c-fail-before-fix-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  initRepo(root);

  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  // Buggy production code committed at HEAD.
  await writeFile(join(root, "src/math.mjs"), "export function add(a, b) {\n  return a - b; // bug!\n}\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "buggy head");

  // Fix production code in working tree + write both a real regression test and a tautological slop test.
  const fixedSource = "export function add(a, b) {\n  return a + b;\n}\n";
  await writeFile(join(root, "src/math.mjs"), fixedSource);
  await writeFile(
    join(root, "tests/real-regression.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/math.mjs";\ntest("add sums numbers", () => { assert.equal(add(2, 3), 5); });\n',
  );
  await writeFile(
    join(root, "tests/tautological.test.mjs"),
    'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "../src/math.mjs";\ntest("add is a function", () => { assert.equal(typeof add, "function"); });\n',
  );

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const bridge = getCodemodeBridge();
  assert.ok(bridge.has("verify.failBeforeFix"), "verify.failBeforeFix must be registered on codemode bridge");

  const realRes = await bridge.get("verify.failBeforeFix")(
    { testCmd: "node --test tests/real-regression.test.mjs", testPaths: ["tests/real-regression.test.mjs"] },
    { cwd: root },
  );
  assert.equal(realRes.ok, true);
  assert.equal(realRes.failedOnHead, true);
  assert.equal(realRes.verdict, "PROVEN_BUG_CATCHING");
  assert.notEqual(realRes.headExitCode, 0);

  const slopRes = await verifyFailBeforeFix(root, {
    testCmd: "node --test tests/tautological.test.mjs",
    testPaths: ["tests/tautological.test.mjs"],
  });
  assert.equal(slopRes.ok, true);
  assert.equal(slopRes.failedOnHead, false);
  assert.equal(slopRes.headExitCode, 0);
  assert.equal(slopRes.verdict, "TAUTOLOGICAL_PASSED_ON_UNPATCHED_HEAD");

  // Verify working tree was 100% untouched and no temporary git worktrees leaked.
  assert.equal(await readFile(join(root, "src/math.mjs"), "utf8"), fixedSource);
  const wtList = git(root, "worktree", "list", "--porcelain");
  const wtCount = wtList.split("\n").filter(l => l.startsWith("worktree ")).length;
  assert.equal(wtCount, 1, `temp worktree leaked:\n${wtList}`);
});

// ---------------------------------------------------------------------------
// 3A. Multi-word 0-hit conceptual grep BM25F discovery fallback
// ---------------------------------------------------------------------------
test("Iter 8C.3A: multi-word 0-hit grep keeps honest 0 literal matches while surfacing BM25F concept leads", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter8c-grep-concept-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });

  await writeFile(
    join(root, "src/billing.ts"),
    "export async function settleInvoice(id: string) {\n  // acquire concurrency lock before settling invoice\n  return acquireLock(id);\n}\n",
  );
  await writeFile(
    join(root, "docs/concurrency.md"),
    "# Invoice Settlement Concurrency\n\nTo settle an invoice safely under concurrency, always acquire the ledger lock first.\n",
  );

  assert.equal(GREP_OUTPUT_SCHEMA.properties.conceptLeads.type, "array");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const grepTool = pi.tool("grep");

  const res = await grepTool.execute(
    "iter8c-grep-concept",
    { pattern: "settle invoice concurrency" },
    undefined,
    undefined,
    { cwd: root },
  );
  const text = res.content[0].text;
  assert.equal(res.structuredContent?.totalMatches, 0, "must preserve honest 0 literal matches");
  assert.deepEqual(res.structuredContent?.matches, [], "matches[] must stay empty on 0 literal matches");
  assert.match(text, /0 matches|0 occurrences/i, "text must honestly report 0 literal matches");
  assert.match(text, /Related code\/docs by concept \(0 literal matches\):/, "must append conceptual BM25F discovery section");
  assert.ok(Array.isArray(res.structuredContent?.conceptLeads), "conceptLeads must be attached in structuredContent");
  assert.ok(res.structuredContent.conceptLeads.length >= 1 && res.structuredContent.conceptLeads.length <= 5);
  assert.ok(
    res.structuredContent.conceptLeads.some(l => l.path === "src/billing.ts" || l.path === "docs/concurrency.md"),
    `expected billing.ts or concurrency.md lead, got ${JSON.stringify(res.structuredContent.conceptLeads)}`,
  );
});

// ---------------------------------------------------------------------------
// 3B. behavior-coach.ts deleted in V5.11 — read-only codemode turns stay silent with zero 💡 hints
test("Iter 8C.3B (retired in V5.11): read-only codemode turns stay silent with zero coercive behavior-coach hints", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter8c-no-coach-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });
  for (let i = 1; i <= 42; i++) {
    await writeFile(join(root, "src", `f${i}.ts`), `export const f${i} = ${i};\n`);
  }

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tool("read");
  const ctx = makeCtx(root, "iter8c-no-coach");

  const runReadOnlyCodemodeTurn = async (turn, fromIdx, toIdx) => {
    const cmId = `cm-${turn}`;
    await pi.emit("tool_call", { toolCallId: cmId, toolName: "codemode" }, ctx);
    for (let i = fromIdx; i <= toIdx; i++) {
      await pi.emit("tool_call", { toolCallId: `${cmId}-r${i}`, parentToolCallId: cmId, toolName: "read" }, ctx);
      await readTool.execute(`${cmId}-r${i}`, { path: `src/f${i}.ts` }, undefined, undefined, ctx);
    }
    const res = await pi.emit("tool_result", {
      toolCallId: cmId,
      toolName: "codemode",
      content: [{ type: "text", text: `Script completed\nOutput:\nturn ${turn}` }],
      details: {},
    }, ctx);
    return res?.content?.map(b => b.text).join("\n") ?? "";
  };

  for (const [turn, fromIdx, toIdx] of [[1, 1, 10], [2, 11, 20], [3, 21, 24], [4, 25, 32], [5, 33, 38], [6, 39, 42]]) {
    assert.doesNotMatch(await runReadOnlyCodemodeTurn(turn, fromIdx, toIdx), /💡/);
  }
});
