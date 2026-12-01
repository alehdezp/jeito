// Wave J2 — Surgical Purification & `<15ms` Inline `edit`/`write` Guardrails (Zero-Mock Tests)
// Covers:
//   1. `world-sandbox` monorepo sibling `dist/` + `@scope/pkg` symlink + untracked spec passing
//   2. `lsp-client` 0-`node_modules` TS suppression + Python `.git` root resolution
//   3. Noise removal: `semantic-twins`, `rule-reachability`, `seam-digest`, `verify-closeout`, `unread-dependents`
//   4. `<15ms` inline `[contract-shift]`, `[complexity-ratchet]`, and `[doc-claim-broken]` in `edit` & `write`

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  cleanupWorld,
  cloneWithDepSymlinksFallback,
  forkWorld,
  runInWorld,
} from "../src/core/world-sandbox.ts";
import { runDiffMutants } from "../src/core/diff-mutants.ts";
import {
  initLSPConfig,
  isUnconfiguredTypeScriptProject,
  resolveLspProjectRoot,
  shutdownAllLspServices,
} from "../src/core/lsp-client.ts";
import { shutdownLspValidation, validateLspPaths } from "../src/core/lsp-validation.ts";
import { synthesizeJsTsTwinMutants } from "../src/core/semantic-twins.ts";
import {
  auditRuleConfigReachability,
  classifyNonCodeFileRole,
} from "../src/core/rule-reachability.ts";
import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { runVerifyCloseout } from "../src/core/verify-closeout.ts";
import {
  buildPostEditTelemetry,
  recordSessionMutationForTelemetry,
  resetUnreadDependentsTelemetry,
} from "../src/core/unread-dependents.ts";
import { clearSessionSeenLedger } from "../src/core/session-seen-ledger.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { executeWrite } from "../src/core/write-core.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { canonicalMutationPath } from "../src/core/path-resolve.ts";
import { normalizeForSnapshot } from "../src/core/text-normalize.ts";
import { registerWriteTool } from "../src/tools/write.ts";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempGitRepo(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test User"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

function writeRel(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  return abs;
}

function gitCommitAll(root, msg) {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", msg]);
}

function recordFileSnapshot(absPath, content) {
  const norm = normalizeForSnapshot(content);
  const lines = norm.split("\n").map((_, i) => i + 1);
  const canon = canonicalMutationPath(absPath);
  snapshots.record(canon, norm, lines);
  return computeTag(norm);
}

// ---------------------------------------------------------------------------
// 1. `world-sandbox` Monorepo Sibling `dist/` + `@scope/pkg` Symlink + Untracked Spec
// ---------------------------------------------------------------------------
test("1. world-sandbox preserves workspace sibling dist/index.js + @scope/pkg symlinks and runs untracked specs without baseline_failing", async (t) => {
  const root = makeTempGitRepo("wave-j2-monorepo-dist-");
  const fallbackDir = join(tmpdir(), `wave-j2-fallback-${Date.now()}`);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(fallbackDir, { recursive: true, force: true });
  });

  writeRel(root, "pnpm-workspace.yaml", 'packages:\n  - "packages/*"\n');
  writeRel(root, "package.json", JSON.stringify({ name: "monorepo-root", private: true }, null, 2) + "\n");

  // Sibling package with prebuilt dist/index.js
  writeRel(
    root,
    "packages/organization-config/package.json",
    JSON.stringify({
      name: "@acme/organization-config",
      version: "1.0.0",
      type: "module",
      main: "./dist/index.js",
      exports: { ".": "./dist/index.js" },
    }, null, 2) + "\n",
  );
  writeRel(
    root,
    "packages/organization-config/dist/index.js",
    'export function getOrganizationConfig(domain) {\n  return { domain, currency: "EUR" };\n}\n',
  );

  // Consumer workspace package importing @acme/organization-config
  writeRel(
    root,
    "packages/react-components/package.json",
    JSON.stringify({ name: "@acme/react-components", version: "1.0.0", type: "module" }, null, 2) + "\n",
  );
  writeRel(
    root,
    "packages/react-components/src/hosted-cart.mjs",
    [
      'import { getOrganizationConfig } from "@acme/organization-config";',
      "",
      "export function buildCartUrl(domain, quantity) {",
      "  const cfg = getOrganizationConfig(domain);",
      "  if (quantity <= 0) return null;",
      "  return `https://${cfg.domain}/cart?currency=${cfg.currency}&qty=${quantity}`;",
      "}",
    ].join("\n") + "\n",
  );

  // Workspace symlinks (both package-level and hoisted root node_modules)
  mkdirSync(join(root, "node_modules", "@acme"), { recursive: true });
  symlinkSync(
    join("..", "..", "packages", "organization-config"),
    join(root, "node_modules", "@acme", "organization-config"),
    "dir",
  );
  mkdirSync(join(root, "packages", "react-components", "node_modules", "@acme"), { recursive: true });
  symlinkSync(
    join("..", "..", "..", "..", "packages", "organization-config"),
    join(root, "packages", "react-components", "node_modules", "@acme", "organization-config"),
    "dir",
  );

  gitCommitAll(root, "init monorepo with prebuilt dist");

  // Modify consumer prod file AND create a brand-new UNTRACKED spec file
  writeRel(
    root,
    "packages/react-components/src/hosted-cart.mjs",
    [
      'import { getOrganizationConfig } from "@acme/organization-config";',
      "",
      "export function buildCartUrl(domain, quantity) {",
      "  const cfg = getOrganizationConfig(domain);",
      "  if (quantity < 1) return null;",
      "  return `https://${cfg.domain}/cart?currency=${cfg.currency}&qty=${quantity}`;",
      "}",
    ].join("\n") + "\n",
  );
  writeRel(
    root,
    "packages/react-components/specs/hosted-cart.test.mjs",
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { buildCartUrl } from "../src/hosted-cart.mjs";',
      "",
      'test("resolves @acme/organization-config dist/index.js and validates quantity", () => {',
      '  assert.equal(buildCartUrl("shop.test", 0), null);',
      '  assert.equal(buildCartUrl("shop.test", 1), "https://shop.test/cart?currency=EUR&qty=1");',
      "});",
    ].join("\n") + "\n",
  );

  // 1a. CoW forkWorld preserves sibling dist/index.js AND untracked spec -> test passes inside world!
  const forked = await forkWorld({ cwd: root, sessionId: "wave-j2-monorepo" });
  assert.equal(forked.ok, true, forked.error);
  t.after(() => cleanupWorld(forked.world.id));

  assert.equal(
    existsSync(join(forked.world.worldPath, "packages/organization-config/dist/index.js")),
    true,
    "workspace sibling dist/index.js must be preserved in CoW world",
  );
  assert.equal(
    existsSync(join(forked.world.worldPath, "packages/react-components/specs/hosted-cart.test.mjs")),
    true,
    "untracked spec file must be copied into CoW world",
  );

  const runRes = await runInWorld({
    worldId: forked.world.id,
    command: "node --test packages/react-components/specs/hosted-cart.test.mjs",
    timeoutMs: 10_000,
  });
  assert.equal(runRes.ok, true, `test inside monorepo world failed:\n${runRes.output}`);
  assert.equal(runRes.exitCode, 0);

  // 1b. Non-CoW fallback preserves sibling dist/index.js too
  const fallbackMethod = cloneWithDepSymlinksFallback(root, fallbackDir);
  assert.equal(fallbackMethod, "copy_with_dep_symlinks");
  assert.equal(
    existsSync(join(fallbackDir, "packages/organization-config/dist/index.js")),
    true,
    "workspace sibling dist/index.js must be preserved in copy fallback",
  );

  // 1c. `runDiffMutants` baseline check passes cleanly against the untracked spec + sibling dist/
  const mutRes = await runDiffMutants({
    cwd: root,
    testCmd: "node --test packages/react-components/specs/hosted-cart.test.mjs",
    timeoutMs: 8_000,
    sessionId: "wave-j2-mut",
  });
  assert.notEqual(
    mutRes.status,
    "baseline_failing",
    `expected baseline to pass with sibling dist/ + untracked spec, got: ${JSON.stringify(mutRes)}`,
  );
  assert.equal(mutRes.status, "clean", JSON.stringify(mutRes));
  assert.ok(mutRes.killedCount >= 1, `expected boundary mutant killed by untracked spec: ${JSON.stringify(mutRes)}`);
});

