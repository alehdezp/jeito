import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerEditTool, boundVerifyOutput } from "../src/tools/edit.ts";
import { registerRefsTool, extractUnionOrEnumStringLiterals } from "../src/tools/refs.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { extractGrepGroups, structuredGrepMatches } from "../src/core/structured-output.ts";
import { deduplicateFolderInstructionsText, resetSubfolderConventionState } from "../src/core/subfolder-conventions.ts";
import { shutdownLspValidation } from "../src/core/lsp-validation.ts";
import { createTwoStrikeTracker, isRustInlineTestOnlyEdit } from "../../guidepin/append-salience.ts";
import { createCompletionClaimGate } from "../../guidepin/completion-claim-gate.ts";
import { SignalRingBuffer } from "../../guidepin/signal-bus.ts";
import { registerWebFetch } from "../../websift/src/tools/web-fetch.ts";

function makeToolHarness() {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on() {},
  };
  return { pi, tools };
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

test("Wave 5A #1 (L3): lsp_validate runs diff-scoped Cargo JSON diagnostics on temp Cargo crate, catching E0308 in touched src/lib.rs while ignoring pre-existing warning in untouched src/other.rs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v95-rust-lsp-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[package]\nname = "demo_v95"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(
      join(dir, "src/other.rs"),
      `pub fn helper() -> u32 {\n    let unused_legacy = 42;\n    7\n}\n`,
    );
    writeFileSync(
      join(dir, "src/lib.rs"),
      `pub mod other;\npub fn active_id() -> u32 {\n    other::helper()\n}\n`,
    );
    initGitRepo(dir);

    // Introduce an E0308 type mismatch in touched src/lib.rs
    writeFileSync(
      join(dir, "src/lib.rs"),
      `pub mod other;\npub fn active_id() -> u32 {\n    let broken: u32 = "not_a_number";\n    broken + other::helper()\n}\n`,
    );

    const { pi, tools } = makeToolHarness();
    registerLspValidateTool(pi);
    const lspTool = tools.get("lsp_validate");
    const ctx = { cwd: dir };

    // 1a. Zero-arg lsp_validate({}) auto-discovers git-modified src/lib.rs and catches E0308
    const brokenRes = await lspTool.execute("r-lsp-1", {}, undefined, undefined, ctx);
    const brokenText = brokenRes.content[0].text;
    assert.equal(brokenRes.structuredContent.clean, false, `expected clean=false on E0308:\n${brokenText}`);
    assert.ok(brokenRes.structuredContent.errors >= 1, `expected >=1 error:\n${brokenText}`);
    assert.match(brokenText, /E0308/, `expected E0308 in output:\n${brokenText}`);
    assert.match(brokenText, /src\/lib\.rs/, `expected src/lib.rs in output:\n${brokenText}`);
    assert.doesNotMatch(brokenText, /Diagnostics:.*src\/other\.rs/, `untouched src/other.rs must NOT fail touched check:\n${brokenText}`);

    // 1b. Fix src/lib.rs while leaving pre-existing unused_legacy warning in untouched src/other.rs
    writeFileSync(
      join(dir, "src/lib.rs"),
      `pub mod other;\npub fn active_id() -> u32 {\n    10 + other::helper()\n}\n`,
    );
    const cleanRes = await lspTool.execute("r-lsp-2", { paths: ["src/lib.rs"] }, undefined, undefined, ctx);
    const cleanText = cleanRes.content[0].text;
    assert.equal(cleanRes.structuredContent.clean, true, `touched src/lib.rs must be clean=true despite untouched src/other.rs warning:\n${cleanText}`);
    assert.equal(cleanRes.structuredContent.errors, 0);
    assert.ok(
      (cleanRes.structuredContent.preExistingOutsideTouched ?? 0) >= 1,
      `expected preExistingOutsideTouched >= 1 for src/other.rs warning:\n${JSON.stringify(cleanRes.structuredContent)}`,
    );
    assert.match(cleanText, /pre-existing outside touched files/, `expected footer note for untouched crate warning:\n${cleanText}`);
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 5A #2 (L3): edit({ lsp: true }) always emits explicit 'LSP <path>: clean (0 errors).' when clean and satisfies guidepin completion-claim-gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v95-edit-lsp-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true } }),
    );
    writeFileSync(join(dir, "src/a.ts"), `export function greet(name: string): string {\n  return \`hi \${name}\`;\n}\n`);

    const { pi, tools } = makeToolHarness();
    registerReadTool(pi);
    registerEditTool(pi);
    const readTool = tools.get("read");
    const editTool = tools.get("edit");
    const ctx = { cwd: dir };

    const r1 = await readTool.execute("rd-1", { path: "src/a.ts" }, undefined, undefined, ctx);
    const hash1 = r1.structuredContent.hash;
    assert.ok(hash1, "expected hash from read");

    // 2a. First edit({ lsp: true }) (cold LSP) must emit explicit clean receipt
    const e1 = await editTool.execute(
      "ed-1",
      {
        input: `[src/a.ts#${hash1}]\nREPLACE MATCH:\n-  return \`hi \${name}\`;\n+  return \`hello \${name}\`;`,
        lsp: true,
      },
      undefined,
      undefined,
      ctx,
    );
    const e1Text = e1.content[0].text;
    assert.match(e1Text, /LSP src\/a\.ts: clean \(0 errors\)\./, `expected explicit clean LSP line (cold):\n${e1Text}`);
    assert.equal(e1.details.lspClean, true);
    assert.equal(e1.structuredContent.lspClean, true);

    // 2b. Second edit({ lsp: true }) (warm LSP -> beforeDiags !== undefined) must ALSO emit explicit clean receipt
    const hash2 = e1.structuredContent.files[0].hash;
    const e2 = await editTool.execute(
      "ed-2",
      {
        input: `[src/a.ts#${hash2}]\nREPLACE MATCH:\n-  return \`hello \${name}\`;\n+  return \`welcome \${name}\`;`,
        lsp: true,
      },
      undefined,
      undefined,
      ctx,
    );
    const e2Text = e2.content[0].text;
    assert.match(e2Text, /LSP src\/a\.ts: clean \(0 errors\)\./, `expected explicit clean LSP line (warm):\n${e2Text}`);
    assert.equal(e2.details.lspClean, true);

    // 2c. guidepin completion-claim-gate clears unresolved LSP errors on edit({ lsp: true }) clean,
    // and two-strike tracker does NOT misclassify "clean (0 errors)." as an LSP error!
    const gate = createCompletionClaimGate();
    gate.observeToolResult({
      toolName: "lsp_validate",
      input: { paths: ["src/a.ts"] },
      content: [{ type: "text", text: "Diagnostics: src/a.ts\n  severity 1 at 2:3: TS2322" }],
      details: { files: [{ path: "src/a.ts", status: "diagnostics", diagnostics: [{ severity: 1, message: "TS2322" }] }] },
      isError: true,
    });
    assert.ok(gate.snapshot().unresolvedLspErrorFiles.length > 0);
    gate.observeToolResult({
      toolName: "edit",
      input: { input: `[src/a.ts#${hash2}]\nREPLACE 2:\n+  return \`welcome \${name}\`;`, lsp: true },
      content: e2.content,
      details: e2.details,
      structuredContent: e2.structuredContent,
      isError: false,
    });
    assert.equal(gate.snapshot().unresolvedLspErrorFiles.length, 0, "edit({ lsp: true }) clean must clear unresolvedLspErrorFiles");

    const tracker = createTwoStrikeTracker({ cwd: dir, persistPath: null });
    tracker.observeToolResult({
      toolName: "edit",
      input: { path: "src/a.ts" },
      content: e2.content,
      details: e2.details,
      structuredContent: e2.structuredContent,
      isError: false,
    });
    assert.equal(tracker.snapshot().clusterAttempts, 0, "clean (0 errors) must never count as an LSP error strike");
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 5A #3 (L3): refs('POST /api/v2/quotas/check') matches zero-dep node:http req.method === 'POST' && req.url === ...", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v95-raw-http-"));
  try {
    mkdirSync(join(dir, "backend/src"), { recursive: true });
    mkdirSync(join(dir, "frontend/src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "raw-http-app", type: "module" }));
    writeFileSync(
      join(dir, "backend/src/server.ts"),
      [
        `import http from "node:http";`,
        `export function createQuotaServer() {`,
        `  return http.createServer((req, res) => {`,
        `    if (req.method === "POST" && req.url === "/api/v2/quotas/check") {`,
        `      res.writeHead(200);`,
        `      res.end(JSON.stringify({ ok: true }));`,
        `      return;`,
        `    }`,
        `    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");`,
        `    if (parsed.pathname.startsWith("/api/v2/tokens")) {`,
        `      res.end("tokens");`,
        `    }`,
        `  });`,
        `}`,
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "frontend/src/quotaClient.ts"),
      `export async function checkQuota(body: unknown) {\n  return fetch("/api/v2/quotas/check", { method: "POST", body: JSON.stringify(body) });\n}\n`,
    );

    const { pi, tools } = makeToolHarness();
    registerRefsTool(pi);
    const refsTool = tools.get("refs");
    const ctx = { cwd: dir };

    const res = await refsTool.execute("refs-http-1", { target: "POST /api/v2/quotas/check" }, undefined, undefined, ctx);
    const txt = res.content[0].text;
    assert.match(txt, /backend\/src\/server\.ts/, `expected node:http handler in refs('POST /api/v2/quotas/check'):\n${txt}`);
    assert.match(txt, /frontend\/src\/quotaClient\.ts/, `expected fetch reader in refs('POST /api/v2/quotas/check'):\n${txt}`);
    assert.ok((res.structuredContent.state?.writers?.length ?? 0) >= 1, `expected >=1 writer:\n${txt}`);
    assert.ok((res.structuredContent.state?.readers?.length ?? 0) >= 1, `expected >=1 reader:\n${txt}`);

    const anyRes = await refsTool.execute("refs-http-2", { target: "GET /api/v2/tokens" }, undefined, undefined, ctx);
    const anyTxt = anyRes.content[0].text;
    assert.match(anyTxt, /backend\/src\/server\.ts/, `expected startsWith handler to match GET /api/v2/tokens:\n${anyTxt}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 5A #4 (L3): refs emits Union Literal Footprint on type Reviewer = 'alejandro' | 'adrian' + accurate Text/comment mentions outside AST", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v95-union-footprint-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "union-app", type: "module" }));
    writeFileSync(
      join(dir, "src/types.ts"),
      `export type Reviewer = "alejandro" | "adrian";\nexport function formatReviewer(r: Reviewer): string {\n  return r.toUpperCase();\n}\n`,
    );
    writeFileSync(
      join(dir, "scripts/vite-plugin.ts"),
      `export const REVIEWER_LABELS = {\n  "alejandro": "Alejandro",\n  "adrian": "Adrian",\n};\n`,
    );
    writeFileSync(
      join(dir, "src/ui.ts"),
      `import { formatReviewer, type Reviewer } from "./types";\nexport function badge(who: Reviewer) {\n  const order = ["alejandro", "adrian"];\n  return order.includes(who) ? formatReviewer(who) : "";\n}\n`,
    );
    // Single-member file that should be omitted from high-precision co-occurring list
    writeFileSync(
      join(dir, "src/unrelated.ts"),
      `export const authorNote = "alejandro";\n`,
    );

    assert.deepEqual(
      extractUnionOrEnumStringLiterals(`export type Reviewer = "alejandro" | "adrian";`, "Reviewer"),
      ["alejandro", "adrian"],
    );

    const { pi, tools } = makeToolHarness();
    registerRefsTool(pi);
    const refsTool = tools.get("refs");
    const ctx = { cwd: dir };

    // 4a. Union Literal Footprint on `src/types.ts::Reviewer`
    const unionRes = await refsTool.execute("refs-u1", { target: "src/types.ts::Reviewer" }, undefined, undefined, ctx);
    const unionTxt = unionRes.content[0].text;
    assert.match(unionTxt, /Union Literal Footprint \(Reviewer = 'alejandro' \| 'adrian'/, `expected Union Literal Footprint:\n${unionTxt}`);
    assert.match(unionTxt, /scripts\/vite-plugin\.ts/, `expected vite-plugin.ts in co-occurring files:\n${unionTxt}`);
    assert.match(unionTxt, /src\/ui\.ts/, `expected src/ui.ts in co-occurring files:\n${unionTxt}`);
    assert.doesNotMatch(unionTxt, /- src\/unrelated\.ts/, `single-member unrelated.ts must NOT clutter co-occurring list:\n${unionTxt}`);
    assert.equal(unionRes.structuredContent.unionFootprint?.singleMemberFileCount, 1);

    // 4b. `Text/comment mentions outside AST: 0` when all mentions of `formatReviewer` are AST-classified
    const cleanSymRes = await refsTool.execute("refs-u2", { target: "src/types.ts::formatReviewer" }, undefined, undefined, ctx);
    const cleanSymTxt = cleanSymRes.content[0].text;
    assert.match(cleanSymTxt, /Text\/comment mentions outside AST: 0/, `expected 0 text mentions outside AST:\n${cleanSymTxt}`);
    assert.equal(cleanSymRes.structuredContent.textMentionsOutsideAst?.count, 0);

    // 4c. Adding a comment mention in another file surfaces `Text/comment mentions outside AST: 1`
    writeFileSync(join(dir, "src/notes.ts"), `// TODO: keep formatReviewer in sync with backend\nexport const ok = true;\n`);
    const commentRes = await refsTool.execute("refs-u3", { target: "src/types.ts::formatReviewer" }, undefined, undefined, ctx);
    const commentTxt = commentRes.content[0].text;
    assert.match(commentTxt, /Text\/comment mentions outside AST: 1 \(src\/notes\.ts:1\)/, `expected 1 text mention outside AST:\n${commentTxt}`);
    assert.equal(commentRes.structuredContent.textMentionsOutsideAst?.count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 5A #5: deduplicated grep().groups with integer matchCount, broad-grep AGENTS.md gating, failure-anchor verify truncation, Rust #[cfg(test)] churn exemption, [reuse] suppression & web_fetch docs", async () => {
  // 5a. Deduplicated grep().groups with integer matchCount
  const dupGroups = extractGrepGroups({
    groups: [
      { path: "frontend/scripts/vite-studio-plugin.ts", matches: [{ line: 10, text: "adrian" }, { line: 14, text: "adrian" }] },
      { path: "frontend/scripts/vite-studio-plugin.ts", matches: [{ line: 14, text: "adrian" }, { line: 42, text: "adrian" }] },
      { path: "frontend/src/App.tsx", matches: [{ line: 5, text: "adrian" }] },
    ],
  });
  assert.equal(dupGroups?.length, 2, "duplicate hunk groups for same path must merge into 1 entry");
  assert.equal(dupGroups?.[0]?.path, "frontend/scripts/vite-studio-plugin.ts");
  assert.equal(dupGroups?.[0]?.matchCount, 3, "matchCount must be exact deduplicated integer count");
  assert.equal(dupGroups?.[1]?.matchCount, 1);

  const structured = structuredGrepMatches({
    status: "success",
    complete: true,
    nativeData: {
      groups: [
        { path: "a.ts", matches: [{ line: 1, text: "hit" }] },
        { path: "a.ts", matches: [{ line: 9, text: "hit" }] },
      ],
    },
  });
  assert.equal(structured.groups?.length, 1);
  assert.equal(structured.groups?.[0]?.matchCount, 2);

  // 5b. Broad-grep subfolder AGENTS.md relevance gating (<30% stripped; >=30% or explicit paths kept)
  resetSubfolderConventionState("sess-grep-gate");
  const broadGrepText = [
    "### [frontend/src/a.ts#11111111]",
    "1: adrian",
    "### [frontend/src/b.ts#22222222]",
    "1: adrian",
    "### [frontend/src/c.ts#33333333]",
    "1: adrian",
    "### [frontend/src/d.ts#44444444]",
    "1: adrian",
    "### [app/noise.ts#55555555]",
    "1: adrian",
    "",
    "--- Folder instructions: frontend/AGENTS.md ---",
    "# Frontend rules",
    "",
    "--- Folder instructions: app/AGENTS.md ---",
    "# App rules",
  ].join("\n");
  const filteredBroad = deduplicateFolderInstructionsText(broadGrepText, {
    sessionId: "sess-grep-gate",
    root: "/repo",
    toolName: "grep",
    input: { pattern: "adrian" },
    structuredContent: {
      matches: [
        { path: "frontend/src/a.ts", line: 1, text: "adrian" },
        { path: "frontend/src/b.ts", line: 1, text: "adrian" },
        { path: "frontend/src/c.ts", line: 1, text: "adrian" },
        { path: "frontend/src/d.ts", line: 1, text: "adrian" },
        { path: "app/noise.ts", line: 1, text: "adrian" },
      ],
    },
  });
  assert.match(filteredBroad, /frontend\/AGENTS\.md/, "frontend/ (80% >= 30%) must be retained");
  assert.doesNotMatch(filteredBroad, /app\/AGENTS\.md/, "app/ (20% < 30%) must be stripped on broad grep");

  const filteredExplicit = deduplicateFolderInstructionsText(broadGrepText, {
    sessionId: "sess-grep-gate-2",
    root: "/repo",
    toolName: "grep",
    input: { pattern: "adrian", paths: ["app"] },
  });
  assert.match(filteredExplicit, /app\/AGENTS\.md/, "explicit paths:['app'] must retain app/AGENTS.md");

  // 5c. Failure-anchor-preserving edit({ verify }) truncation
  const fillerBefore = Array.from({ length: 80 }, (_, i) => `DEBUG frame tick #${i} ${"x".repeat(40)}`).join("\n");
  const panicBlock = [
    "context line before panic",
    "thread 'tests::zero_rtt_cid' panicked at 'assertion failed: cid_mismatch', src/connection/mod.rs:3843:9",
    "note: run with RUST_BACKTRACE=1",
  ].join("\n");
  const fillerAfter = Array.from({ length: 80 }, (_, i) => `DEBUG trailing pto retry #${i} ${"y".repeat(40)}`).join("\n");
  const hugeFailLog = `${fillerBefore}\n${panicBlock}\n${fillerAfter}`;
  const bounded = boundVerifyOutput(hugeFailLog, false);
  assert.match(bounded, /panicked at 'assertion failed: cid_mismatch'/, `must preserve middle panic anchor:\n${bounded}`);
  assert.match(bounded, /frames\.search\("last:edit", "error\|FAIL\|panicked"\)/, `must include frame search hint:\n${bounded}`);

  // 5d. Exempt Rust inline #[cfg(test)] blocks from [FAULT-LINE CHURN]
  const rsDir = mkdtempSync(join(tmpdir(), "jeito-v95-rust-churn-"));
  try {
    mkdirSync(join(rsDir, "src"), { recursive: true });
    writeFileSync(
      join(rsDir, "src/connection.rs"),
      [
        `pub fn send_packet(x: u32) -> u32 {`,
        `    x + 1`,
        `}`,
        ``,
        `#[cfg(test)]`,
        `mod tests {`,
        `    use super::*;`,
        `    #[test]`,
        `    fn cid_sync_fixture() {`,
        `        assert_eq!(send_packet(1), 2);`,
        `    }`,
        `}`,
      ].join("\n"),
    );
    initGitRepo(rsDir);

    const testOnlyEditEvent = {
      toolName: "edit",
      input: { input: `[src/connection.rs#11223344]\nREPLACE 10:\n+        assert_eq!(send_packet(1), 2);` },
      details: { files: [{ path: "src/connection.rs", changes: [{ coordinates: [{ start: 10, end: 10 }] }] }] },
      content: [{ type: "text", text: "landed" }],
      isError: false,
    };
    assert.equal(isRustInlineTestOnlyEdit("src/connection.rs", testOnlyEditEvent, rsDir), true);

    const prodEditEvent = {
      toolName: "edit",
      input: { input: `[src/connection.rs#11223344]\nREPLACE 2:\n+    x + 2` },
      details: { files: [{ path: "src/connection.rs", changes: [{ coordinates: [{ start: 2, end: 2 }] }] }] },
      content: [{ type: "text", text: "landed" }],
      isError: false,
    };
    assert.equal(isRustInlineTestOnlyEdit("src/connection.rs", prodEditEvent, rsDir), false);

    // 3 consecutive inline #[cfg(test)] edit + failing cargo test loops must NOT fire [FAULT-LINE CHURN]!
    const tracker = createTwoStrikeTracker({ cwd: rsDir, persistPath: null });
    for (let i = 0; i < 3; i++) {
      assert.equal(tracker.observeToolResult(testOnlyEditEvent), null);
      const res = tracker.observeToolResult({
        toolName: "bash",
        input: { command: "cargo test" },
        content: [{ type: "text", text: "test tests::cid_sync_fixture ... FAILED" }],
        details: { exitCode: 101 },
        isError: true,
      });
      assert.equal(res, null, `Rust inline #[cfg(test)] iteration #${i + 1} must NOT trigger production [FAULT-LINE CHURN]`);
    }
  } finally {
    rmSync(rsDir, { recursive: true, force: true });
  }

  // 5e. Suppress [reuse] in guidepin/signal-bus when details.patched===true OR interpreter changed after failed codemode
  const bus = new SignalRingBuffer();
  const sampleScript = Array.from({ length: 20 }, (_, i) => `const v${i} = ${i} * 2;`).join("\n");
  bus.observeToolResult({
    toolName: "codemode",
    input: { interpreter: "quickjs", code: sampleScript },
    content: [{ type: "text", text: "Error: database is not open" }],
    details: { interpreter: "v8" },
    isError: true,
  });
  // Switch interpreter from v8/quickjs -> node right after crash with nearly identical code
  bus.observeToolResult({
    toolName: "codemode",
    input: { interpreter: "node", code: sampleScript + "\nconsole.log(v0);" },
    content: [{ type: "text", text: "ok" }],
    details: { interpreter: "node" },
    isError: false,
  });
  assert.equal(bus.snapshot().lastScriptMaxJaccard, 0, "interpreter switch right after failed codemode must suppress [reuse]");
  assert.equal(bus.snapshot().lastScriptUsedPatchOrId, true);

  // 5f. web_fetch description explicitly notes localhost / 127.0.0.1 and DOM: sidecars (wf.tables(), wf.jsonLd())
  const { pi: wsPi, tools: wsTools } = makeToolHarness();
  registerWebFetch(wsPi, { adapters: [] });
  const wfDesc = wsTools.get("web_fetch").description;
  assert.match(wfDesc, /127\.0\.0\.1/, "web_fetch description must mention 127.0.0.1");
  assert.match(wfDesc, /localhost/, "web_fetch description must mention localhost");
  assert.match(wfDesc, /wf\.tables\(\)/, "web_fetch description must mention wf.tables()");
  assert.match(wfDesc, /wf\.jsonLd\(\)/, "web_fetch description must mention wf.jsonLd()");
});
