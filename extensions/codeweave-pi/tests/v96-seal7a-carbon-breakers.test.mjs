import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { registerEditTool, boundVerifyOutput, sliceUtf16Safe } from "../src/tools/edit.ts";
import { registerRefsTool, extractUnionOrEnumStringLiterals } from "../src/tools/refs.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { shutdownLspValidation } from "../src/core/lsp-validation.ts";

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

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Carbon #6.1: build.rs panic NEVER returns false Clean
// ============================================================================
test("Carbon #6.1 (L3): lsp_validate reports status=error (never clean:true) when build.rs panics", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-buildrs-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[package]\nname = "buildrs_panic_demo"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(
      join(dir, "build.rs"),
      `fn main() {\n    panic!("codegen failed during build.rs");\n}\n`,
    );
    writeFileSync(
      join(dir, "src/lib.rs"),
      `pub fn broken() -> u32 {\n    "e0308"\n}\n`,
    );

    const { pi, tools } = makeToolHarness();
    registerLspValidateTool(pi);
    const lspTool = tools.get("lsp_validate");

    const res = await lspTool.execute("c61", { paths: ["src/lib.rs"] }, undefined, undefined, { cwd: dir });
    const txt = res.content[0].text;
    assert.equal(res.structuredContent.clean, false, `build.rs panic MUST NOT report clean=true:\n${txt}`);
    assert.equal(res.structuredContent.status, "error", `expected status=error:\n${JSON.stringify(res.structuredContent)}`);
    assert.ok(res.structuredContent.errors >= 1, `expected errors>=1:\n${JSON.stringify(res.structuredContent)}`);
    assert.equal(res.structuredContent.files[0]?.status, "error", `file status must be error:\n${txt}`);
    assert.match(txt, /Error: src\/lib\.rs/, `expected repo-relative Error line:\n${txt}`);
    assert.match(txt, /codegen failed|custom build command|panicked/i, `expected build.rs panic detail:\n${txt}`);
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #6.2: Upstream src/lib.rs compile error blocking tests/*.rs
// ============================================================================
test("Carbon #6.2 (L3): lsp_validate marks tests/integ.rs status=error when upstream src/lib.rs compile error aborts Cargo before compiling tests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-upstream-"));
  try {
    mkdirSync(join(dir, "crates/alpha/src"), { recursive: true });
    mkdirSync(join(dir, "crates/alpha/tests"), { recursive: true });
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[workspace]\nmembers = ["crates/alpha"]\nresolver = "2"\n`,
    );
    writeFileSync(
      join(dir, "crates/alpha/Cargo.toml"),
      `[package]\nname = "alpha"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(
      join(dir, "crates/alpha/src/lib.rs"),
      `pub fn ok() -> u32 {\n    "bad_lib_e0308"\n}\n`,
    );
    writeFileSync(
      join(dir, "crates/alpha/tests/integ.rs"),
      `#[test]\nfn t() {\n    let _x: u32 = "bad_integ";\n}\n`,
    );

    const { pi, tools } = makeToolHarness();
    registerLspValidateTool(pi);
    const lspTool = tools.get("lsp_validate");

    const res = await lspTool.execute("c62", { paths: ["crates/alpha/tests/integ.rs"] }, undefined, undefined, { cwd: dir });
    const txt = res.content[0].text;
    assert.equal(res.structuredContent.clean, false, `blocked tests/integ.rs MUST NOT report clean=true:\n${txt}`);
    assert.equal(res.structuredContent.status, "error");
    assert.equal(res.structuredContent.files[0]?.status, "error");
    assert.match(txt, /Blocked by \d+ compile error\(s\) in crate target crates\/alpha\/src\/lib\.rs:2/i, `expected upstream blocker note:\n${txt}`);
    assert.match(txt, /Error: crates\/alpha\/tests\/integ\.rs/, `expected clean repo-relative path:\n${txt}`);
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #6.3: --all-targets (examples/*.rs, benches/*.rs) + loose virtual workspace .rs
// ============================================================================
test("Carbon #6.3 (L3): lsp_validate catches broken examples/*.rs, benches/*.rs via --all-targets and broken loose virtual-workspace .rs via rustc", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-targets-"));
  try {
    mkdirSync(join(dir, "crates/alpha/src"), { recursive: true });
    mkdirSync(join(dir, "crates/alpha/examples"), { recursive: true });
    mkdirSync(join(dir, "crates/alpha/benches"), { recursive: true });
    mkdirSync(join(dir, "tools"), { recursive: true });
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[workspace]\nmembers = ["crates/alpha"]\nresolver = "2"\n`,
    );
    writeFileSync(
      join(dir, "crates/alpha/Cargo.toml"),
      `[package]\nname = "alpha_targets"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(join(dir, "crates/alpha/src/lib.rs"), `pub fn ok() -> u32 { 42 }\n`);
    writeFileSync(
      join(dir, "crates/alpha/examples/broken_example.rs"),
      `fn main() {\n    let _x: u32 = "broken_example_e0308";\n}\n`,
    );
    writeFileSync(
      join(dir, "crates/alpha/benches/broken_bench.rs"),
      `fn main() {\n    let _b: u32 = "broken_bench_e0308";\n}\n`,
    );
    writeFileSync(
      join(dir, "tools/loose_script.rs"),
      `pub fn loose() -> u32 {\n    "broken_loose_e0308"\n}\n`,
    );

    const { pi, tools } = makeToolHarness();
    registerLspValidateTool(pi);
    const lspTool = tools.get("lsp_validate");

    // Broken example & bench caught by --all-targets
    const exRes = await lspTool.execute(
      "c63-ex",
      { paths: ["crates/alpha/examples/broken_example.rs", "crates/alpha/benches/broken_bench.rs"] },
      undefined,
      undefined,
      { cwd: dir },
    );
    const exTxt = exRes.content[0].text;
    assert.equal(exRes.structuredContent.clean, false, `broken example/bench must fail:\n${exTxt}`);
    assert.ok(exRes.structuredContent.errors >= 2, `expected >=2 errors (example + bench):\n${exTxt}`);
    assert.match(exTxt, /Diagnostics: crates\/alpha\/examples\/broken_example\.rs/);
    assert.match(exTxt, /Diagnostics: crates\/alpha\/benches\/broken_bench\.rs/);

    // Loose virtual-workspace .rs file caught via rustc (never false Clean!)
    const looseRes = await lspTool.execute(
      "c63-loose",
      { paths: ["tools/loose_script.rs"] },
      undefined,
      undefined,
      { cwd: dir },
    );
    const looseTxt = looseRes.content[0].text;
    assert.equal(looseRes.structuredContent.clean, false, `broken loose virtual-workspace .rs must never be clean:\n${looseTxt}`);
    assert.ok(looseRes.structuredContent.errors >= 1, `expected rustc E0308 on loose file:\n${looseTxt}`);
    assert.match(looseTxt, /E0308/, `expected E0308 from standalone rustc:\n${looseTxt}`);
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #7: Cross-file macro_rules! blames touched call site via expansion.span
// ============================================================================
test("Carbon #7 (L3): cross-file macro_rules! compile error blames touched src/lib.rs invocation line via expansion.span", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-macro-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[package]\nname = "macro_demo"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(
      join(dir, "src/macros.rs"),
      `#[macro_export]\nmacro_rules! broken_internal {\n    () => {{\n        let _bad: u32 = "inside_macro_def";\n        _bad\n    }};\n}\n`,
    );
    writeFileSync(
      join(dir, "src/lib.rs"),
      `#[macro_use]\nmod macros;\n\npub fn trigger() -> u32 {\n    broken_internal!()\n}\n`,
    );

    const { pi, tools } = makeToolHarness();
    registerLspValidateTool(pi);
    const lspTool = tools.get("lsp_validate");

    const res = await lspTool.execute("c7", { paths: ["src/lib.rs"] }, undefined, undefined, { cwd: dir });
    const txt = res.content[0].text;
    assert.equal(res.structuredContent.clean, false, `touched macro caller src/lib.rs must NOT be clean:\n${txt}`);
    assert.ok(res.structuredContent.errors >= 1, `expected >=1 error on src/lib.rs:\n${txt}`);
    assert.match(txt, /Diagnostics: src\/lib\.rs/, `expected diagnostics attributed to src/lib.rs:\n${txt}`);
    assert.match(txt, /at 5:/, `expected error blamed on invocation line 5 of src/lib.rs:\n${txt}`);
    assert.match(txt, /E0308/, `expected E0308:\n${txt}`);
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #8: [workspace] exclude isolation + consistent cargo check on changedOnly + repo-relative paths
// ============================================================================
test("Carbon #8 (L3): [workspace] exclude isolates excluded crate from sibling crates, changedOnly stays on cargo check, and output uses repo-relative paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-exclude-"));
  try {
    mkdirSync(join(dir, "crates/core_pkg/src"), { recursive: true });
    mkdirSync(join(dir, "crates/excluded_pkg/src"), { recursive: true });
    writeFileSync(
      join(dir, "Cargo.toml"),
      `[workspace]\nmembers = ["crates/core_pkg"]\nexclude = [\n  "crates/excluded_pkg",\n]\nresolver = "2"\n`,
    );
    writeFileSync(
      join(dir, "crates/core_pkg/Cargo.toml"),
      `[package]\nname = "core_pkg"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(
      join(dir, "crates/core_pkg/src/lib.rs"),
      `pub fn broken_core() -> u32 {\n    "core_e0308"\n}\n`,
    );
    writeFileSync(
      join(dir, "crates/excluded_pkg/Cargo.toml"),
      `[package]\nname = "excluded_pkg"\nversion = "0.1.0"\nedition = "2021"\n`,
    );
    writeFileSync(
      join(dir, "crates/excluded_pkg/src/lib.rs"),
      `#![deny(clippy::eq_op)]\npub fn eq_lint(x: i32) -> bool {\n    x == x\n}\n`,
    );
    initGitRepo(dir);

    const { pi, tools } = makeToolHarness();
    registerLspValidateTool(pi);
    const lspTool = tools.get("lsp_validate");

    // 8.1: Validating core_pkg + excluded_pkg together must isolate buckets (NOT poison core_pkg as unavailable!)
    const bothRes = await lspTool.execute(
      "c81",
      { paths: ["crates/core_pkg/src/lib.rs", "crates/excluded_pkg/src/lib.rs"] },
      undefined,
      undefined,
      { cwd: dir },
    );
    const bothTxt = bothRes.content[0].text;
    assert.doesNotMatch(bothTxt, /Unavailable:/, `excluded crate must NOT poison bucket as Unavailable:\n${bothTxt}`);
    assert.match(bothTxt, /Diagnostics: crates\/core_pkg\/src\/lib\.rs/, `core_pkg E0308 must be reported with repo-relative path:\n${bothTxt}`);
    assert.match(bothTxt, /Clean: crates\/excluded_pkg\/src\/lib\.rs/, `excluded_pkg must check cleanly under cargo check:\n${bothTxt}`);
    assert.doesNotMatch(bothTxt, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `rendered text must show repo-relative paths, not raw temp dir prefix:\n${bothTxt}`);

    // 8.2: changedOnly: true MUST NOT switch backend from `cargo check` to `cargo clippy`!
    writeFileSync(
      join(dir, "crates/excluded_pkg/src/lib.rs"),
      `#![deny(clippy::eq_op)]\npub fn eq_lint(x: i32) -> bool {\n    let y = x;\n    y == y\n}\n`,
    );
    const noChangedOnly = await lspTool.execute(
      "c82-a",
      { paths: ["crates/excluded_pkg/src/lib.rs"], changedOnly: false },
      undefined,
      undefined,
      { cwd: dir },
    );
    const withChangedOnly = await lspTool.execute(
      "c82-b",
      { paths: ["crates/excluded_pkg/src/lib.rs"], changedOnly: true },
      undefined,
      undefined,
      { cwd: dir },
    );
    assert.equal(noChangedOnly.structuredContent.clean, true, `cargo check without includeWarnings should be clean:\n${noChangedOnly.content[0].text}`);
    assert.equal(withChangedOnly.structuredContent.clean, true, `changedOnly:true must stay on cargo check (not switch to clippy!):\n${withChangedOnly.content[0].text}`);
    assert.match(withChangedOnly.content[0].text, /cargo check/, `footer must confirm cargo check backend:\n${withChangedOnly.content[0].text}`);
  } finally {
    await shutdownLspValidation().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #9: contracts.rs else-branch inversion, Python !=, nullish req.url, Rust non-HTTP match
// ============================================================================
test("Carbon #9 (L3): refs HTTP contracts seal else-branch inversion, Python !=, strict-TS (req.url ?? ''), and Rust non-HTTP match", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-contracts-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "seal7a-http", type: "module" }));
    writeFileSync(
      join(dir, "src/server.ts"),
      [
        `export function handle(req: { method?: string; url?: string }, res: { end: (s: string) => void }) {`,
        `  if (req.method === "POST") {`,
        `    if (req.url === "/api/v2/items/create") { res.end("created"); return; }`,
        `  } else {`,
        `    if (req.url === "/api/v2/items/list") { res.end("listed"); return; }`,
        `  }`,
        `  if ((req.url ?? "").split("?")[0] === "/api/v2/quotas/strict") { res.end("strict"); return; }`,
        `  if ((req.url ?? "").startsWith("/api/v2/stream/events")) { res.end("events"); return; }`,
        `}`,
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "src/handler.py"),
      [
        `def handle(req):`,
        `    if req.method != "DELETE" and req.path == "/api/v2/py/keep":`,
        `        return "kept"`,
        `    return None`,
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "src/config.rs"),
      [
        `pub fn is_nginx_config(path: &str) -> bool {`,
        `    match path {`,
        `        "/etc/nginx/nginx_main" => true,`,
        `        _ => false,`,
        `    }`,
        `}`,
      ].join("\n"),
    );

    const { pi, tools } = makeToolHarness();
    registerRefsTool(pi);
    const refsTool = tools.get("refs");
    const ctx = { cwd: dir };

    // #9.1: else branch matches GET and NOT POST
    const listGet = await refsTool.execute("c91-g", { target: "GET /api/v2/items/list" }, undefined, undefined, ctx);
    assert.equal(listGet.structuredContent.state?.writers?.length ?? 0, 1, `GET must find else-branch writer:\n${listGet.content[0].text}`);
    const listPost = await refsTool.execute("c91-p", { target: "POST /api/v2/items/list" }, undefined, undefined, ctx);
    assert.equal(listPost.structuredContent.state?.writers?.length ?? 0, 0, `POST must NOT match else-branch of POST:\n${listPost.content[0].text}`);

    // #9.2: Python != excludes DELETE and allows GET
    const pyDel = await refsTool.execute("c92-d", { target: "DELETE /api/v2/py/keep" }, undefined, undefined, ctx);
    assert.equal(pyDel.structuredContent.state?.writers?.length ?? 0, 0, `DELETE must be excluded by Python !=:\n${pyDel.content[0].text}`);
    const pyGet = await refsTool.execute("c92-g", { target: "GET /api/v2/py/keep" }, undefined, undefined, ctx);
    assert.equal(pyGet.structuredContent.state?.writers?.length ?? 0, 1, `GET must match Python != DELETE:\n${pyGet.content[0].text}`);

    // #9.3: Strict-TS (req.url ?? "").split("?")[0] & .startsWith
    const strictRes = await refsTool.execute("c93-s", { target: "GET /api/v2/quotas/strict" }, undefined, undefined, ctx);
    assert.equal(strictRes.structuredContent.state?.writers?.length ?? 0, 1, `(req.url ?? "").split must match:\n${strictRes.content[0].text}`);
    const streamRes = await refsTool.execute("c93-e", { target: "GET /api/v2/stream/events" }, undefined, undefined, ctx);
    assert.equal(streamRes.structuredContent.state?.writers?.length ?? 0, 1, `(req.url ?? "").startsWith must match:\n${streamRes.content[0].text}`);

    // #9.4: Rust non-HTTP match_arm yields 0 writers
    const nginxRes = await refsTool.execute("c94", { target: "GET /etc/nginx/nginx_main" }, undefined, undefined, ctx);
    assert.equal(nginxRes.structuredContent.state?.writers?.length ?? 0, 0, `non-HTTP Rust match must NOT emit HTTP route:\n${nginxRes.content[0].text}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #10: extractUnionOrEnumStringLiterals & scanUnionLiteralFootprint
// ============================================================================
test("Carbon #10 (L3): extractUnionOrEnumStringLiterals & scanUnionLiteralFootprint seal overrun, commented ;, semi-free type, comments & Markdown backticks", async () => {
  // #10.1: EMPTY_ARR = [] must NEVER overrun into later `as const` array
  const arrSrc = [
    `export const EMPTY_ARR = [];`,
    `export const REAL_UNION = ["mercury", "venus", "mars"] as const;`,
  ].join("\n");
  assert.deepEqual(extractUnionOrEnumStringLiterals(arrSrc, "EMPTY_ARR"), []);
  assert.deepEqual(extractUnionOrEnumStringLiterals(arrSrc, "REAL_UNION"), ["mercury", "venus", "mars"]);

  // #10.2: `;` inside `//` comment must NOT truncate union
  const commentedUnionSrc = [
    `export type CommentedUnion =`,
    `  | "jupiter" // gas giant; largest planet`,
    `  | "saturn" /* ringed; second largest */`,
    `  | "neptune";`,
  ].join("\n");
  assert.deepEqual(
    extractUnionOrEnumStringLiterals(commentedUnionSrc, "CommentedUnion"),
    ["jupiter", "saturn", "neptune"],
  );

  // #10.3: semi:false scalar type must NOT overrun into `async function`
  const semiFreeSrc = [
    `export type ScalarId = string`,
    `async function helper() { return ["pluto", "ceres"]; }`,
  ].join("\n");
  assert.deepEqual(extractUnionOrEnumStringLiterals(semiFreeSrc, "ScalarId"), []);

  // #10.4: scanUnionLiteralFootprint ignores comments & Markdown backticks, keeps real code string literals
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-footprint-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fp-demo", type: "module" }));
    writeFileSync(
      join(dir, "src/modes.ts"),
      `export type AccessMode = "read" | "write";\n`,
    );
    writeFileSync(
      join(dir, "src/real-consumer.ts"),
      `export function check(m: string) {\n  return m === "read" || m === "write";\n}\n`,
    );
    writeFileSync(
      join(dir, "src/comment-only.ts"),
      `// Note: fs permissions can be 'read' or 'write'\n/* also 'read' and 'write' in block comment */\nexport const noop = 1;\n`,
    );
    writeFileSync(
      join(dir, "src/prose-string.ts"),
      `export const help = "Permissions can be 'read' or 'write' here";\n`,
    );
    writeFileSync(
      join(dir, "docs/guide.md"),
      "# Permissions\n\nUse `read` and `write` modes, or `'read'` / `'write'`.\n",
    );

    const { pi, tools } = makeToolHarness();
    registerRefsTool(pi);
    const refsTool = tools.get("refs");

    const res = await refsTool.execute("c104", { target: "src/modes.ts::AccessMode" }, undefined, undefined, { cwd: dir });
    const fp = res.structuredContent.unionFootprint;
    assert.ok(fp, `expected unionFootprint on AccessMode:\n${res.content[0].text}`);
    const paths = fp.coOccurringFiles.map(f => f.path);
    assert.ok(paths.includes("src/real-consumer.ts"), `real consumer must appear: ${JSON.stringify(paths)}`);
    assert.ok(!paths.includes("src/comment-only.ts"), `comment-only file must NOT appear: ${JSON.stringify(paths)}`);
    assert.ok(!paths.includes("src/prose-string.ts"), `prose-string file must NOT appear: ${JSON.stringify(paths)}`);
    assert.ok(!paths.includes("docs/guide.md"), `Markdown doc must NOT appear: ${JSON.stringify(paths)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// h1 Driver Papercut: Cold Turn-1 `refs({ queries: [...] })` Auto-Sync (never `[UNINDEXED]`)
// ============================================================================
test("Cold Turn-1 refs({ queries: [...] }) auto-syncs cold graph.sqlite and resolves bridges without [UNINDEXED]", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-cold-fusion-"));
  try {
    mkdirSync(join(dir, "src/auth"), { recursive: true });
    mkdirSync(join(dir, "src/billing"), { recursive: true });
    mkdirSync(join(dir, "src/bridge"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cold-fusion-app", type: "module" }));
    writeFileSync(
      join(dir, "src/auth/token.ts"),
      `export function verifySessionToken(raw: string): string {\n  return raw.trim();\n}\n`,
    );
    writeFileSync(
      join(dir, "src/billing/charge.ts"),
      `export function chargeAccount(uid: string, cents: number): number {\n  return uid.length + cents;\n}\n`,
    );
    writeFileSync(
      join(dir, "src/bridge/checkout.ts"),
      [
        `import { verifySessionToken } from "../auth/token.ts";`,
        `import { chargeAccount } from "../billing/charge.ts";`,
        `export function runCheckout(raw: string, cents: number): number {`,
        `  const uid = verifySessionToken(raw);`,
        `  return chargeAccount(uid, cents);`,
        `}`,
      ].join("\n"),
    );

    const { pi, tools } = makeToolHarness();
    registerRefsTool(pi);
    const refsTool = tools.get("refs");

    // Brand-new temp repo with ZERO prior graph_sync calls: Turn-1 `refs({ queries })` must warm and connect!
    const res = await refsTool.execute(
      "cold-q1",
      { queries: ["verifySessionToken", "chargeAccount"] },
      undefined,
      undefined,
      { cwd: dir },
    );
    const txt = res.content[0].text;
    assert.doesNotMatch(txt, /\[UNINDEXED\]/, `cold Turn-1 refs({ queries }) must never return [UNINDEXED]:\n${txt}`);
    assert.match(txt, /src\/bridge\/checkout\.ts/, `expected bridge file src/bridge/checkout.ts discovered on Turn 1:\n${txt}`);
    assert.equal(res.structuredContent.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Carbon #12: edit.ts middle failure anchor, capped single-line anchorMinEnd, & UTF-16 surrogate-safe slicing
// ============================================================================
test("Carbon #12 (L3): edit verify preserves middle failure anchor despite repeated pre-context, caps 35KB single error line, and emits 0 lone UTF-16 surrogates", async () => {
  // #12.2: Uncapped 35KB single AssertionError line must stay bounded (~4-5KB, never 36KB!)
  const hugeErrLine = `AssertionError: payload mismatch ${"Z".repeat(35_000)}`;
  const hugeLog = [
    ...Array.from({ length: 40 }, (_, i) => `info step ${i} ${"a".repeat(30)}`),
    hugeErrLine,
    ...Array.from({ length: 40 }, (_, i) => `tail step ${i} ${"b".repeat(30)}`),
  ].join("\n");
  const boundedHuge = boundVerifyOutput(hugeLog, false);
  assert.ok(boundedHuge.length < 6_000, `expected bounded output < 6KB, got ${boundedHuge.length} chars`);
  assert.match(boundedHuge, /AssertionError: payload mismatch/);
  assert.equal(hasLoneSurrogate(boundedHuge), false, "bounded output must have 0 lone surrogates");

  // #12.3: Surrogate pair (`🚀`) straddling VERIFY_FAIL_HEAD (700) and tail slice boundaries
  const rocketPad = "x".repeat(699) + "🚀" + "y".repeat(600) + "\n";
  const emojiLog = [
    rocketPad,
    ...Array.from({ length: 30 }, () => "progress line " + "🚀".repeat(25)),
    "ERROR: EMOJI_ANCHOR_BOOM_" + "🚀".repeat(1200),
    ...Array.from({ length: 40 }, () => "tail " + "🚀".repeat(30)),
  ].join("\n");
  const boundedEmoji = boundVerifyOutput(emojiLog, false);
  assert.equal(hasLoneSurrogate(boundedEmoji), false, "boundVerifyOutput must NEVER emit unpaired UTF-16 surrogates");
  assert.equal(hasLoneSurrogate(sliceUtf16Safe("a".repeat(699) + "🚀" + "b", 0, 700)), false);
  assert.equal(hasLoneSurrogate(sliceUtf16Safe("a".repeat(699) + "🚀" + "b", 700)), false);

  // #12.1 (L3 live edit verify): >260KB output with repeated progress lines before middle ERROR anchor
  const dir = mkdtempSync(join(tmpdir(), "jeito-v96-edit-verify-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export const v = 1;\n");
    const { pi, tools } = makeToolHarness();
    registerReadTool(pi);
    registerEditTool(pi);
    const readTool = tools.get("read");
    const editTool = tools.get("edit");
    const ctx = { cwd: dir };

    const r1 = await readTool.execute("rd", { path: "a.ts" }, undefined, undefined, ctx);
    const hash = r1.structuredContent.hash;
    // Emit >300KB of repeated identical progress lines (> EDIT_VERIFY_MAX_BYTES = 256KB) with ERROR in middle + trailing repeated lines
    const cmd = `node -e 'const fs = require("node:fs"); const line = "[runner] executing shard worker-pool-alpha-step...\\n"; fs.writeSync(1, line.repeat(5500)); fs.writeSync(1, "ERROR: CRITICAL_MIDDLE_ANCHOR_99182_FAILED\\n"); fs.writeSync(1, line.repeat(1200)); process.exit(1);'`;
    const ed = await editTool.execute(
      "ed-v",
      {
        input: `[a.ts#${hash}]\nREPLACE 1:\n+export const v = 2;`,
        verify: cmd,
      },
      undefined,
      undefined,
      ctx,
    );
    const replyTxt = ed.content[0].text;
    const verifyOut = ed.structuredContent.verify?.output ?? "";
    assert.equal(ed.structuredContent.verify?.ok, false);
    assert.match(verifyOut, /CRITICAL_MIDDLE_ANCHOR_99182_FAILED/, `structuredContent.verify.output must preserve middle error anchor:\n${verifyOut.slice(0, 1000)}`);
    assert.match(replyTxt, /CRITICAL_MIDDLE_ANCHOR_99182_FAILED/, `edit reply text must preserve middle error anchor:\n${replyTxt}`);
    assert.equal(hasLoneSurrogate(replyTxt), false, "edit reply text must have 0 lone surrogates");
    assert.equal(hasLoneSurrogate(verifyOut), false, "verify.output must have 0 lone surrogates");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