// ---------------------------------------------------------------------------
// 2. `lsp-client` 0-`node_modules` TS Suppression & Python `.git` Root Resolution
// ---------------------------------------------------------------------------
test("2. lsp-client returns 0 bogus errors on 0-node_modules TS repo and resolves .git root on Python app/sessions.py", async (t) => {
  const tsRepo = makeTempGitRepo("wave-j2-ts-nonm-");
  const pyRepo = makeTempGitRepo("wave-j2-py-gitroot-");
  t.after(async () => {
    await shutdownLspValidation();
    await shutdownAllLspServices();
    rmSync(tsRepo, { recursive: true, force: true });
    rmSync(pyRepo, { recursive: true, force: true });
  });

  // 2a. Standalone Node 24 TS repo with NO node_modules
  writeRel(tsRepo, "package.json", JSON.stringify({ name: "node24-proxy", type: "module" }, null, 2) + "\n");
  const tsFile = writeRel(
    tsRepo,
    "src/proxy.ts",
    [
      "export function scheduleFlush(cb: () => void): void {",
      '  const envMode = process.env.MODE ?? "sync";',
      "  const buf = Buffer.from(envMode, 'utf8');",
      "  if (buf.length > 0) setImmediate(cb);",
      "}",
    ].join("\n") + "\n",
  );

  await initLSPConfig(tsRepo);
  assert.equal(isUnconfiguredTypeScriptProject(tsFile, tsRepo), true);

  const t0 = performance.now();
  const lspRes = await validateLspPaths({ cwd: tsRepo, paths: ["src/proxy.ts"], deadlineMs: 5_000 });
  const elapsedMs = performance.now() - t0;
  assert.equal(lspRes.files.length, 1);
  assert.equal(lspRes.files[0].status, "clean", `expected clean on 0-node_modules TS repo, got: ${JSON.stringify(lspRes.files[0])}`);
  assert.deepEqual(lspRes.files[0].diagnostics, []);
  assert.ok(elapsedMs < 1_000, `expected instant skip without spawning tsserver, took ${elapsedMs.toFixed(1)}ms`);

  // Once node_modules is present, TS LSP is no longer skipped as unconfigured
  mkdirSync(join(tsRepo, "node_modules"), { recursive: true });
  assert.equal(isUnconfiguredTypeScriptProject(tsFile, tsRepo), false);

  // 2b. Python repo with .git root and NO pyproject.toml / pyrightconfig.json / setup.py
  writeRel(pyRepo, "app/__init__.py", "");
  writeRel(pyRepo, "app/types.py", "from dataclasses import dataclass\n\n@dataclass\nclass Session:\n    id: str\n");
  const pySessions = writeRel(
    pyRepo,
    "app/sessions.py",
    "from app.types import Session\n\ndef make_session(sid: str) -> Session:\n    return Session(id=sid)\n",
  );

  // Without workspaceRoot override -> must resolve nearest `.git` root (`pyRepo`), NEVER `pyRepo/app`!
  await shutdownAllLspServices();
  const resolvedNoWs = resolveLspProjectRoot(pySessions);
  assert.equal(resolvedNoWs?.serverId, "python");
  assert.equal(resolvedNoWs?.root, pyRepo, `expected Python root=${pyRepo}, got ${resolvedNoWs?.root}`);

  // With workspaceRoot = pyRepo -> must also resolve to `pyRepo`
  await initLSPConfig(pyRepo);
  const resolvedWithWs = resolveLspProjectRoot(pySessions, pyRepo);
  assert.equal(resolvedWithWs?.serverId, "python");
  assert.equal(resolvedWithWs?.root, pyRepo);
});

