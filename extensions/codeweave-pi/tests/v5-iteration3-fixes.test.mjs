import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

import { CODEMODE_PRELUDE } from "../../shell/codemode-adapter.ts";
import { CARDS_TEXTBOOK } from "../../shell/codemode-textbook.ts";
import { invalidateEdgesCache } from "../src/core/edges-footer.ts";
import { runVerifyClaims } from "../src/core/epistemic-verify.ts";
import { graphCoupled } from "../src/core/graph-primitives.ts";
import { clearDocsSearchCaches } from "../src/core/qmd-docs-search.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { structuredGrepMatches } from "../src/core/structured-output.ts";
import { buildPostEditTelemetry, resetUnreadDependentsTelemetry } from "../src/core/unread-dependents.ts";
import { registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerGrepTool, splitGrepParams } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerRefsTool } from "../src/tools/refs.ts";

function makeTempDir(prefix) {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on() {},
    events: { emit() {}, on() {} },
    sendMessage() {},
  };
}

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: root });
}

// ---------------------------------------------------------------------------
// Bug 1: Split grep Ajv schema (8 params) + legacy output/target/focus stash + Card 3
// ---------------------------------------------------------------------------
test("Bug 1: splitGrepParams exposes 8 occurrence params, Card 3 drops output:'matches', and prepareArguments strips legacy keys before Ajv", async (t) => {
  const root = makeTempDir("v5-iter3-bug1-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "alpha.ts"), "export function prepareSourceAuthority() { return 1; }\n");

  // Card 3 must not advertise legacy `output: "matches"` on split grep
  assert.doesNotMatch(
    CARDS_TEXTBOOK,
    /tools\.grep\(\{[^}]*output\s*:\s*["']matches["']/,
    "Card 3 must not pass output:'matches' to tools.grep",
  );
  assert.match(CARDS_TEXTBOOK, /tools\.grep\(\{\s*pattern:\s*"prepareSourceAuthority"\s*\}\)/);

  // splitGrepParams has exact 12 crisp params including ast, cwd, output, expand, syntax, and visibility
  const allowedKeys = Object.keys(splitGrepParams.properties).sort();
  assert.deepEqual(allowedKeys, ["ast", "case", "contextLines", "cursor", "cwd", "expand", "glob", "output", "paths", "pattern", "syntax", "visibility"]);
  assert.equal(splitGrepParams.additionalProperties, false);

  const pi = makeFakePi();
  registerGrepTool(pi, { splitRefs: true });
  const grepTool = pi.tools.get("grep");

  // `output: "matches"` stays valid under Ajv (additionalProperties:false)
  const prepMatches = grepTool.prepareArguments({ pattern: "prepareSourceAuthority", output: "matches", syntax: "literal", visibility: "all" });
  for (const key of Object.keys(prepMatches)) {
    assert.ok(allowedKeys.includes(key), `unexpected enumerable key "${key}" would fail Ajv additionalProperties:false`);
  }
  assert.equal(prepMatches.syntax, "literal");
  assert.equal(prepMatches.visibility, "all");
  assert.equal(prepMatches.output, "matches");
  const execMatches = await grepTool.execute("b1-1", prepMatches, undefined, undefined, { cwd: root });
  assert.equal(execMatches.structuredContent.ok, true);
  assert.equal(execMatches.structuredContent.mode, "matches");
  assert.ok(execMatches.structuredContent.matches.length >= 1);

  // Legacy `output: "ranked"` / `target` / `focus` are hidden from enumerable keys yet preserved via non-enumerable symbol
  const prepLegacy = grepTool.prepareArguments({
    pattern: "prepareSourceAuthority",
    output: "ranked",
    target: "alpha.ts:prepareSourceAuthority",
    focus: ["callers"],
  });
  for (const key of Object.keys(prepLegacy)) {
    assert.ok(allowedKeys.includes(key), `legacy key "${key}" leaked as enumerable property`);
  }
  const execLegacy = await grepTool.execute("b1-2", prepLegacy, undefined, undefined, { cwd: root });
  assert.equal(execLegacy.structuredContent.ok, true);
  assert.equal(execLegacy.structuredContent.mode, "ranked");
});

// ---------------------------------------------------------------------------
// Bug 2: No double-serialization of grep matches in CODEMODE_PRELUDE + partialReason/skippedCount
// ---------------------------------------------------------------------------
test("Bug 2: CODEMODE_PRELUDE _wg serializes matches strictly once and structuredGrepMatches explains skipped oversized/binary files", async (t) => {
  const root = makeTempDir("v5-iter3-bug2-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 2a. CODEMODE_PRELUDE _wg strips nested matches[] from JSON serialization of groups[]
  const sampleMatch = "export function uniqueSentinelToken_9182() { return 'payload'; }";
  const rawGrepResult = {
    ok: true,
    status: "success",
    mode: "matches",
    complete: true,
    text: `# Search\n1:${sampleMatch}`,
    matches: [{ path: "src/a.ts", line: 1, symbol: "uniqueSentinelToken_9182", text: sampleMatch }],
    totalMatches: 1,
    groups: [
      {
        path: "src/a.ts",
        fileLines: 10,
        hash: "AABBCCDD",
        readSelector: "src/a.ts:1..10",
        matches: [{ line: 1, text: sampleMatch }],
      },
    ],
  };

  const sandbox = {
    tools: {
      grep: async () => structuredClone(rawGrepResult),
    },
  };
  vm.createContext(sandbox);
  const res = await vm.runInContext(`(async () => { ${CODEMODE_PRELUDE}; return await tools.grep({ pattern: "uniqueSentinelToken_9182" }); })()`, sandbox);
  const serialized = JSON.stringify(res);
  const occurrences = serialized.split("uniqueSentinelToken_9182").length - 1;
  // Appears once in matches[0].symbol and once in matches[0].text (never duplicated in groups[] or text!)
  assert.equal(occurrences, 2, `expected match serialized once (symbol+text), got ${occurrences} occurrences in: ${serialized}`);
  assert.equal(res.groups[0].matchCount, 1);
  assert.equal(Object.keys(res.groups[0]).includes("matches"), false, "groups[0].matches must not be enumerable in JSON");
  assert.equal(res.groups[0].matches.length, 1, "non-enumerable groups[0].matches remains readable in JS");
  assert.equal(Object.keys(res).includes("text"), false, "res.text stays non-enumerable");

  // 2b. structuredGrepMatches sets partialReason + skippedCount when partial solely due to oversized/binary files
  const skippedStructured = structuredGrepMatches({
    status: "warning",
    complete: false,
    nativeData: {
      groups: [],
      coverage: { complete: false, more: false, omittedExceptions: 0 },
      targets: [
        {
          requested: ".",
          candidates: 50,
          searched: 47,
          occurrences: 0,
          outcome: "partial",
          reasons: [
            "grammars/dart/parser.c: oversized",
            "bin/addon.node: binary_nul",
            "assets/font.woff2: invalid_utf8",
          ],
        },
      ],
    },
  });
  assert.equal(skippedStructured.complete, false);
  assert.equal(skippedStructured.partialReason, "skipped_oversized_or_binary_files");
  assert.equal(skippedStructured.skipped, 3);

  // Must NOT claim skipped_oversized_or_binary_files when cursor pagination is active or a non-skip error occurred
  const pagedStructured = structuredGrepMatches({
    status: "warning",
    complete: false,
    nativeData: {
      cursor: "cur-2",
      groups: [],
      coverage: { complete: false, more: true },
      targets: [{ requested: ".", candidates: 50, searched: 49, outcome: "partial", reasons: ["big.c: oversized"] }],
    },
  });
  assert.equal(pagedStructured.partialReason, undefined);

  const errorReasonStructured = structuredGrepMatches({
    status: "warning",
    complete: false,
    nativeData: {
      groups: [],
      coverage: { complete: false, more: false },
      targets: [{ requested: ".", candidates: 50, searched: 49, outcome: "partial", reasons: ["secret.txt: permission_denied"] }],
    },
  });
  assert.equal(errorReasonStructured.partialReason, undefined);

  // 2c. End-to-end real pi-nav grep with an oversized (>4 MiB) generated file
  writeFileSync(join(root, "normal.ts"), "export const needleAlpha = 42;\n");
  writeFileSync(join(root, "parser.c"), "/* generated */\n" + "x".repeat(4_300_000) + "\n");
  const pi = makeFakePi();
  registerGrepTool(pi, { splitRefs: true });
  const realOut = await pi.tools.get("grep").execute("b2-real", { pattern: "needleAlpha" }, undefined, undefined, { cwd: root });
  assert.equal(realOut.structuredContent.complete, false);
  assert.equal(realOut.structuredContent.partialReason, "skipped_oversized_or_binary_files");
  assert.ok(realOut.structuredContent.skipped >= 1);
});

// ---------------------------------------------------------------------------
// Bug 3: docs_search subpackage default scope & cwd-valid read_selector
// ---------------------------------------------------------------------------
test("Bug 3: docs_search defaults to nested workspace package cwd and emits cwd-valid read_selector for scope:'docs' and scope:'../..'", async (t) => {
  const root = makeTempDir("v5-iter3-bug3-");
  const stateHome = makeTempDir("v5-iter3-bug3-state-");
  const prevStateHome = process.env.PI_NAV_STATE_HOME;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_NAV_STATE_HOME = stateHome;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    clearDocsSearchCaches();
    if (prevStateHome === undefined) delete process.env.PI_NAV_STATE_HOME;
    else process.env.PI_NAV_STATE_HOME = prevStateHome;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });

  initGitRepo(root);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "monorepo-root", private: true }));
  const pkgA = join(root, "extensions", "pkg-a");
  const pkgB = join(root, "extensions", "pkg-b");
  mkdirSync(join(pkgA, "docs", "decisions"), { recursive: true });
  mkdirSync(join(pkgB, "docs"), { recursive: true });
  writeFileSync(join(pkgA, "package.json"), JSON.stringify({ name: "@mono/pkg-a", version: "1.0.0" }));
  writeFileSync(join(pkgB, "package.json"), JSON.stringify({ name: "@mono/pkg-b", version: "1.0.0" }));

  writeFileSync(
    join(pkgA, "docs", "decisions", "owned-backend.md"),
    "# Owned Backend Architecture\n\n## Decision\n\nThe zirconium_bridge_protocol lives strictly inside pkg-a.\n",
  );
  writeFileSync(
    join(pkgB, "docs", "sibling.md"),
    "# Sibling Package Notes\n\n## Overview\n\nThe zirconium_bridge_protocol sibling note inside pkg-b.\n",
  );

  const pi = makeFakePi();
  registerDocsSearchTool(pi);
  const docsTool = pi.tools.get("docs_search");

  // 3a. Omitted scope from nested workspace package cwd searches ONLY pkg-a (no pkg-b leakage)
  const omittedRes = await docsTool.execute("b3-omitted", { query: "zirconium_bridge_protocol" }, undefined, undefined, { cwd: pkgA });
  assert.equal(omittedRes.structuredContent.ok, true);
  assert.ok(omittedRes.structuredContent.hits.length >= 1, "expected hit inside pkg-a");
  assert.ok(
    omittedRes.structuredContent.hits.every(h => !h.path.includes("pkg-b")),
    `omitted scope from nested pkg-a must not leak sibling pkg-b: ${JSON.stringify(omittedRes.structuredContent.hits)}`,
  );

  // 3b. Explicit scope:"docs" from pkg-a returns cwd-valid paths & read_selector starting with "docs/"
  const docsScopeRes = await docsTool.execute("b3-docs", { query: "zirconium_bridge_protocol", scope: "docs" }, undefined, undefined, { cwd: pkgA });
  assert.equal(docsScopeRes.structuredContent.ok, true);
  assert.ok(docsScopeRes.structuredContent.hits.length >= 1);
  const hit = docsScopeRes.structuredContent.hits[0];
  assert.equal(hit.path, "docs/decisions/owned-backend.md");
  assert.ok(hit.read_selector.startsWith("docs/decisions/owned-backend.md:"), `expected docs/ prefix, got ${hit.read_selector}`);
  assert.equal(hit.selector, hit.read_selector);

  // Passing hit.read_selector verbatim to read() from pkgA MUST succeed!
  const readHit = await renderRead({ cwd: pkgA, path: hit.read_selector });
  assert.equal(Boolean(readHit.refused), false, `read(${hit.read_selector}) must succeed from cwd`);
  assert.match(readHit.text, /zirconium_bridge_protocol|Owned Backend Architecture/);

  // 3c. Explicit scope:"../.." searches monorepo-wide and still emits cwd-valid read_selector for sibling docs
  const monoRes = await docsTool.execute("b3-mono", { query: "zirconium_bridge_protocol", scope: "../.." }, undefined, undefined, { cwd: pkgA });
  assert.equal(monoRes.structuredContent.ok, true);
  const siblingHit = monoRes.structuredContent.hits.find(h => h.path.includes("pkg-b"));
  assert.ok(siblingHit, `expected monorepo-wide scope:'../..' to find pkg-b doc: ${JSON.stringify(monoRes.structuredContent.hits)}`);
  const readSibling = await renderRead({ cwd: pkgA, path: siblingHit.read_selector });
  assert.equal(Boolean(readSibling.refused), false, `read(${siblingHit.read_selector}) must resolve from pkgA`);
  assert.match(readSibling.text, /pkg-b|Sibling Package/);
});

