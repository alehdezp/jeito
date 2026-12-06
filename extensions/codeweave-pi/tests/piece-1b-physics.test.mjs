import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { applyPatch } from "../src/core/patch-apply.ts";
import { getLSPService, initLSPConfig } from "../src/core/lsp-client.ts";
import { shutdownLspValidation } from "../src/core/lsp-validation.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { clearEdgesFooterShown, hasShownEdgesFooter, invalidateEdgesCache, markEdgesFooterShown } from "../src/core/edges-footer.ts";
import { boundVerifyOutput, registerEditTool } from "../src/tools/edit.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerWriteTool } from "../src/tools/write.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { clearDocsSearchCaches } from "../src/core/qmd-docs-search.ts";
import { validateLandedSyntax } from "../src/core/syntax-validation.ts";

const REPO_ROOT = resolve(new URL("../../..", import.meta.url).pathname);

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePi() {
  const tools = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerEntryRenderer() {},
    on() {},
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    appendEntry() {},
    tool(name) {
      const t = tools.get(name);
      assert.ok(t, `expected registered tool ${name}`);
      return t;
    },
  };
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
}

test("1a. Cross-file atomic edit aborts valid sibling on syntax_regression_refused (0 disk writes) and honors ALLOW PARTIAL", async (t) => {
  const root = makeTempDir("piece1b-atomic-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  const goodPath = join(root, "good.ts");
  const badPath = join(root, "bad.ts");
  const goodOrig = "export const alpha = 1;\n";
  const badOrig = "export function beta(x: number) {\n  return x + 1;\n}\n";
  writeFileSync(goodPath, goodOrig);
  writeFileSync(badPath, badOrig);

  const goodTag = computeTag(goodOrig);
  const badTag = computeTag(badOrig);

  // Default (atomic): bad.ts syntax error MUST abort good.ts -> 0 disk writes
  const atomicRes = await applyPatch({
    cwd: root,
    patch: [
      `[good.ts#${goodTag}]`,
      "REPLACE 1:",
      "+export const alpha = 42;",
      `[bad.ts#${badTag}]`,
      "REPLACE 2:",
      "+  return x + ;",
    ].join("\n"),
  });

  assert.equal(atomicRes.details.status, "error", atomicRes.text);
  assert.deepEqual(atomicRes.details.changedPaths, [], "zero files may land on atomic batch abort");
  assert.equal(readFileSync(goodPath, "utf8"), goodOrig, "valid sibling good.ts must remain untouched on disk");
  assert.equal(readFileSync(badPath, "utf8"), badOrig, "failing bad.ts must remain untouched on disk");
  const goodFile = atomicRes.details.files.find(f => f.path === "good.ts");
  assert.ok(goodFile, "expected good.ts outcome in receipt");
  assert.match(goodFile.message ?? "", /aborted_atomic/, atomicRes.text);
  assert.match(atomicRes.text, /aborted_atomic \(hunks valid/, atomicRes.text);

  // Opt-out via ALLOW PARTIAL: good.ts lands while bad.ts stays untouched
  const partialRes = await applyPatch({
    cwd: root,
    patch: [
      "ALLOW PARTIAL",
      `[good.ts#${goodTag}]`,
      "REPLACE 1:",
      "+export const alpha = 42;",
      `[bad.ts#${badTag}]`,
      "REPLACE 2:",
      "+  return x + ;",
    ].join("\n"),
  });
  assert.equal(partialRes.details.status, "partial", partialRes.text);
  assert.equal(readFileSync(goodPath, "utf8"), "export const alpha = 42;\n");
  assert.equal(readFileSync(badPath, "utf8"), badOrig);
});

test("1b. Un-truncatable top-of-card syntax diagnostic with >>> proposed window on 20-hunk .tsx batch + ±2L unique -OLD auto-snap", async (t) => {
  const root = makeTempDir("piece1b-diag-snap-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  // Build a 20-component .tsx file so a 20-hunk batch produces a large hunk ledger
  const blocks = [];
  for (let i = 1; i <= 20; i++) {
    blocks.push(
      `export function Card${i}(props: { label: string }) {`,
      `  const title${i} = props.label + "-${i}";`,
      `  return <section data-id="${i}"><span>{title${i}}</span></section>;`,
      `}`,
      "",
    );
  }
  const tsxPath = join(root, "Cards.tsx");
  const tsxOrig = blocks.join("\n") + "\n";
  writeFileSync(tsxPath, tsxOrig);
  const tsxTag = computeTag(tsxOrig);

  // 20 hunks: 19 valid + hunk #14 drops closing </section> / brace
  const hunks = [`[Cards.tsx#${tsxTag}]`];
  for (let i = 1; i <= 20; i++) {
    const startLine = (i - 1) * 5 + 2;
    if (i === 14) {
      hunks.push(
        `REPLACE ${startLine}..${startLine + 2}:`,
        `+  const title${i} = props.label + "-broken";`,
        `+  return <section data-id="${i}"><span>{title${i}}</span>;`,
      );
    } else {
      hunks.push(
        `REPLACE ${startLine}:`,
        `+  const title${i} = props.label + "-v2-${i}";`,
      );
    }
  }

  const res = await applyPatch({ cwd: root, patch: hunks.join("\n") });
  assert.equal(res.details.status, "error", res.text);
  assert.equal(readFileSync(tsxPath, "utf8"), tsxOrig, "disk must remain untouched");
  assert.doesNotMatch(res.text, /diagnostics truncated to text budget/i, "top-of-card syntax diagnostic must not be truncated");
  assert.match(res.text, /^Culprit hunk\(s\): #14\b/, `syntax diagnostic must appear at VERY TOP of output, got:\n${res.text.slice(0, 600)}`);
  assert.match(res.text, />>>\s+\d+:/, `expected >>> marker in ±3L proposed buffer window, got:\n${res.text.slice(0, 1200)}`);
  assert.match(res.text, new RegExp(`\\[Cards\\.tsx#${tsxTag}\\]`), "must include [path#CURRENT_HASH] compact disk anchor");
  assert.match(res.text, /REPLACE MATCH:/, "expected .tsx REPLACE MATCH: tip on bare REPLACE N..M: refusal");

  // ±2L unique -OLD auto-snap on hash-matched file
  const snapPath = join(root, "math.ts");
  const snapOrig = [
    "export function compute(a: number, b: number) {",
    "  const subtotal = a + b;",
    "  const tax = subtotal * 0.1;",
    "  const total = subtotal + tax;",
    "  return total;",
    "}",
    "",
  ].join("\n");
  writeFileSync(snapPath, snapOrig);
  const snapTag = computeTag(snapOrig);

  // Off-by-1 range: says REPLACE 2..4: (3 lines) but supplies 2 exact -OLD lines actually at lines 3..4!
  const snapRes = await applyPatch({
    cwd: root,
    patch: [
      `[math.ts#${snapTag}]`,
      "REPLACE 2..4:",
      "-  const tax = subtotal * 0.1;",
      "-  const total = subtotal + tax;",
      "+  const tax = subtotal * 0.15;",
      "+  const total = subtotal + tax;",
    ].join("\n"),
  });
  assert.equal(snapRes.details.status, "success", snapRes.text);
  assert.equal(snapRes.details.files[0].changes[0].status, "repaired", snapRes.text);
  assert.match(snapRes.text, /snapped REPLACE 2\.\.4 to unique -OLD match at 3\.\.4/, snapRes.text);
  const afterSnap = readFileSync(snapPath, "utf8");
  assert.match(afterSnap, /const subtotal = a \+ b;\n  const tax = subtotal \* 0\.15;\n  const total = subtotal \+ tax;/);
});

test("2. refs({ target, view: 'neighborhood' }) unwraps barrels and grants Turn-2 edit authority via SnapshotStore & replayBranch", async (t) => {
  const root = makeTempDir("piece1b-neighborhood-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "src", "types"), { recursive: true });
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo-nb", type: "module" }));
  writeFileSync(
    join(root, "src", "types", "order.ts"),
    [
      "export interface OrderInput {",
      "  itemCount: number;",
      "  unitPrice: number;",
      "}",
      "export interface OrderQuote {",
      "  total: number;",
      "}",
      "",
    ].join("\n"),
  );
  // Barrel re-exporting types
  writeFileSync(join(root, "src", "types", "index.ts"), 'export * from "./order.ts";\n');
  // Owner implementation importing types through barrel
  writeFileSync(
    join(root, "src", "pricing.ts"),
    [
      'import type { OrderInput, OrderQuote } from "./types/index.ts";',
      "",
      "export function calculateOrderQuote(input: OrderInput): OrderQuote {",
      "  return { total: input.itemCount * input.unitPrice };",
      "}",
      "",
    ].join("\n"),
  );
  // Package barrel re-exporting owner symbol
  writeFileSync(join(root, "src", "index.ts"), 'export { calculateOrderQuote } from "./pricing.ts";\n');
  // Production caller importing through src/index.ts barrel!
  writeFileSync(
    join(root, "src", "checkout.ts"),
    [
      'import { calculateOrderQuote } from "./index.ts";',
      "",
      "export function runCheckout(qty: number, price: number): number {",
      "  const quote = calculateOrderQuote({ itemCount: qty, unitPrice: price });",
      "  return quote.total;",
      "}",
      "",
    ].join("\n"),
  );
  // Same-package ADR
  writeFileSync(
    join(root, "docs", "decisions", "ADR-001-pricing.md"),
    [
      "---",
      "status: active",
      "code: [src/pricing.ts]",
      "---",
      "# ADR-001 Pricing",
      "calculateOrderQuote MUST always return non-negative totals.",
      "",
    ].join("\n"),
  );

  const pi = makeFakePi();
  registerRefsTool(pi);
  registerEditTool(pi);
  const refsTool = pi.tool("refs");
  const editTool = pi.tool("edit");

  const branchEntries = [];
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "piece1b-nb-sess",
      getCwd: () => root,
      getBranch: () => branchEntries,
    },
  };

  const nbRes = await refsTool.execute("refs-nb-1", { target: "src/pricing.ts:calculateOrderQuote", view: "neighborhood" }, undefined, undefined, ctx);
  assert.notEqual(nbRes.isError, true, nbRes.content[0].text);
  const nbText = nbRes.content[0].text;
  assert.match(nbText, /\[refs: src\/pricing\.ts:calculateOrderQuote \| view: neighborhood\]/);
  // Unwrapped 1-hop type from src/types/order.ts (NOT barrel src/types/index.ts!)
  assert.match(nbText, /src\/types\/order\.ts#[0-9A-F]{8}/, `expected unwrapped type from src/types/order.ts, got:\n${nbText}`);
  // Unwrapped prod caller src/checkout.ts through src/index.ts barrel!
  assert.match(nbText, /src\/checkout\.ts#[0-9A-F]{8}/, `expected barrel-unwrapped caller src/checkout.ts, got:\n${nbText}`);
  assert.match(nbText, /via src\/index\.ts/, `expected barrel provenance 'via src/index.ts', got:\n${nbText}`);
  assert.match(nbText, /in runCheckout/, `expected enclosing symbol 'runCheckout', got:\n${nbText}`);
  // details.seen populated for SnapshotStore / replayBranch
  assert.ok(Array.isArray(nbRes.details?.seen) && nbRes.details.seen.length >= 3, "expected owner + types + caller in details.seen");

  // Record tool result in branch entries, then CLEAR in-memory snapshots to prove cold replayBranch works for toolName==="refs"!
  branchEntries.push({
    type: "message",
    message: { role: "toolResult", toolName: "refs", isError: false, details: nbRes.details },
  });
  snapshots.clear();

  const callerHashMatch = /\[src\/checkout\.ts#([0-9A-F]{8})\]/.exec(nbText);
  assert.ok(callerHashMatch, `expected [src/checkout.ts#HASH] in neighborhood output:\n${nbText}`);
  const callerTag = callerHashMatch[1];

  // Immediate Turn-2 edit on [src/checkout.ts#HASH] without calling read() first!
  const editRes = await editTool.execute(
    "edit-after-refs-1",
    {
      input: [
        `[src/checkout.ts#${callerTag}]`,
        "REPLACE MATCH:",
        "-  return quote.total;",
        "+  return Math.max(0, quote.total);",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editRes.isError, true, editRes.content[0].text);
  assert.equal(editRes.details.status, "success", editRes.content[0].text);
  assert.match(readFileSync(join(root, "src", "checkout.ts"), "utf8"), /Math\.max\(0, quote\.total\)/);
});

test("3. read('extensions/shell/index.ts:1..30') has 0 websift ADR leaks in [Edges]/[ADR]", async () => {
  invalidateEdgesCache();
  clearEdgesFooterShown();
  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tool("read");

  const res = await readTool.execute(
    "read-shell-index",
    { path: "extensions/shell/index.ts:1..30" },
    undefined,
    undefined,
    { cwd: REPO_ROOT, sessionManager: { getSessionId: () => "piece1b-shell-leak-test" } },
  );
  assert.notEqual(res.isError, true, res.content[0].text);
  const text = res.content[0].text;
  const edgesIdx = text.indexOf("[Edges]");
  const footer = edgesIdx >= 0 ? text.slice(edgesIdx) : "";
  assert.doesNotMatch(footer, /websift/i, `websift ADR leaked into extensions/shell/index.ts edges:\n${footer}`);

  // Also verify symbol-keyed hasShownEdgesFooter
  const p = "/tmp/fake-symbol-key.ts";
  clearEdgesFooterShown(p);
  markEdgesFooterShown("s-sym", p, "alpha");
  assert.equal(hasShownEdgesFooter("s-sym", p, "alpha"), true);
  assert.equal(hasShownEdgesFooter("s-sym", p, "beta"), false);
  clearEdgesFooterShown(p);
  assert.equal(hasShownEdgesFooter("s-sym", p, "alpha"), false);
});

test("4. docs_search frontmatter headers, 3-hop ADR-014 -> ADR-047 -> RFC-089 closure, !catalog/** exclusion, queries[], and exhaustiveLiteralZero", async (t) => {
  const root = makeTempDir("piece1b-vault-");
  t.after(() => { clearDocsSearchCaches(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "adrs"), { recursive: true });
  mkdirSync(join(root, "rfcs"), { recursive: true });
  mkdirSync(join(root, "catalog"), { recursive: true });

  writeFileSync(
    join(root, "adrs", "ADR-014.md"),
    [
      "---",
      "status: superseded",
      "owns: legacy token expiry policy",
      "superseded_by: ADR-047",
      "updated: 2025-01-10",
      "---",
      "# ADR-014 Legacy Token Expiry",
      "Session tokens expire after 24 hours under the legacy zebra-token policy.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "adrs", "ADR-047.md"),
    [
      "---",
      "status: superseded",
      "owns: sliding window refresh policy",
      "supersedes: ADR-014",
      "superseded_by: RFC-089",
      "updated: 2025-06-15",
      "---",
      "# ADR-047 Sliding Window Refresh",
      "Replaces fixed expiry with sliding refresh windows. See [[RFC-089]].",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "rfcs", "RFC-089.md"),
    [
      "---",
      "status: active",
      "owns: cryptographic rotating sessions",
      "supersedes: ADR-047",
      "amends: ADR-014",
      "updated: 2026-02-01",
      "---",
      "# RFC-089 Cryptographic Rotating Sessions",
      "Active normative rule: all sessions MUST use rotating Ed25519 keys with 15-minute TTL.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "catalog", "noise.md"),
    [
      "---",
      "status: active",
      "---",
      "# Catalog Noise",
      "Unrelated catalog entry mentioning zebra-token policy for exclusion testing.",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "adrs", "ADR-099.md"),
    [
      "---",
      "status: active",
      "owns: rate limiting",
      "updated: 2026-03-01",
      "---",
      "# ADR-099 Rate Limiting",
      "Burst rate limiting caps API requests at 120 rpm per tenant.",
      "",
    ].join("\n"),
  );

  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tool("docs_search");
  const ctx = { cwd: root };

  // 4a. 3-hop supersession closure ADR-014 -> ADR-047 -> RFC-089 + !catalog/** exclusion + frontmatter headers
  const chainRes = await docsTool.execute(
    "ds-chain",
    { query: "zebra-token policy", glob: "!catalog/**" },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(chainRes.isError, true, chainRes.content[0].text);
  const chainText = chainRes.content[0].text;
  const sc = chainRes.structuredContent;
  assert.equal(sc.closureComplete, true, `expected closureComplete=true:\n${chainText}`);
  assert.ok(sc.corpus && sc.corpus.excludedByGlob >= 1, `expected excludedByGlob >= 1, got: ${JSON.stringify(sc.corpus)}`);
  assert.equal(sc.corpus.totalDocsInScope, 4, `expected 4 in-scope docs after !catalog/**, got: ${JSON.stringify(sc.corpus)}`);
  const hitPaths = sc.hits.map(h => h.path);
  assert.ok(hitPaths.includes("adrs/ADR-014.md"), `expected ADR-014.md in hits: ${hitPaths}`);
  assert.ok(hitPaths.includes("adrs/ADR-047.md"), `expected 2nd-hop ADR-047.md in hits: ${hitPaths}`);
  assert.ok(hitPaths.includes("rfcs/RFC-089.md"), `expected 3rd-hop RFC-089.md in hits: ${hitPaths}`);
  assert.ok(!hitPaths.some(p => p.startsWith("catalog/")), `catalog/ must be excluded by !catalog/**: ${hitPaths}`);
  assert.match(chainText, /status=superseded/, chainText);
  assert.match(chainText, /superseded_by=ADR-047/, chainText);
  assert.match(chainText, /amends=ADR-014/, chainText);
  assert.match(chainText, /\[closure_complete: true\]/, chainText);

  // 4b. Multi-query batching (`queries: [...]`)
  const batchRes = await docsTool.execute(
    "ds-batch",
    { queries: ["zebra-token", "burst rate limiting"], glob: "!catalog/**" },
    undefined,
    undefined,
    ctx,
  );
  const batchPaths = batchRes.structuredContent.hits.map(h => h.path);
  assert.ok(batchPaths.includes("adrs/ADR-014.md"), `expected ADR-014.md in batched queries: ${batchPaths}`);
  assert.ok(batchPaths.includes("adrs/ADR-099.md"), `expected ADR-099.md in batched queries: ${batchPaths}`);
  assert.deepEqual(batchRes.structuredContent.queries, ["zebra-token", "burst rate limiting"]);

  // 4c. Exhaustive literal zero proof
  const zeroRes = await docsTool.execute(
    "ds-zero",
    { query: "nonexistent_quantum_flux_capacitor_999", glob: "!catalog/**" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(zeroRes.structuredContent.hits.length, 0);
  assert.equal(zeroRes.structuredContent.corpus?.exhaustiveLiteralZero, true, `expected exhaustiveLiteralZero=true: ${JSON.stringify(zeroRes.structuredContent.corpus)}`);
  assert.match(zeroRes.content[0].text, /exhaustiveLiteralZero=true/);
});

test("5. Uniform cwd on write/diff/lsp_validate + non-throwing past-EOF read in codemode + grep binary exclusion & export scope header", async (t) => {
  const outer = makeTempDir("piece1b-outer-");
  const sub = join(outer, "subrepo");
  mkdirSync(join(sub, "src"), { recursive: true });
  t.after(() => { snapshots.clear(); rmSync(outer, { recursive: true, force: true }); });

  initGitRepo(sub);
  writeFileSync(join(sub, "src", "app.ts"), "export function greet(name: string) {\n  return `hi ${name}`;\n}\n");
  execFileSync("git", ["add", "."], { cwd: sub });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: sub });

  const pi = makeFakePi();
  const codemodeCallIds = new Set(["cm-read-eof"]);
  registerWriteTool(pi);
  registerDiffTool(pi);
  registerLspValidateTool(pi);
  registerReadTool(pi, undefined, { isCodemodeCall: id => codemodeCallIds.has(id) });
  registerGrepTool(pi);

  const writeTool = pi.tool("write");
  const diffTool = pi.tool("diff");
  const lspTool = pi.tool("lsp_validate");
  const readTool = pi.tool("read");
  const grepTool = pi.tool("grep");

  // 5a. write({ cwd, path, content }) resolves relative to cwd (not ctx.cwd!)
  const wRes = await writeTool.execute("w-cwd", { cwd: sub, path: "src/created.ts", content: "export const ok = true;\n" }, undefined, undefined, { cwd: outer });
  assert.notEqual(wRes.isError, true, wRes.content[0].text);
  assert.equal(readFileSync(join(sub, "src", "created.ts"), "utf8"), "export const ok = true;\n");

  // 5b. diff({ cwd, view: "summary" }) resolves repo via cwd alias
  const dRes = await diffTool.execute("d-cwd", { cwd: sub, view: "summary" }, undefined, undefined, { cwd: outer });
  assert.notEqual(dRes.isError, true, dRes.content[0].text);
  assert.match(dRes.content[0].text, /src\/created\.ts/, dRes.content[0].text);

  // 5c. lsp_validate({ cwd, paths }) accepts cwd without validation error
  const lRes = await lspTool.execute("l-cwd", { cwd: sub, paths: ["src/created.ts"] }, undefined, undefined, { cwd: outer });
  assert.doesNotMatch(lRes.content[0].text, /INVALID CALL/i, lRes.content[0].text);

  // 5d. Non-throwing past-EOF read inside codemode (ok: false, status: "warning", eofLines: 3)
  const eofRes = await readTool.execute("cm-read-eof", { path: "src/app.ts:99..120" }, undefined, undefined, { cwd: sub });
  assert.notEqual(eofRes.isError, true, "codemode past-EOF read must NOT set isError:true");
  assert.equal(eofRes.structuredContent.ok, false);
  assert.equal(eofRes.structuredContent.status, "warning");
  assert.equal(eofRes.structuredContent.eofLines, 3);

  // 5e. grep: export prefix on AST scope headers + compiled binary artifacts do not downgrade [EXHAUSTIVE] to [PARTIAL]
  mkdirSync(join(sub, "native", "pi-nav", "bin"), { recursive: true });
  writeFileSync(join(sub, "native", "pi-nav", "bin", "pi_nav.darwin-arm64.node"), Buffer.from([0, 1, 2, 0, 0x7f, 0x45, 0x4c, 0x46]));
  const gRes = await grepTool.execute("g-exp", { pattern: "greet", output: "matches" }, undefined, undefined, { cwd: sub });
  const gText = gRes.content[0].text;
  assert.match(gText, /\[EXHAUSTIVE\]/, `compiled .node binary must not downgrade grep to [PARTIAL]:\n${gText}`);
  assert.match(gText, /\[1\.\.3\]: export function greet/, `expected 'export ' prefix in AST scope header:\n${gText}`);

  // 5f. Full-repo + paths[] batch missing-path fuzzy recovery
  mkdirSync(join(sub, "src", "moved", "deep"), { recursive: true });
  writeFileSync(join(sub, "src", "moved", "deep", "targetWidget.ts"), "export const widgetId = 7;\n");
  const singleMiss = await readTool.execute("r-miss-1", { path: "old/location/targetWidget.ts" }, undefined, undefined, { cwd: sub });
  assert.match(singleMiss.content[0].text, /src\/moved\/deep\/targetWidget\.ts/, singleMiss.content[0].text);
  const batchMiss = await readTool.execute("r-miss-batch", { paths: ["src/app.ts:1..2", "old/location/targetWidget.ts"] }, undefined, undefined, { cwd: sub });
  assert.match(batchMiss.content[0].text, /src\/moved\/deep\/targetWidget\.ts/, batchMiss.content[0].text);

  // 5g. full:true hitting token/byte ceiling appends exact remaining line range + remaining symbol index
  const bigLines = [];
  for (let i = 1; i <= 450; i++) {
    bigLines.push(
      `export function bigFn${i}() {`,
      `  return "${"x".repeat(95)}-${i}";`,
      `}`,
    );
  }
  writeFileSync(join(sub, "src", "big.ts"), bigLines.join("\n") + "\n");
  const bigRes = await readTool.execute("r-big-full", { path: "src/big.ts", full: true }, undefined, undefined, { cwd: sub });
  assert.match(bigRes.content[0].text, /continue: read\("src\/big\.ts:\d+\.\.1350"\)/, bigRes.content[0].text.slice(-500));
  assert.match(bigRes.content[0].text, /Remaining symbols \(\d+\.\.1350\):.*bigFn/, bigRes.content[0].text.slice(-500));
});

test("6. Colon schism elimination (refs 'a.ts::fn' default-smart neighborhood + Turn-2 edit, view:'flat', read 'a.ts:fn' single-colon alias) & auto-state refs('cm-store.json' / 'localStorage.auth')", async (t) => {
  const root = makeTempDir("piece1b-ergonomics-");
  t.after(() => { snapshots.clear(); clearDocsSearchCaches(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "src", "types"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "demo-ergo", type: "module" }));
  writeFileSync(
    join(root, "src", "types", "quote.ts"),
    [
      "export interface QuoteReq {",
      "  qty: number;",
      "  cents: number;",
      "}",
      "export interface QuoteRes {",
      "  totalCents: number;",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "src", "types", "index.ts"), 'export * from "./quote.ts";\n');
  writeFileSync(
    join(root, "src", "engine.ts"),
    [
      'import type { QuoteReq, QuoteRes } from "./types/index.ts";',
      "",
      "export function computeQuote(req: QuoteReq): QuoteRes {",
      "  return { totalCents: req.qty * req.cents };",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(root, "src", "index.ts"), 'export { computeQuote } from "./engine.ts";\n');
  writeFileSync(
    join(root, "src", "handler.ts"),
    [
      'import { computeQuote } from "./index.ts";',
      "",
      "export function handleOrder(qty: number, cents: number): number {",
      "  const res = computeQuote({ qty, cents });",
      "  return res.totalCents;",
      "}",
      "",
    ].join("\n"),
  );
  // Shared state writers/readers for cm-store.json and localStorage.auth
  writeFileSync(
    join(root, "src", "store-writer.ts"),
    [
      'import { writeFileSync } from "node:fs";',
      "export function flushStore(payload: unknown) {",
      '  setInterval(() => writeFileSync("cm-store.json", JSON.stringify(payload)), 5000);',
      "}",
      "export function saveAuthToken(tok: string) {",
      '  localStorage.setItem("auth", tok);',
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "src", "store-reader.ts"),
    [
      'import { readFileSync } from "node:fs";',
      "export function loadStore() {",
      '  return JSON.parse(readFileSync("cm-store.json", "utf8"));',
      "}",
      "export function readAuthToken() {",
      '  return localStorage.getItem("auth");',
      "}",
      "",
    ].join("\n"),
  );

  const pi = makeFakePi();
  registerRefsTool(pi);
  registerReadTool(pi);
  registerEditTool(pi);
  const refsTool = pi.tool("refs");
  const readTool = pi.tool("read");
  const editTool = pi.tool("edit");

  const branchEntries = [];
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => "piece1b-ergo-sess",
      getCwd: () => root,
      getBranch: () => branchEntries,
    },
  };

  // 6a. Default refs("src/engine.ts::computeQuote") (no view!) normalizes :: -> :, enriches neighborhood, preserves imports/callers/docs, and authorizes Turn-2 edit!
  const defRefs = await refsTool.execute("refs-def-sym", { target: "src/engine.ts::computeQuote" }, undefined, undefined, ctx);
  assert.notEqual(defRefs.isError, true, defRefs.content[0].text);
  const defSc = defRefs.structuredContent;
  const defText = defRefs.content[0].text;
  assert.equal(defSc.ok, true);
  assert.equal(defSc.target, "src/engine.ts:computeQuote", "double colon :: must normalize identically to :");
  assert.ok(defSc.imports, "top-level imports must remain intact");
  assert.ok(defSc.callers, "top-level callers must remain intact");
  assert.ok(defSc.docs, "top-level docs must remain intact");
  assert.ok(defSc.neighborhood?.ok, "default symbol refs must auto-enrich with neighborhood");
  assert.match(defText, /src\/types\/quote\.ts#[0-9A-F]{8}/, `expected unwrapped 1-hop type in default symbol refs:\n${defText}`);
  assert.match(defText, /src\/handler\.ts#[0-9A-F]{8}/, `expected barrel-unwrapped caller window in default symbol refs:\n${defText}`);
  assert.ok(Array.isArray(defRefs.details?.seen) && defRefs.details.seen.length >= 3, "details.seen must register owner/types/callers");

  // Verify cold replayBranch Turn-2 edit on [src/handler.ts#HASH] works immediately!
  branchEntries.push({
    type: "message",
    message: { role: "toolResult", toolName: "refs", isError: false, details: defRefs.details },
  });
  snapshots.clear();
  const handlerHash = /\[src\/handler\.ts#([0-9A-F]{8})\]/.exec(defText)?.[1];
  assert.ok(handlerHash, `expected [src/handler.ts#HASH] in default symbol refs:\n${defText}`);
  const editRes = await editTool.execute(
    "edit-after-default-refs",
    {
      input: [
        `[src/handler.ts#${handlerHash}]`,
        "REPLACE MATCH:",
        "-  return res.totalCents;",
        "+  return Math.max(0, res.totalCents);",
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(editRes.details.status, "success", editRes.content[0].text);
  assert.match(readFileSync(join(root, "src", "handler.ts"), "utf8"), /Math\.max\(0, res\.totalCents\)/);

  // 6b. view: "flat" opts out of causal neighborhood enrichment
  const flatRefs = await refsTool.execute("refs-flat", { target: "src/engine.ts::computeQuote", view: "flat" }, undefined, undefined, ctx);
  assert.equal(flatRefs.structuredContent.ok, true);
  assert.equal(flatRefs.structuredContent.neighborhood, undefined, "view:'flat' must opt out of neighborhood enrichment");

  // 6c. read("src/engine.ts:computeQuote") single-colon symbol alias works identically to ::computeQuote
  const singleColonRead = await readTool.execute("read-single-colon", { path: "src/engine.ts:computeQuote" }, undefined, undefined, ctx);
  const doubleColonRead = await readTool.execute("read-double-colon", { path: "src/engine.ts::computeQuote" }, undefined, undefined, ctx);
  assert.notEqual(singleColonRead.isError, true, singleColonRead.content[0].text);
  assert.match(singleColonRead.content[0].text, /export function computeQuote/);
  assert.match(singleColonRead.content[0].text, /\[Connected\]/, "single-colon symbol read must attach [Connected] footer");
  assert.equal(singleColonRead.structuredContent.rawText, doubleColonRead.structuredContent.rawText, "single : and :: symbol reads must deliver identical bytes");

  // :full and :raw remain reserved keywords (NOT treated as symbols)
  const fullRead = await readTool.execute("read-full-kw", { path: "src/engine.ts:full" }, undefined, undefined, ctx);
  assert.equal(fullRead.structuredContent.full, true);
  const rawRead = await readTool.execute("read-raw-kw", { path: "src/engine.ts:raw" }, undefined, undefined, ctx);
  assert.equal(rawRead.structuredContent.raw, true);

  // 6d. Auto-detected state targets without passing view: "state"
  const jsonState = await refsTool.execute("refs-json-state", { target: "cm-store.json" }, undefined, undefined, ctx);
  assert.notEqual(jsonState.isError, true, jsonState.content[0].text);
  assert.equal(jsonState.structuredContent.ok, true);
  assert.ok(jsonState.structuredContent.state, "refs('cm-store.json') must auto-attach state map");
  assert.ok(jsonState.structuredContent.state.writers.some(w => w.path === "src/store-writer.ts"), `expected writer in cm-store.json state:\n${jsonState.content[0].text}`);
  assert.ok(jsonState.structuredContent.state.readers.some(r => r.path === "src/store-reader.ts"), `expected reader in cm-store.json state:\n${jsonState.content[0].text}`);
  assert.match(jsonState.content[0].text, /timer\/interval/, jsonState.content[0].text);

  const storageState = await refsTool.execute("refs-storage-state", { target: "localStorage.auth" }, undefined, undefined, ctx);
  assert.notEqual(storageState.isError, true, storageState.content[0].text);
  assert.equal(storageState.structuredContent.ok, true);
  assert.ok(storageState.structuredContent.state.writers.some(w => w.path === "src/store-writer.ts"), `expected writer in localStorage.auth state:\n${storageState.content[0].text}`);
  assert.ok(storageState.structuredContent.state.readers.some(r => r.path === "src/store-reader.ts"), `expected reader in localStorage.auth state:\n${storageState.content[0].text}`);
});

test("7. Default docs_search emits [ACTIVE] and [SUPERSEDED BY ...] badges from YAML frontmatter without view:'claims'", async (t) => {
  const root = makeTempDir("piece1b-docs-badges-");
  t.after(() => { clearDocsSearchCaches(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "adrs"), { recursive: true });
  writeFileSync(
    join(root, "adrs", "ADR-010.md"),
    "---\nstatus: superseded\nsuperseded_by: ADR-020\n---\n# ADR-010 Old Cache\nOld mango-cache TTL was 10 minutes.\n",
  );
  writeFileSync(
    join(root, "adrs", "ADR-020.md"),
    "---\nstatus: active\nsupersedes: ADR-010\n---\n# ADR-020 New Cache\nNew mango-cache TTL is 60 seconds.\n",
  );

  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tool("docs_search");
  const res = await docsTool.execute("ds-badges", { query: "mango-cache TTL" }, undefined, undefined, { cwd: root });
  assert.notEqual(res.isError, true, res.content[0].text);
  const text = res.content[0].text;
  assert.match(text, /\[ACTIVE\] /, `expected [ACTIVE] badge on default docs_search:\n${text}`);
  assert.match(text, /\[SUPERSEDED BY adrs\/ADR-020\.md\] /, `expected [SUPERSEDED BY adrs/ADR-020.md] badge on default docs_search:\n${text}`);
});

test("8. F4 (2 MiB syntax-guard cap on >300 KB .ts file) & F2 (REPLACE MATCH match_not_found nearest fuzzy candidate diff hint)", async (t) => {
  const root = makeTempDir("piece1b-f2-f4-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  // F4: Build a >300 KB valid .ts file (above old 256 KiB cap, well below new 2 MiB cap)
  const padLines = [];
  for (let i = 1; i <= 3200; i++) {
    padLines.push(`export const entry_${i} = "${"v".repeat(80)}-${i}";`);
  }
  padLines.push("export function tailCheck(n: number): number {", "  return n + 1;", "}");
  const largeTs = padLines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(largeTs, "utf8") > 300 * 1024, "fixture must exceed 300 KB");
  const largePath = join(root, "large-adapter.ts");
  writeFileSync(largePath, largeTs);
  const largeTag = computeTag(largeTs);

  const syntaxRefused = await applyPatch({
    cwd: root,
    patch: [
      `[large-adapter.ts#${largeTag}]`,
      "REPLACE MATCH:",
      "-  return n + 1;",
      "+  return n + ;",
    ].join("\n"),
  });
  assert.equal(syntaxRefused.details.status, "error", syntaxRefused.text);
  assert.match(syntaxRefused.text, /syntax_regression_refused/, `>300 KB .ts file MUST trigger syntax_regression_refused:\n${syntaxRefused.text}`);
  assert.doesNotMatch(syntaxRefused.text, /Syntax check unavailable/i);
  assert.equal(readFileSync(largePath, "utf8"), largeTs, "disk must remain untouched on syntax_regression_refused");

  // F2: REPLACE MATCH match_not_found prints compact Nearest candidate at L<start>..<end>: (<=12 lines) highlighting exact differing lines
  const samplePath = join(root, "service.ts");
  const sampleOrig = [
    "export function formatBanner(user: string): string {",
    "  const prefix = 'Hello, ';",
    "  // greeting body",
    "  const suffix = '!';",
    "  return prefix + user + suffix;",
    "}",
    "",
  ].join("\n");
  writeFileSync(samplePath, sampleOrig);
  const sampleTag = computeTag(sampleOrig);

  // Case 1: Wrong quotes + wrong indentation
  const quoteIndentMiss = await applyPatch({
    cwd: root,
    patch: [
      `[service.ts#${sampleTag}]`,
      "REPLACE MATCH:",
      '-    const prefix = "Hello, ";',
      "-  // greeting body",
      "-  const suffix = '!';",
      "+  const prefix = 'Hi, ';",
    ].join("\n"),
  });
  assert.equal(quoteIndentMiss.details.status, "error", quoteIndentMiss.text);
  assert.match(quoteIndentMiss.text, /match_not_found/);
  assert.match(quoteIndentMiss.text, /Nearest candidate at L2\.\.4:/, `expected Nearest candidate at L2..4:\n${quoteIndentMiss.text}`);
  assert.match(quoteIndentMiss.text, />>> 2:.*quote\/spacing differs/, `expected highlighted line 2 diff:\n${quoteIndentMiss.text}`);
  assert.equal(readFileSync(samplePath, "utf8"), sampleOrig);

  // Case 2: Missing line in -OLD (agent omitted the comment line on L3)
  const missingLineMiss = await applyPatch({
    cwd: root,
    patch: [
      `[service.ts#${sampleTag}]`,
      "REPLACE MATCH:",
      "-  const prefix = 'Hello, ';",
      "-  const suffix = '!';",
      "+  const prefix = 'Hi, ';",
      "+  const suffix = '?';",
    ].join("\n"),
  });
  assert.equal(missingLineMiss.details.status, "error", missingLineMiss.text);
  assert.match(missingLineMiss.text, /Nearest candidate at L2\.\.4:/, `expected Nearest candidate at L2..4 for missing line:\n${missingLineMiss.text}`);
  assert.match(missingLineMiss.text, />>> 3:.*extra line on disk/, `expected highlighted extra line 3:\n${missingLineMiss.text}`);
});

// ---------------------------------------------------------------------------
// 9. High-SNR Output Tweaks: match_ambiguous neighbor context, refs prod/test
//    split & prod-first ordering, edit.verify first-error anchoring, compact docs_search header
// ---------------------------------------------------------------------------
test("9. High-SNR output tweaks: match_ambiguous neighbor context, refs prod/test header, edit.verify error anchoring, compact docs_search header", async (t) => {
  const root = makeTempDir("piece1b-highsnr-");
  t.after(() => {
    snapshots.clear();
    clearDocsSearchCaches();
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, ".git"), { recursive: true });

  // 9a. match_ambiguous appends 1 distinguishing neighbor line per match site (capped at 4 sites)
  const ambigPath = join(root, "handlers.ts");
  const ambigSrc = [
    "export function alphaHandler() {",
    "  return ok();",
    "}",
    "export function betaHandler() {",
    "  return ok();",
    "}",
    "export function gammaHandler() {",
    "  return ok();",
    "}",
    "export function deltaHandler() {",
    "  return ok();",
    "}",
    "export function epsilonHandler() {",
    "  return ok();",
    "}",
    "",
  ].join("\n");
  writeFileSync(ambigPath, ambigSrc);
  const ambigTag = computeTag(ambigSrc);
  const ambigRes = await applyPatch({
    cwd: root,
    patch: `[handlers.ts#${ambigTag}]\nREPLACE MATCH:\n-  return ok();\n+  return updated();`,
  });
  assert.equal(ambigRes.details.status, "error");
  assert.match(ambigRes.text, /match_ambiguous; handlers\.ts \(edit input line 2\): matched at lines 2 and 5 and 8 and 11 and 14/);
  assert.match(ambigRes.text, /L2 \(near L1: export function alphaHandler\(\) \{\)/);
  assert.match(ambigRes.text, /L5 \(near L4: export function betaHandler\(\) \{\)/);
  assert.match(ambigRes.text, /L8 \(near L7: export function gammaHandler\(\) \{\)/);
  assert.match(ambigRes.text, /L11 \(near L10: export function deltaHandler\(\) \{\)/);
  assert.match(ambigRes.text, /\+1 more match site/);

  // 9b. refs sorts production callers ahead of test callers & emits prod/test split in Callers (...) header
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(join(root, "src", "core.ts"), "export function computeTax(n: number): number { return n * 0.2; }\n");
  writeFileSync(join(root, "tests", "a-core.test.ts"), "import { computeTax } from '../src/core.ts';\nexport const t1 = computeTax(10);\n");
  writeFileSync(join(root, "src", "z-billing.ts"), "import { computeTax } from './core.ts';\nexport const b1 = computeTax(50);\n");

  const pi = makeFakePi();
  registerRefsTool(pi);
  registerDocsSearchTool(pi);
  const refsTool = pi.tool("refs");
  const refsRes = await refsTool.execute("r-prod-test", { target: "src/core.ts:computeTax", view: "flat" }, undefined, undefined, { cwd: root });
  const refsText = refsRes.content[0].text;
  assert.match(refsText, /Callers \(2\/2 · 1 prod, 1 test/, `expected prod/test split in Callers header:\n${refsText}`);
  const prodIdx = refsText.indexOf("src/z-billing.ts");
  const testIdx = refsText.indexOf("tests/a-core.test.ts");
  assert.ok(prodIdx >= 0 && testIdx >= 0 && prodIdx < testIdx, `prod caller must sort ahead of test caller:\n${refsText}`);

  // 9c. edit.verify anchors >4 KB failing output 5 lines before first FAIL/Error line + 1.5 KB tail
  const bannerLines = Array.from({ length: 120 }, (_, i) => `info: passing setup step ${String(i + 1).padStart(3, "0")} — ${"ok ".repeat(15)}`);
  const failureBlock = [
    "context-line-before-1",
    "context-line-before-2",
    "context-line-before-3",
    "context-line-before-4",
    "context-line-before-5",
    "✖ AssertionError: expected 42 to equal 99 (FIRST_FAILURE_ANCHOR)",
    "  at src/core.ts:1:1",
  ];
  const middleLines = Array.from({ length: 80 }, (_, i) => `verbose stack trace detail ${i} ${"x".repeat(45)}`);
  const tailSummary = "FINAL SUMMARY: 1 failed, 120 passed (TAIL_SENTINEL)";
  const bigFailOutput = [...bannerLines, ...failureBlock, ...middleLines, tailSummary].join("\n");
  assert.ok(bigFailOutput.length > 8_000);
  const anchored = boundVerifyOutput(bigFailOutput, false);
  assert.match(anchored, /leading line\(s\) omitted/);
  assert.match(anchored, /context-line-before-1/, "must include 5 lines of context before first error");
  assert.match(anchored, /FIRST_FAILURE_ANCHOR/, "must keep first failing error instead of burying it in omitted middle");
  assert.match(anchored, /TAIL_SENTINEL/, "must retain final 1.5 KB summary tail");

  // 9d. docs_search emits compact 2-line header preserving required contract tokens
  const navHome = makeTempDir("piece1b-highsnr-nav-");
  const prevNavHome = process.env.PI_NAV_HOME;
  const prevNoS1 = process.env.PI_NAV_DISABLE_S1;
  process.env.PI_NAV_HOME = navHome;
  process.env.PI_NAV_DISABLE_S1 = "1";
  t.after(() => {
    if (prevNavHome === undefined) delete process.env.PI_NAV_HOME;
    else process.env.PI_NAV_HOME = prevNavHome;
    if (prevNoS1 === undefined) delete process.env.PI_NAV_DISABLE_S1;
    else process.env.PI_NAV_DISABLE_S1 = prevNoS1;
    rmSync(navHome, { recursive: true, force: true });
  });
  writeFileSync(join(root, "ARCHITECTURE.md"), "---\nstatus: active\n---\n# Architecture\n\n## Caching Policy\nAll cache keys use canonical SHA-256 digests.\n");
  const docsTool = pi.tool("docs_search");
  const dsRes = await docsTool.execute("ds-compact", { query: "caching policy digests" }, undefined, undefined, { cwd: root });
  const dsText = dsRes.content[0].text;
  const headerBlock = dsText.split("\n\n")[0] ?? "";
  const headerLines = headerBlock.split("\n");
  assert.doesNotMatch(headerBlock, /^Ranking:|^Generation:|^Coverage:|^\[Closure:|^Answerability:|^Frontmatter:/m, `redundant telemetry lines must be condensed:\n${headerBlock}`);
  assert.equal(headerLines.length, 2, `expected crisp 2-line docs_search header:\n${headerBlock}`);
  assert.match(headerLines[0] ?? "", /^Docs search: .* · (?:lexical|hybrid) · .* · page 1\/1/);
  assert.match(headerLines[1] ?? "", /^Corpus: .*\[closure_complete: true\]/);
});

test("10. [Blocker 1] ::raw / ::RaW selects actual AST symbol or Markdown heading when present and falls back to raw:true when absent; single :raw is always raw:true", async (t) => {
  const root = makeTempDir("piece1b-b1-raw-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "has-raw.ts"), "export function raw(x: string): string {\n  return x.trim();\n}\n\nexport const unrelated = 99;\n");
  writeFileSync(join(root, "src", "no-raw.ts"), "export function helper(): number {\n  return 1;\n}\n");
  writeFileSync(join(root, "GUIDE.md"), "# Guide\n\n## RaW\nInside raw heading.\n\n## Tail\nAfter tail.\n");
  writeFileSync(join(root, "README.md"), "# Readme\nJust plain docs.\n");

  const pi = makeFakePi();
  registerReadTool(pi);
  const readTool = pi.tool("read");
  const ctx = { cwd: root };

  // Code file WITH function raw(): ::raw selects symbol, :raw dumps whole file raw
  const symRaw = await readTool.execute("b1-sym-raw", { path: "src/has-raw.ts::raw" }, undefined, undefined, ctx);
  assert.equal(symRaw.structuredContent.ok, true);
  assert.notEqual(symRaw.structuredContent.raw, true, "::raw must select function raw() rather than raw dump");
  assert.match(symRaw.content[0].text, /export function raw\(/);
  assert.doesNotMatch(symRaw.content[0].text, /unrelated = 99/);

  const singleRaw = await readTool.execute("b1-single-raw", { path: "src/has-raw.ts:raw" }, undefined, undefined, ctx);
  assert.equal(singleRaw.structuredContent.raw, true, "single :raw must ALWAYS be raw:true");
  assert.match(singleRaw.content[0].text, /unrelated = 99/);

  // Code file WITHOUT function raw(): ::raw falls back to raw:true
  const fallbackCodeRaw = await readTool.execute("b1-no-raw-code", { path: "src/no-raw.ts::raw" }, undefined, undefined, ctx);
  assert.equal(fallbackCodeRaw.structuredContent.raw, true);
  assert.match(fallbackCodeRaw.content[0].text, /export function helper/);

  // Markdown file WITH ## RaW: ::RaW selects heading section, :raw dumps whole file raw
  const mdHeading = await readTool.execute("b1-md-heading", { path: "GUIDE.md::RaW" }, undefined, undefined, ctx);
  assert.equal(mdHeading.structuredContent.ok, true);
  assert.notEqual(mdHeading.structuredContent.raw, true, "::RaW must select ## RaW heading when present");
  assert.match(mdHeading.content[0].text, /Inside raw heading/);
  assert.doesNotMatch(mdHeading.content[0].text, /After tail/);

  const mdSingleRaw = await readTool.execute("b1-md-single", { path: "GUIDE.md:raw" }, undefined, undefined, ctx);
  assert.equal(mdSingleRaw.structuredContent.raw, true);
  assert.match(mdSingleRaw.content[0].text, /After tail/);

  // Markdown file WITHOUT ## RaW: ::RaW falls back to raw:true (legacy compat)
  const mdFallback = await readTool.execute("b1-md-fallback", { path: "README.md::RaW" }, undefined, undefined, ctx);
  assert.equal(mdFallback.structuredContent.raw, true);
  assert.equal(mdFallback.content[0].text, "# Readme\nJust plain docs.\n");

  // Batch read preserves ::raw resolution
  const batch = await readTool.execute("b1-batch", { paths: ["src/has-raw.ts::raw", "README.md::RaW"] }, undefined, undefined, ctx);
  assert.equal(batch.structuredContent.ok, true);
  assert.notEqual(batch.structuredContent.files[0].raw, true);
  assert.equal(batch.structuredContent.files[1].raw, true);
});

test("11. [Blocker 2] Go pointer-receiver methods pkg/s.go:(*Server).ServeHTTP & bracketed [src/a.ts#HASH]::fn work in both read and refs", async (t) => {
  const root = makeTempDir("piece1b-b2-go-bracket-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "pkg"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "go.mod"), "module example.com/demo\n\ngo 1.22\n");
  writeFileSync(
    join(root, "pkg", "s.go"),
    [
      "package pkg",
      "",
      "type Server struct{}",
      "type Client struct{}",
      "",
      "func (s *Server) ServeHTTP(code int) int {",
      "  return code + 1",
      "}",
      "",
      "func (c *Client) ServeHTTP(code int) int {",
      "  return code + 2",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "pkg", "main.go"),
    "package pkg\n\nfunc Handle(s *Server) int {\n  return s.ServeHTTP(200)\n}\n",
  );
  writeFileSync(
    join(root, "src", "a.ts"),
    "export function alpha(n: number): number {\n  return n * 2;\n}\n\nexport const beta = 1;\n",
  );
  writeFileSync(
    join(root, "src", "caller.ts"),
    "import { alpha } from './a.ts';\nexport const out = alpha(5);\n",
  );

  const pi = makeFakePi();
  registerReadTool(pi);
  registerRefsTool(pi);
  const readTool = pi.tool("read");
  const refsTool = pi.tool("refs");
  const ctx = { cwd: root };

  // Go pointer-receiver method in read (both : and ::)
  for (const spec of ["pkg/s.go:(*Server).ServeHTTP", "pkg/s.go::(*Server).ServeHTTP"]) {
    const r = await readTool.execute(`b2-go-read-${spec}`, { path: spec }, undefined, undefined, ctx);
    assert.equal(r.structuredContent.ok, true, `read(${spec}) failed: ${r.content[0].text}`);
    assert.match(r.content[0].text, /func \(s \*Server\) ServeHTTP/);
    assert.doesNotMatch(r.content[0].text, /func \(c \*Client\) ServeHTTP/);
  }

  // Go pointer-receiver method in refs
  const goRefs = await refsTool.execute("b2-go-refs", { target: "pkg/s.go:(*Server).ServeHTTP" }, undefined, undefined, ctx);
  assert.equal(goRefs.structuredContent.ok, true, `refs(go receiver) failed: ${goRefs.content[0].text}`);
  assert.ok(
    goRefs.structuredContent.callers?.items?.some(c => c.path === "pkg/main.go"),
    `expected pkg/main.go caller in:\n${goRefs.content[0].text}`,
  );

  // Bracketed [src/a.ts#HASH]::alpha and bare src/a.ts#HASH::alpha in both read and refs
  const baseRead = await readTool.execute("b2-base-a", { path: "src/a.ts" }, undefined, undefined, ctx);
  const hash = baseRead.structuredContent.hash;
  assert.ok(hash);
  for (const spec of [`[src/a.ts#${hash}]::alpha`, `src/a.ts#${hash}::alpha`]) {
    const rr = await readTool.execute(`b2-read-${spec}`, { path: spec }, undefined, undefined, ctx);
    assert.equal(rr.structuredContent.ok, true, `read(${spec}) failed: ${rr.content[0].text}`);
    assert.match(rr.content[0].text, /export function alpha/);
    assert.doesNotMatch(rr.content[0].text, /export const beta/);

    const rf = await refsTool.execute(`b2-refs-${spec}`, { target: spec }, undefined, undefined, ctx);
    assert.equal(rf.structuredContent.ok, true, `refs(${spec}) failed: ${rf.content[0].text}`);
    assert.ok(
      rf.structuredContent.callers?.items?.some(c => c.path === "src/caller.ts"),
      `expected src/caller.ts for refs(${spec}):\n${rf.content[0].text}`,
    );
  }
});

test("12. [Blocker 3] Static manifests and bare code symbols never auto-route to state-map while explicit storage/env/data targets or view:'state' route to state-map", async (t) => {
  const root = makeTempDir("piece1b-b3-state-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "manifest-test", version: "1.0.0" }));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
  writeFileSync(join(root, "tsconfig.build.json"), JSON.stringify({ extends: "./tsconfig.json" }));
  writeFileSync(join(root, "Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n");
  writeFileSync(
    join(root, "src", "storage.ts"),
    [
      "export function saveSession(val: string) {",
      "  localStorage.setItem('persistKey', val);",
      "  (globalThis as any).__jeito_ego_state__ = { val };",
      "}",
      "export function loadSession() {",
      "  const a = localStorage.getItem('persistKey');",
      "  const b = (globalThis as any).__jeito_ego_state__;",
      "  return { a, b };",
      "}",
      "",
    ].join("\n"),
  );

  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsTool = pi.tool("refs");
  const ctx = { cwd: root };

  // Static manifests NEVER auto-route to state-map
  for (const manifest of ["package.json", "tsconfig.json", "tsconfig.build.json", "Cargo.toml"]) {
    const res = await refsTool.execute(`b3-manifest-${manifest}`, { target: manifest }, undefined, undefined, ctx);
    assert.equal(res.structuredContent.state, undefined, `${manifest} must NEVER auto-route to state-map`);
    assert.doesNotMatch(res.content[0].text, /^\[STATE MAP:/m);
  }

  // Explicit storage syntax (localStorage.*) and explicit view: "state" route to buildStateMap
  const lsRes = await refsTool.execute("b3-ls-key", { target: "localStorage.persistKey" }, undefined, undefined, ctx);
  assert.equal(lsRes.structuredContent.ok, true, `refs(localStorage.persistKey) failed: ${lsRes.content[0].text}`);
  assert.ok(lsRes.structuredContent.state, "localStorage.persistKey must auto-route to state-map");
  assert.match(lsRes.content[0].text, /\[STATE MAP:/);

  const explicitState = await refsTool.execute("b3-explicit-state", { target: "__jeito_ego_state__", view: "state" }, undefined, undefined, ctx);
  assert.equal(explicitState.structuredContent.ok, true, `refs(__jeito_ego_state__, view:state) failed: ${explicitState.content[0].text}`);
  assert.ok(explicitState.structuredContent.state, "view:'state' must route to state-map");
  assert.ok((explicitState.structuredContent.state.writers.length + explicitState.structuredContent.state.readers.length) >= 1);

  // Bare code symbol resolves to symbol definition (NOT hijacked into [STATE MAP]!)
  const bareSym = await refsTool.execute("b3-bare-sym", { target: "saveSession" }, undefined, undefined, ctx);
  assert.equal(bareSym.structuredContent.ok, true, `refs(saveSession) failed: ${bareSym.content[0].text}`);
  assert.equal(bareSym.structuredContent.state, undefined, "bare code symbol must NEVER auto-route to state-map");
  assert.match(bareSym.structuredContent.target, /src\/storage\.ts:saveSession/);

  // Nonexistent bare identifier fails honestly with ok: false instead of [STATE MAP] writers=0
  const missingSym = await refsTool.execute("b3-missing-sym", { target: "NonExistentSymbolXyz123" }, undefined, undefined, ctx);
  assert.equal(missingSym.structuredContent.ok, false);
  assert.equal(missingSym.isError, true);
  assert.equal(missingSym.structuredContent.state, undefined);

  // Generic names (in GENERIC_STATE_TARGETS) do NOT auto-route to state-map
  const generic = await refsTool.execute("b3-generic", { target: "id" }, undefined, undefined, ctx);
  assert.equal(generic.structuredContent.state, undefined);
});

test("13. [Blocker 4] 350 KB+ .ts Line-1 unclosed-delimiter syntax bomb & before:ok->after:timeout NEVER fail open and keep sibling files untouched", async (t) => {
  const root = makeTempDir("piece1b-b4-glr-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  mkdirSync(join(root, "src"), { recursive: true });
  const bigLine = "export const item_N = (a: number, b: number) => ({ sum: a + b, diff: a - b, prod: a * b });";
  const bigLines = Array.from({ length: 4200 }, (_, i) => bigLine.replace("item_N", `item_${i}`));
  const bigBefore = `${bigLines.join("\n")}\n`;
  assert.ok(Buffer.byteLength(bigBefore, "utf8") > 350 * 1024, "fixture must exceed 350 KB");
  const bigPath = join(root, "src", "big.ts");
  const sibPath = join(root, "src", "sibling.ts");
  const sibBefore = "export const sibling = 1;\n";
  writeFileSync(bigPath, bigBefore);
  writeFileSync(sibPath, sibBefore);

  // 13a. Real pi-nav parser with 4000ms budget refuses Line-1 unclosed `(` bomb on 390 KB file atomically
  const bigHash = computeTag(bigBefore);
  const sibHash = computeTag(sibBefore);
  snapshots.record(bigPath, bigBefore, [1, 2, 3]);
  snapshots.record(sibPath, sibBefore, [1]);
  const bombPatch = [
    `[src/sibling.ts#${sibHash}]`,
    "REPLACE 1:",
    "+export const sibling = 2;",
    `[src/big.ts#${bigHash}]`,
    "REPLACE 1:",
    "+export const item_0 = (",
  ].join("\n");
  const realRes = await applyPatch({ cwd: root, patch: bombPatch });
  assert.equal(realRes.details.status, "error", `expected atomic syntax refusal, got:\n${realRes.text}`);
  assert.match(realRes.text, /syntax_regression_refused/);
  assert.equal(readFileSync(bigPath, "utf8"), bigBefore, "big.ts must stay untouched");
  assert.equal(readFileSync(sibPath, "utf8"), sibBefore, "sibling.ts must stay 100% untouched");

  // 13b. Even if full-file `after` still hits parse deadline (before: ok -> after: undefined),
  // validateLandedSyntax & applyPatch MUST fail closed (status:'worsened') and keep sibling untouched!
  const afterBomb = `export const item_0 = (\n${bigLines.slice(1).join("\n")}\n`;
  const timeoutOnlyResolver = async ({ text }) => {
    if (text === bigBefore) return { diagnostics: [], parseMs: 50 };
    if (text === afterBomb) return undefined; // simulate [pi-nav:deadline] on full 390 KB file
    return undefined; // simulate even scoped window timing out
  };
  const directNote = await validateLandedSyntax({
    path: bigPath,
    before: bigBefore,
    after: afterBomb,
    mode: "gate",
    resolveDiagnostics: timeoutOnlyResolver,
  });
  assert.equal(directNote?.status, "worsened", "before:ok -> after:timeout must NEVER fail open");
  assert.match(directNote?.text ?? "", /catastrophic parse recovery|timeout/i);

  const atomicTimeoutRes = await applyPatch({ cwd: root, patch: bombPatch, syntaxResolver: timeoutOnlyResolver });
  assert.equal(atomicTimeoutRes.details.status, "error");
  assert.match(atomicTimeoutRes.text, /syntax_regression_refused/);
  assert.equal(readFileSync(bigPath, "utf8"), bigBefore);
  assert.equal(readFileSync(sibPath, "utf8"), sibBefore);
});

test("14. [Micro-drag 1] Multi-file edit auto-LSP batch-syncs ALL modified files BEFORE querying per-file diagnostics", async (t) => {
  const root = makeTempDir("piece1-multifile-lsp-");
  t.after(async () => {
    await shutdownLspValidation();
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, ".pi"), { recursive: true });
  mkdirSync(join(root, "app"), { recursive: true });
  writeFileSync(join(root, "pyproject.toml"), "[project]\nname = 'demo'\nversion = '0.1.0'\n");

  // Fake pyright-like LSP server that pushes versioned diagnostics immediately on didChange
  // and evaluates app/sessions.py against its IN-MEMORY app/merger.py buffer!
  const fakeServer = join(root, "fake-pyright-lsp.mjs");
  writeFileSync(fakeServer, `
let buf = Buffer.alloc(0);
const docs = new Map();
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function evaluate(uri, version) {
  const diags = [];
  if (uri.endsWith("sessions.py")) {
    const sessionsText = docs.get(uri) || "";
    const mergerUri = uri.replace(/sessions\\.py$/, "merger.py");
    const mergerText = docs.get(mergerUri) || "";
    if (sessionsText.includes("bridging_event=None") && !mergerText.includes("Event | None")) {
      diags.push({
        range: { start: { line: 2, character: 2 }, end: { line: 2, character: 30 } },
        severity: 1,
        code: "reportArgumentType",
        source: "Pyright",
        message: 'Argument of type "None" cannot be assigned to parameter "bridging_event" of type "Event"',
      });
    }
  }
  send({
    jsonrpc: "2.0",
    method: "textDocument/publishDiagnostics",
    params: { uri, ...(version !== undefined ? { version } : {}), diagnostics: diags },
  });
}
process.stdin.on("data", chunk => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf("\\r\\n\\r\\n");
    if (sep < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.slice(0, sep).toString("utf8"));
    const len = Number(m?.[1] || 0);
    if (buf.length < sep + 4 + len) break;
    const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString("utf8"));
    buf = buf.slice(sep + 4 + len);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentSymbolProvider: true } } });
    } else if (msg.method === "textDocument/didOpen") {
      const { uri, text, version } = msg.params.textDocument;
      docs.set(uri, text);
      evaluate(uri, version);
    } else if (msg.method === "textDocument/didChange") {
      const { uri, version } = msg.params.textDocument;
      docs.set(uri, msg.params.contentChanges[0].text);
      evaluate(uri, version);
    } else if (msg.method === "textDocument/documentSymbol") {
      send({ jsonrpc: "2.0", id: msg.id, result: [] });
    } else if (msg.method === "shutdown") {
      send({ jsonrpc: "2.0", id: msg.id, result: null });
    } else if (msg.method === "exit") {
      process.exit(0);
    }
  }
});
`, "utf8");

  writeFileSync(join(root, ".pi", "lsp.json"), JSON.stringify({
    servers: {
      fakepyright: {
        name: "FakePyright",
        command: process.execPath,
        args: [fakeServer],
        extensions: [".py"],
        rootMarkers: ["pyproject.toml"],
      },
    },
  }), "utf8");

  const sessionsPath = join(root, "app", "sessions.py");
  const mergerPath = join(root, "app", "merger.py");
  const sessionsOrig = "from app.merger import merge_sessions\n\ndef close(ev):\n  return merge_sessions(bridging_event=ev)\n";
  const mergerOrig = "def merge_sessions(bridging_event: Event):\n  return bridging_event\n";
  writeFileSync(sessionsPath, sessionsOrig, "utf8");
  writeFileSync(mergerPath, mergerOrig, "utf8");

  // Warm the server on BOTH pre-edit files (reproducing s-polyglot-bug-medium T4 state!)
  await shutdownLspValidation();
  await initLSPConfig(root);
  await getLSPService().touchFile(sessionsPath, sessionsOrig, { maxDiagnosticsWaitMs: 3_000 });
  await getLSPService().touchFile(mergerPath, mergerOrig, { maxDiagnosticsWaitMs: 3_000 });

  const sessionsTag = computeTag(sessionsOrig);
  const mergerTag = computeTag(mergerOrig);
  // List sessions.py FIRST and merger.py SECOND in one atomic edit!
  const res = await applyPatch({
    cwd: root,
    patch: [
      `[app/sessions.py#${sessionsTag}]`,
      "REPLACE MATCH:",
      "-  return merge_sessions(bridging_event=ev)",
      "+  return merge_sessions(bridging_event=None)",
      `[app/merger.py#${mergerTag}]`,
      "REPLACE MATCH:",
      "-def merge_sessions(bridging_event: Event):",
      "+def merge_sessions(bridging_event: Event | None):",
    ].join("\n"),
  });
  assert.equal(res.details.status, "success", res.text);
  assert.doesNotMatch(res.text, /reportArgumentType|cannot be assigned/i, `stale pre-edit merger.py buffer must NOT trigger false diagnostics:\n${res.text}`);
  const sessionsOutcome = res.details.files.find(f => f.path === "app/sessions.py");
  assert.equal(sessionsOutcome?.confirmation?.lsp, "clean", `expected clean LSP on app/sessions.py, got:\n${res.text}`);
});

test("15. [Micro-drag 3] REPLACE MATCH accepts unified-diff space-prefixed context lines (' text' and bare ' ') while preserving '-', '+', '--'", async (t) => {
  const root = makeTempDir("piece1-unified-context-");
  t.after(() => { snapshots.clear(); rmSync(root, { recursive: true, force: true }); });

  const filePath = join(root, "Widget.tsx");
  const orig = [
    "export function Widget({ open }: { open: boolean }) {",
    "  const label = 'old';",
    "",
    "  const count = 1;",
    "  return <div>{label}:{count}</div>;",
    "}",
    "",
  ].join("\n");
  writeFileSync(filePath, orig, "utf8");
  const tag0 = computeTag(orig);

  // 15a. Mixed space-prefixed context lines (including indented code & bare ' ' blank context line) + -old +new
  const res1 = await applyPatch({
    cwd: root,
    patch: [
      `[Widget.tsx#${tag0}]`,
      "REPLACE MATCH:",
      " export function Widget({ open }: { open: boolean }) {",
      "-  const label = 'old';",
      "+  const label = 'new';",
      " ",
      "   const count = 1;",
      "-  return <div>{label}:{count}</div>;",
      "+  return <section>{label}:{count}</section>;",
      " }",
    ].join("\n"),
  });
  assert.equal(res1.details.status, "success", res1.text);
  const after1 = readFileSync(filePath, "utf8");
  assert.equal(
    after1,
    [
      "export function Widget({ open }: { open: boolean }) {",
      "  const label = 'new';",
      "",
      "  const count = 1;",
      "  return <section>{label}:{count}</section>;",
      "}",
      "",
    ].join("\n"),
  );

  // 15b. Context-only insertion (0 '-' lines, only ' ' context + '+' added line)
  const tag1 = computeTag(after1);
  const res2 = await applyPatch({
    cwd: root,
    patch: [
      `[Widget.tsx#${tag1}]`,
      "REPLACE MATCH:",
      "   const count = 1;",
      "+  const doubled = count * 2;",
      "   return <section>{label}:{count}</section>;",
    ].join("\n"),
  });
  assert.equal(res2.details.status, "success", res2.text);
  assert.match(readFileSync(filePath, "utf8"), /const count = 1;\n  const doubled = count \* 2;\n  return <section>/);

  // 15c. Unprefixed (non-space, non-'-', non-'+') non-directive line acts as forgiving unchanged context (' ')
  const tag2 = computeTag(readFileSync(filePath, "utf8"));
  const res3 = await applyPatch({
    cwd: root,
    patch: [
      `[Widget.tsx#${tag2}]`,
      "REPLACE MATCH:",
      "export function Widget({ open }: { open: boolean }) {",
      "-  const label = 'new';",
      "+  const label = 'forgiven';",
    ].join("\n"),
  });
  assert.equal(res3.details.status, "success", res3.text);
  assert.match(readFileSync(filePath, "utf8"), /const label = 'forgiven';/);

  // 15d. [S10B] Completely empty line ("") inside REPLACE MATCH: unified hunk acts as blank context,
  // while blank separator lines between hunks/sections/directives or at EOF are NEVER appended!
  const handlerPath = join(root, "handler.ts");
  const handlerOrig = [
    'import type { Repo } from "./repo.ts";',
    "",
    "export interface Req {",
    "  id: string;",
    "}",
    "",
    "export function run(req: Req) {",
    "  return req.id;",
    "}",
    "",
  ].join("\n");
  const siblingPath = join(root, "sibling.ts");
  const siblingOrig = "export const version = 1;\n";
  writeFileSync(handlerPath, handlerOrig, "utf8");
  writeFileSync(siblingPath, siblingOrig, "utf8");
  const handlerTag = computeTag(handlerOrig);
  const siblingTag = computeTag(siblingOrig);

  const res4 = await applyPatch({
    cwd: root,
    patch: [
      `[handler.ts#${handlerTag}]`,
      "REPLACE MATCH:",
      "",
      ' import type { Repo } from "./repo.ts";',
      "",
      " export interface Req {",
      "   id: string;",
      " }",
      "",
      "+export interface SummaryReq {",
      "+  id: string;",
      "+  redact?: boolean;",
      "+}",
      "+",
      " export function run(req: Req) {",
      "",
      "REPLACE MATCH:",
      "-  return req.id;",
      "+  return req.id.trim();",
      "",
      "",
      `[sibling.ts#${siblingTag}]`,
      "REPLACE MATCH:",
      "-export const version = 1;",
      "+export const version = 2;",
      "",
      "",
    ].join("\n"),
  });
  assert.equal(res4.details.status, "success", res4.text);
  assert.equal(
    readFileSync(handlerPath, "utf8"),
    [
      'import type { Repo } from "./repo.ts";',
      "",
      "export interface Req {",
      "  id: string;",
      "}",
      "",
      "export interface SummaryReq {",
      "  id: string;",
      "  redact?: boolean;",
      "}",
      "",
      "export function run(req: Req) {",
      "  return req.id.trim();",
      "}",
      "",
    ].join("\n"),
  );
  assert.equal(readFileSync(siblingPath, "utf8"), "export const version = 2;\n");
});