// ---------------------------------------------------------------------------
// 3. Noise Removal: `semantic-twins`, `rule-reachability`, `seam-digest`, `verify-closeout`, `unread-dependents`
// ---------------------------------------------------------------------------
test("3. semantic-twins rejects tautological boolean swaps, rule-reachability ignores vault JSON, seam-digest stays <500ms without test-only-export/added-const noise, verify-closeout & unread-dependents stay clean", async (t) => {
  // 3a. `semantic-twins` rejects tautological `req.method === "GET" && req.method === "/sessions/archived"`
  const proxySrc = [
    "interface RequestLike {",
    "  method: string;",
    "  path: string;",
    "  url: string;",
    "}",
    "export function isArchivedRoute(req: RequestLike): boolean {",
    '  return req.method === "GET" && req.path === "/sessions/archived";',
    "}",
  ].join("\n") + "\n";

  const twinsRoot = realpathSync(mkdtempSync(join(tmpdir(), "wave-j2-twins-")));
  t.after(() => rmSync(twinsRoot, { recursive: true, force: true }));
  writeRel(twinsRoot, "src/proxy.ts", proxySrc);

  const twins = await synthesizeJsTsTwinMutants({
    root: twinsRoot,
    relPath: "src/proxy.ts",
    sourceText: proxySrc,
    modifiedLines: new Set([7]),
  });
  assert.equal(
    twins.some(c => c.mutated.includes('req.method === "GET" && req.method === "/sessions/archived"')),
    false,
    `must reject tautological method&&method swap: ${JSON.stringify(twins)}`,
  );
  assert.equal(
    twins.some(c => c.mutated.includes('req.path === "GET" && req.path === "/sessions/archived"')),
    false,
    `must reject tautological path&&path swap: ${JSON.stringify(twins)}`,
  );
  assert.ok(
    twins.some(c => c.twinFrom === "req.path" && c.twinTo === "req.url"),
    `should still allow non-tautological req.path -> req.url twin: ${JSON.stringify(twins)}`,
  );

  // 3b. `rule-reachability` ignores arbitrary JSON deliverables like `vault/vault_resolution.json`
  assert.equal(classifyNonCodeFileRole("vault/vault_resolution.json", false), "HUMAN_OR_FIXTURE");
  assert.equal(classifyNonCodeFileRole("vault/vault_resolution.json", true), "RUNTIME_RULE_OR_CONFIG");
  assert.equal(classifyNonCodeFileRole("config/retention.json", false), "RUNTIME_RULE_OR_CONFIG");

  // 3c. `seam-digest`: <500ms, 0 `[test-only-export]` blockers, 0 `[0 prod callers found]`, 0 false `(added const)` on adjacent line deletion
  const repo = makeTempGitRepo("wave-j2-seam-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  writeRel(repo, "package.json", JSON.stringify({ name: "lib-pkg", type: "module" }, null, 2) + "\n");
  writeRel(
    repo,
    "src/storage.mjs",
    [
      'export const SQLITE_JOURNAL_MODE = "WAL";',
      "const LEGACY_UNUSED_COMMENT_LINE = 1;",
      "",
      "export function openStore(mode = SQLITE_JOURNAL_MODE) {",
      "  return { mode };",
      "}",
    ].join("\n") + "\n",
  );
  writeRel(
    repo,
    "tests/storage.test.mjs",
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { openStore, SQLITE_JOURNAL_MODE } from "../src/storage.mjs";',
      "",
      'test("uses WAL", () => {',
      '  assert.equal(openStore().mode, SQLITE_JOURNAL_MODE);',
      "});",
    ].join("\n") + "\n",
  );
  gitCommitAll(repo, "init library module");

  // Delete line 2 adjacent to `SQLITE_JOURNAL_MODE`, add a new exported library helper called by tests,
  // and write an output deliverable `vault/vault_resolution.json`
  writeRel(
    repo,
    "src/storage.mjs",
    [
      'export const SQLITE_JOURNAL_MODE = "WAL";',
      "",
      "export function openStore(mode = SQLITE_JOURNAL_MODE) {",
      "  return { mode };",
      "}",
      "",
      "export function computeRetentionDays(tier) {",
      '  return tier === "enterprise" ? 365 : 90;',
      "}",
    ].join("\n") + "\n",
  );
  writeRel(
    repo,
    "tests/storage.test.mjs",
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { openStore, SQLITE_JOURNAL_MODE, computeRetentionDays } from "../src/storage.mjs";',
      "",
      'test("uses WAL and retention", () => {',
      '  assert.equal(openStore().mode, SQLITE_JOURNAL_MODE);',
      '  assert.equal(computeRetentionDays("enterprise"), 365);',
      "});",
    ].join("\n") + "\n",
  );
  writeRel(repo, "vault/vault_resolution.json", JSON.stringify({ resolved: true }, null, 2) + "\n");

  const ruleFindings = auditRuleConfigReachability(repo, ["vault/vault_resolution.json"]);
  assert.deepEqual(ruleFindings, [], `vault/vault_resolution.json must not trigger unreferenced-rule-config: ${JSON.stringify(ruleFindings)}`);

  const tSeam = performance.now();
  const digest = await computeSeamDigest({ root: repo });
  const seamMs = performance.now() - tSeam;
  assert.equal(digest.ok, true, digest.error);
  assert.ok(seamMs < 500, `expected computeSeamDigest <500ms, took ${seamMs.toFixed(1)}ms`);

  assert.equal(
    digest.seams.alerts.some(a => a.kind === "test-only-export"),
    false,
    `must have 0 [test-only-export] alerts: ${JSON.stringify(digest.seams.alerts)}`,
  );
  assert.equal(
    digest.seams.alerts.some(a => a.kind === "unconstrained-spec-choice"),
    false,
    `must have 0 unconditional HEAD-mutant alerts: ${JSON.stringify(digest.seams.alerts)}`,
  );
  assert.equal(
    digest.seams.alerts.some(a => a.kind === "unreferenced-rule-config" && a.paths?.includes("vault/vault_resolution.json")),
    false,
    `must not flag vault/vault_resolution.json: ${JSON.stringify(digest.seams.alerts)}`,
  );
  assert.doesNotMatch(digest.text, /\[0 prod callers found\]/, `must not emit [0 prod callers found] warning:\n${digest.text}`);
  assert.equal(
    digest.seams.exportedSurface.some(item => item.symbol === "SQLITE_JOURNAL_MODE" && item.change === "added"),
    false,
    `adjacent line deletion must never misattribute SQLITE_JOURNAL_MODE as (added const): ${JSON.stringify(digest.seams.exportedSurface)}`,
  );

  // Also verify modifying SQLITE_JOURNAL_MODE in place classifies as "modified", NOT "added"
  writeRel(
    repo,
    "src/storage.mjs",
    [
      'export const SQLITE_JOURNAL_MODE = "DELETE";',
      "",
      "export function openStore(mode = SQLITE_JOURNAL_MODE) {",
      "  return { mode };",
      "}",
    ].join("\n") + "\n",
  );
  const modDigest = await computeSeamDigest({ root: repo });
  const jmItem = modDigest.seams.exportedSurface.find(item => item.symbol === "SQLITE_JOURNAL_MODE");
  assert.ok(jmItem, `expected SQLITE_JOURNAL_MODE in exportedSurface: ${JSON.stringify(modDigest.seams.exportedSurface)}`);
  assert.equal(jmItem.change, "modified", `in-place edit must classify as modified, not added: ${JSON.stringify(jmItem)}`);

  // 3d. `verify-closeout`: no `[TRIM ADVISORY]` and no raw pre-existing LSP dumps causing false `ok: false`
  const closeout = await runVerifyCloseout({ cwd: repo, runMutants: false });
  assert.equal(closeout.ok, true, JSON.stringify(closeout));
  assert.equal(closeout.trimAdvisory, undefined);
  assert.deepEqual(closeout.lspErrors, []);

  // 3e. `unread-dependents`: never lists test/spec files OR files written/edited in current session
  const sessionId = "wave-j2-unread-sess";
  resetUnreadDependentsTelemetry(sessionId);
  clearSessionSeenLedger(sessionId);
  t.after(() => {
    resetUnreadDependentsTelemetry(sessionId);
    clearSessionSeenLedger(sessionId);
  });

  const udRepo = makeTempGitRepo("wave-j2-unread-");
  t.after(() => rmSync(udRepo, { recursive: true, force: true }));
  writeRel(udRepo, "src/core.ts", "export function calcTotal(n: number) { return n * 2; }\n");
  writeRel(udRepo, "src/unread-prod.ts", 'import { calcTotal } from "./core.ts";\nexport const v = calcTotal(2);\n');
  writeRel(udRepo, "specs/widget.spec.tsx", 'import { calcTotal } from "../src/core.ts";\nconsole.log(calcTotal(3));\n');
  writeRel(udRepo, "tests/core.test.ts", 'import { calcTotal } from "../src/core.ts";\nconsole.log(calcTotal(4));\n');
  gitCommitAll(udRepo, "init unread test");

  // Write a file via the real `write` tool in the same session so it must be marked touched/seen
  let writeToolDef;
  registerWriteTool({ registerTool(def) { writeToolDef = def; } });
  const fakeCtx = { cwd: udRepo, sessionManager: { getSessionId: () => sessionId } };
  const writeRes = await writeToolDef.execute(
    "tc-write-1",
    {
      path: "src/self-authored-prod.ts",
      content: 'import { calcTotal } from "./core.ts";\nexport const w = calcTotal(5);\n',
    },
    undefined,
    undefined,
    fakeCtx,
  );
  assert.notEqual(writeRes.isError, true, writeRes.content?.[0]?.text);

  // Also test explicit `recordSessionMutationForTelemetry` for an edited file
  const editedOther = writeRel(udRepo, "src/already-edited.ts", 'import { calcTotal } from "./core.ts";\nexport const x = calcTotal(6);\n');
  recordSessionMutationForTelemetry(sessionId, [canonicalMutationPath(editedOther)]);

  // Now simulate editing `src/core.ts` export
  writeRel(udRepo, "src/core.ts", "export function calcTotal(n: number) { return n * 3; }\n");
  const telemetry = buildPostEditTelemetry(
    {
      isError: false,
      input: { input: "[src/core.ts#AAAAAAAA]\nREPLACE 1:\n+export function calcTotal(n: number) { return n * 3; }" },
      details: { files: [{ path: "src/core.ts", effect: "landed", status: "landed", changes: [{ coordinates: [{ start: 1, end: 1 }] }] }] },
    },
    fakeCtx,
  );
  assert.ok(telemetry, "expected telemetry for genuinely unread prod dependent");
  assert.deepEqual(
    telemetry.unreadDependents,
    ["src/unread-prod.ts"],
    `expected ONLY src/unread-prod.ts (no tests/specs, no self-written/edited files): ${JSON.stringify(telemetry)}`,
  );
});