// ---------------------------------------------------------------------------
// Bug 4.1: verify.claims negation/polarity guard
// ---------------------------------------------------------------------------
test("Bug 4.1: verify.claims guards behavioral claims against opposing negation and low-confidence grounding", async (t) => {
  const root = makeTempDir("v5-iter3-bug41-");
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src", "core"), { recursive: true });
  writeFileSync(
    join(root, "src", "core", "patch-apply.ts"),
    [
      "export function applyPatch(ops: string[]) {",
      '  // Never hold any operation for "unseen" lines!',
      "  return ops.length;",
      "}",
    ].join("\n") + "\n",
  );

  // Even when a weak classifier returns verified (0.72), opposing negation flips it to contradicted!
  const withWeakS1 = await runVerifyClaims({
    cwd: root,
    claims: ['`src/core/patch-apply.ts` rejects unseen lines'],
    s1Ground: async () => ({ status: "verified", confidence: 0.72 }),
  });
  assert.equal(withWeakS1.results[0].status, "contradicted");

  // Offline without s1Ground, opposing negation in matched code window still flags contradicted
  const offline = await runVerifyClaims({
    cwd: root,
    claims: ['`src/core/patch-apply.ts` rejects unseen lines'],
  });
  assert.equal(offline.results[0].status, "contradicted");

  // Low-confidence (<= 0.75) behavioral claim without deterministic proof downgrades to unverified
  const lowConf = await runVerifyClaims({
    cwd: root,
    claims: ['`src/core/patch-apply.ts` enforces strict lock ordering'],
    s1Ground: async () => ({ status: "verified", confidence: 0.70 }),
  });
  assert.equal(lowConf.results[0].status, "unverified");

  // High-confidence grounded behavioral claim without opposing negation still verifies cleanly
  const highConf = await runVerifyClaims({
    cwd: root,
    claims: ['`src/core/patch-apply.ts` allows operations to return count'],
    s1Ground: async () => ({ status: "verified", confidence: 0.94 }),
  });
  assert.equal(highConf.results[0].status, "verified");
});