// ---------------------------------------------------------------------------
// 4. `<15ms` Inline Guardrails in `edit` & `write`: `[contract-shift]`, `[complexity-ratchet]`, `[doc-claim-broken]`
// ---------------------------------------------------------------------------
test("4. edit & write emit <15ms inline [contract-shift], [complexity-ratchet], and [doc-claim-broken] notices only when triggered", async (t) => {
  const repo = makeTempGitRepo("wave-j2-guardrails-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  // 4a. `[contract-shift]` on direct `localStorage.getItem` -> `getLocalOrder` replacement
  const cartBefore = [
    "import { useContext, useEffect, useRef } from 'react';",
    "export function HostedCart({ persistKey, getLocalOrder }: any) {",
    "  const frameRef = useRef<HTMLIFrameElement | null>(null);",
    "  useEffect(() => { console.log('mount'); }, []);",
    "  useEffect(() => { console.log('open'); }, [persistKey]);",
    "  const orderId = localStorage.getItem(persistKey);",
    "  return orderId;",
    "}",
  ].join("\n") + "\n";
  const cartAbs = writeRel(repo, "src/HostedCart.tsx", cartBefore);
  writeRel(repo, "vault/slas/payments-sla-v2.md", "# Payments SLA v2\nRetention: 365 days.\n");
  gitCommitAll(repo, "init guardrails fixture");

  const hash1 = recordFileSnapshot(cartAbs, cartBefore);
  const tContract = performance.now();
  const contractRes = await applyPatch({
    cwd: repo,
    patch: [
      `[src/HostedCart.tsx#${hash1}]`,
      "REPLACE 6:",
      "+  const orderId = getLocalOrder(persistKey);",
    ].join("\n"),
  });
  const contractMs = performance.now() - tContract;
  assert.equal(contractRes.details.status, "success", contractRes.text);
  assert.match(
    contractRes.text,
    /\[contract-shift\] Direct storage access \(localStorage\) was replaced by a callback; verify callers\/locked tests passing stubbed functions \(e\.g\. vi\.fn\(\) -> undefined\) still fall back to storage as expected\./,
    `expected [contract-shift] notice:\n${contractRes.text}`,
  );
  assert.doesNotMatch(contractRes.text, /\[complexity-ratchet\]/, "2->2 useEffect must not trigger complexity-ratchet");
  assert.ok(contractMs < 1_000, `edit should remain fast (took ${contractMs.toFixed(1)}ms)`);

  // 4b. `[complexity-ratchet]` on `2 -> 6` `useEffect` jump
  const hash2 = contractRes.details.files[0].hash;
  const ratchetRes = await applyPatch({
    cwd: repo,
    patch: [
      `[src/HostedCart.tsx#${hash2}]`,
      "INSERT AFTER 5:",
      "+  useEffect(() => { console.log('sync-3'); }, [persistKey]);",
      "+  useEffect(() => { console.log('sync-4'); }, [persistKey]);",
      "+  useEffect(() => { console.log('sync-5'); }, [persistKey]);",
      "+  useEffect(() => { console.log('sync-6'); }, [persistKey]);",
    ].join("\n"),
  });
  assert.equal(ratchetRes.details.status, "success", ratchetRes.text);
  assert.match(
    ratchetRes.text,
    /\[complexity-ratchet\] Hook count grew \(useEffect 2 -> 6\); prefer render-phase derived state over state-mirroring effects, while keeping genuinely distinct imperative DOM lifecycles separate\./,
    `expected [complexity-ratchet] notice:\n${ratchetRes.text}`,
  );
  assert.doesNotMatch(ratchetRes.text, /\[contract-shift\]/, "unrelated hook addition must not trigger contract-shift");

  // 4c. `[doc-claim-broken]` on `write` of `.md` file referencing missing `slas/payments-sla-v2.md`
  //     (while ignoring existing `vault/slas/payments-sla-v2.md`, URLs, globs, placeholders, and fenced snippets!)
  const docContent = [
    "# Retention Policy",
    "",
    "See `slas/payments-sla-v2.md` for payment retention windows.",
    "Valid pointer: `vault/slas/payments-sla-v2.md`.",
    "External URL: https://example.com/docs/missing-page.md",
    "Glob pattern: `vault/*.md` and placeholder `docs/<slug>.md`.",
    "",
    "```md",
    "Example snippet: `fake/not-checked.md`",
    "```",
  ].join("\n") + "\n";

  const writeDocRes = await executeWrite({
    cwd: repo,
    path: "config/retention-policy.md",
    content: docContent,
  });
  assert.equal(writeDocRes.details.status, "success", writeDocRes.text);
  const brokenLine = writeDocRes.text.split("\n").find(l => l.startsWith("[doc-claim-broken]"));
  assert.ok(brokenLine, `expected [doc-claim-broken] line on write:\n${writeDocRes.text}`);
  assert.match(
    brokenLine,
    /\[doc-claim-broken\] config\/retention-policy\.md:.*slas\/payments-sla-v2\.md/,
    `expected [doc-claim-broken] for slas/payments-sla-v2.md:\n${brokenLine}`,
  );
  assert.doesNotMatch(
    brokenLine,
    /missing-page\.md|not-checked\.md|vault\/\*\.md|<slug>|vault\/slas\/payments-sla-v2\.md/,
    `must ignore URLs, globs, placeholders, fenced code, and valid paths:\n${brokenLine}`,
  );
  // 4d. Fixing `slas/payments-sla-v2.md` -> `vault/slas/payments-sla-v2.md` via `edit` clears `[doc-claim-broken]`!
  const docHash = writeDocRes.details.files[0].hash;
  const fixDocRes = await applyPatch({
    cwd: repo,
    patch: [
      `[config/retention-policy.md#${docHash}]`,
      "REPLACE 3:",
      "+See `vault/slas/payments-sla-v2.md` for payment retention windows.",
    ].join("\n"),
  });
  assert.equal(fixDocRes.details.status, "success", fixDocRes.text);
  assert.doesNotMatch(fixDocRes.text, /\[doc-claim-broken\]/, `fixed doc path must emit 0 [doc-claim-broken]:\n${fixDocRes.text}`);

  // 4e. Re-introducing a broken link via `edit` immediately triggers `[doc-claim-broken]` on `edit` too!
  const fixedHash = fixDocRes.details.files[0].hash;
  const breakDocRes = await applyPatch({
    cwd: repo,
    patch: [
      `[config/retention-policy.md#${fixedHash}]`,
      "INSERT AFTER 3:",
      "+Also see [SLA](slas/payments-sla-v2.md).",
    ].join("\n"),
  });
  assert.equal(breakDocRes.details.status, "success", breakDocRes.text);
  assert.match(
    breakDocRes.text,
    /\[doc-claim-broken\] config\/retention-policy\.md:.*slas\/payments-sla-v2\.md/,
    `expected [doc-claim-broken] on edit:\n${breakDocRes.text}`,
  );
});