// ---------------------------------------------------------------------------
// Bug 4.2: Symbol-scoped coupled ranking in refs & graph.coupled
// ---------------------------------------------------------------------------
test("Bug 4.2: symbol-scoped refs/graph.coupled ranks the symbol's own FFI handler #1 ahead of whole-file hubs", async (t) => {
  const root = makeTempDir("v5-iter3-bug42-");
  t.after(() => {
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src", "core"), { recursive: true });
  mkdirSync(join(root, "native", "src", "ops"), { recursive: true });

  const tsOps = [
    "pi_nav_alpha_scan",
    "pi_nav_beta_index",
    "pi_nav_gamma_outline",
    "pi_nav_delta_search",
    "pi_nav_epsilon_diff",
    "pi_nav_zeta_graph",
  ];
  writeFileSync(
    join(root, "src", "core", "pi-nav-native.ts"),
    [
      ...tsOps.map((op, i) => `export function op_${i}() { return { operation: "${op}" }; }`),
      "export function resolveImportsWithPiNav(path: string) {",
      '  return { operation: "pi_nav_resolve_imports", path };',
      "}",
    ].join("\n") + "\n",
  );
  // Dispatcher hub shares ALL 7 wire ops with pi-nav-native.ts
  writeFileSync(
    join(root, "native", "src", "dispatch.rs"),
    [
      "pub fn dispatch(op: &str) {",
      ...tsOps.map(op => `  if op == "${op}" { return; }`),
      '  if op == "pi_nav_resolve_imports" { return; }',
      "}",
    ].join("\n") + "\n",
  );
  // Dedicated handler shares ONLY pi_nav_resolve_imports + filename stem resolve_imports
  writeFileSync(
    join(root, "native", "src", "ops", "resolve_imports.rs"),
    [
      "pub fn tool_resolve_imports_output() -> &'static str {",
      '  "pi_nav_resolve_imports"',
      "}",
    ].join("\n") + "\n",
  );

  const coupled = await graphCoupled("src/core/pi-nav-native.ts:resolveImportsWithPiNav", { cwd: root, limit: 5 });
  assert.equal(coupled.ok, true);
  assert.ok(coupled.items.length >= 2);
  assert.equal(
    coupled.items[0].path,
    "native/src/ops/resolve_imports.rs",
    `expected resolve_imports.rs to rank #1, got: ${JSON.stringify(coupled.items)}`,
  );

  // Also verify via registered `refs` tool with :: syntax
  const pi = makeFakePi();
  registerRefsTool(pi);
  const refsOut = await pi.tools.get("refs").execute("b42-refs", {
    target: "src/core/pi-nav-native.ts::resolveImportsWithPiNav",
    include: ["coupled"],
    limit: 5,
  }, undefined, undefined, { cwd: root });
  assert.equal(refsOut.structuredContent.ok, true);
  assert.equal(refsOut.structuredContent.coupled.items[0].path, "native/src/ops/resolve_imports.rs");
});

// ---------------------------------------------------------------------------
// Bug 4.3: Codemode r.edges dedup on same [path#HASH] + no .md cascade in [unread dependents]
// ---------------------------------------------------------------------------
test("Bug 4.3: codemode read elides duplicate r.edges on same path#HASH and markdown edits never emit [unread dependents]", async (t) => {
  const root = makeTempDir("v5-iter3-bug43-");
  t.after(() => {
    clearSessionSeenLedger();
    resetUnreadDependentsTelemetry();
    snapshots.clear();
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  mkdirSync(join(root, "src"), { recursive: true });
  initGitRepo(root);
  mkdirSync(join(root, "docs", "decisions"), { recursive: true });
  writeFileSync(join(root, "src", "hub.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n");
  writeFileSync(join(root, "src", "consumer.ts"), "import { a } from './hub.ts';\nexport const x = a;\n");
  writeFileSync(
    join(root, "docs", "decisions", "adr-main.md"),
    "---\ntitle: Main ADR\ncode:\n  - src/hub.ts\n---\n# Main ADR\n\nGoverns hub.\n",
  );
  for (let i = 1; i <= 4; i++) {
    writeFileSync(
      join(root, "docs", "decisions", `adr-related-${i}.md`),
      `---\ntitle: Related ADR ${i}\nrelated:\n  - docs/decisions/adr-main.md\n---\n# Related ${i}\n`,
    );
  }

  const pi = makeFakePi();
  registerReadTool(pi, undefined, { isCodemodeCall: id => id.startsWith("cm-") });
  registerEditTool(pi, { isCodemodeCall: id => id.startsWith("cm-") });
  const readTool = pi.tools.get("read");
  const editTool = pi.tools.get("edit");
  const sessionCtx = { cwd: root, sessionManager: { getSessionId: () => "sess-iter3-bug43" } };

  // First codemode slice read emits full r.edges
  const r1 = await readTool.execute("cm-r1", { path: "src/hub.ts:1..2" }, undefined, undefined, sessionCtx);
  assert.ok(r1.structuredContent.edges?.importers.includes("src/consumer.ts"));
  assert.equal(r1.structuredContent.edgesElided, undefined);

  // Second codemode slice read of the exact same path#HASH elides r.edges and sets edgesElided: true
  const r2 = await readTool.execute("cm-r2", { path: "src/hub.ts:3..4" }, undefined, undefined, sessionCtx);
  assert.equal(r2.structuredContent.edges, undefined, "repeat codemode read of same path#HASH must omit r.edges");
  assert.equal(r2.structuredContent.edgesElided, true);

  // Editing src/hub.ts changes its hash so the next codemode read re-emits r.edges
  const editHub = await editTool.execute("cm-edit-hub", {
    input: `[src/hub.ts#${r1.structuredContent.hash}]\nREPLACE 1:\n+export const a = 10;`,
  }, undefined, undefined, sessionCtx);
  assert.equal(editHub.structuredContent.ok, true);

  const r3 = await readTool.execute("cm-r3", { path: "src/hub.ts:1..2" }, undefined, undefined, sessionCtx);
  assert.ok(r3.structuredContent.edges?.importers.includes("src/consumer.ts"), "new hash after edit must emit fresh r.edges");
  assert.equal(r3.structuredContent.edgesElided, undefined);

  // Editing a code file still surfaces unread code importers + governing ADR `code:` link
  const codeTelemetry = buildPostEditTelemetry({
    toolName: "edit",
    input: { input: `[src/hub.ts#${r1.structuredContent.hash}]\nREPLACE 1:\n+export const a = 10;` },
    details: editHub.details,
    structuredContent: editHub.structuredContent,
    content: editHub.content,
    isError: false,
  }, sessionCtx);
  assert.ok(codeTelemetry?.unreadDependents?.includes("src/consumer.ts"));
  assert.ok(codeTelemetry?.unreadDependents?.includes("docs/decisions/adr-main.md"));

  // Editing a Markdown decision doc with 4 `related:` ADRs must NOT emit noisy [unread dependents]
  const readAdr = await readTool.execute("cm-adr", { path: "docs/decisions/adr-main.md" }, undefined, undefined, sessionCtx);
  const editAdr = await editTool.execute("cm-edit-adr", {
    input: `[docs/decisions/adr-main.md#${readAdr.structuredContent.hash}]\nREPLACE 7:\n+Governs hub exports cleanly.`,
  }, undefined, undefined, sessionCtx);
  assert.equal(editAdr.structuredContent.ok, true);
  const mdTelemetry = buildPostEditTelemetry({
    toolName: "edit",
    input: { input: `[docs/decisions/adr-main.md#${readAdr.structuredContent.hash}]\nREPLACE 7:\n+Governs hub exports cleanly.` },
    details: editAdr.details,
    structuredContent: editAdr.structuredContent,
    content: editAdr.content,
    isError: false,
  }, sessionCtx);
  assert.equal(mdTelemetry?.unreadDependents, undefined, `markdown edit must not trigger [unread dependents]: ${JSON.stringify(mdTelemetry)}`);
});

// ---------------------------------------------------------------------------
// Bug 4.4: Uncapped compact symbol index on >400L bare read
// ---------------------------------------------------------------------------
test("Bug 4.4: bare read on a >400L code file lists top-level symbols across the entire file without cutting off mid-file", async (t) => {
  const root = makeTempDir("v5-iter3-bug44-");
  t.after(() => {
    invalidateEdgesCache();
    rmSync(root, { recursive: true, force: true });
  });

  const lines = [];
  // 25 top-of-file imports that previously ate the 120-line summary budget
  for (let i = 1; i <= 25; i++) {
    lines.push(`import { dep_${i} } from "./dep-${i}.ts";`);
  }
  lines.push("");
  // 85 top-level functions spanning ~1,200 lines (well past the old ~839L cutoff)
  for (let i = 1; i <= 85; i++) {
    lines.push(`export function handler_${i}(input: number): number {`);
    for (let k = 1; k <= 11; k++) {
      lines.push(`  const step_${k} = input + ${i + k};`);
    }
    lines.push(`  return step_11;`);
    lines.push("}");
  }
  lines.push("export function finalTailProjectMutationFiles(x: number): number {");
  lines.push("  return x * 2;");
  lines.push("}");

  writeFileSync(join(root, "large-engine.ts"), lines.join("\n") + "\n");

  const bare = await renderRead({ cwd: root, path: "large-engine.ts" });
  assert.equal(bare.summarized, true);
  assert.ok(bare.tag, "bare read must still mint an edit hash");
  assert.match(bare.text, /handler_1\(/, "must include early top-level symbol");
  assert.match(bare.text, /handler_60\(/, "must include mid-late top-level symbol past old cutoff");
  assert.match(bare.text, /finalTailProjectMutationFiles\(/, "must include final top-level symbol at EOF");
  assert.doesNotMatch(bare.text, /Structural outline was capped/, "must not cap outline on 86 symbols");
  assert.ok(bare.text.length < 15 * 1024, `compact full-file symbol index should stay < 15 KB, got ${bare.text.length}`);
});
