import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerReadTool } from "../src/tools/read.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerLspValidateTool } from "../src/tools/lsp-validate.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { shutdownAllLspServices } from "../src/core/lsp-client.ts";

after(async () => {
  await shutdownAllLspServices();
});

function createHarness(cwd) {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    getActiveTools() {
      return [...tools.keys()];
    },
  };
  registerReadTool(pi);
  registerEditTool(pi);
  registerLspValidateTool(pi);
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => `v8-test-${Date.now()}`,
      getBranch: () => [],
    },
  };
  return {
    async call(name, args) {
      const tool = tools.get(name);
      assert.ok(tool, `tool ${name} not registered`);
      const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
      return tool.execute(`call-${Math.random().toString(36).slice(2)}`, prepared, undefined, undefined, ctx);
    },
  };
}

test("L3: read({ path, grep, context }) merges ±context windows, emits AST Within + badge, and grants SnapshotStore authority for immediate Turn-2 edit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-read-grep-"));
  try {
    const filler = Array.from({ length: 420 }, (_, i) => `export const pad_${i} = ${i};`).join("\n");
    const src = [
      "export class EvidenceStore {",
      "  ensureDb() {",
      "    const ddl = `",
      "      CREATE TABLE IF NOT EXISTS frames (",
      "        id TEXT PRIMARY KEY,",
      "        status TEXT",
      "      );`,",
      "    return ddl;",
      "  }",
      "}",
      filler,
      "export function migrateFrames() {",
      "  const q = 'CREATE TABLE IF NOT EXISTS pins (id INTEGER PRIMARY KEY);';",
      "  return q;",
      "}",
    ].join("\n");
    writeFileSync(join(dir, "big-store.ts"), src, "utf8");
    snapshots.clear();

    const harness = createHarness(dir);
    const res = await harness.call("read", { path: "big-store.ts", grep: "CREATE TABLE", context: 2 });
    assert.ok(!res.isError, `expected success, got: ${res.content?.[0]?.text}`);
    const text = res.content[0].text;
    assert.match(text, /^\[MATCHED 2 windows \(\d+\/\d+ lines\) · EXHAUSTIVE in file\]/);
    assert.match(text, /\[big-store\.ts#[0-9A-F]{8}\]/);
    assert.match(text, /Within: .*ensureDb/);
    assert.match(text, /Within: .*migrateFrames/);

    // Turn 2: edit immediately using the #HASH from read({ grep }) with ZERO extra read calls!
    const hash = res.details.tag;
    assert.ok(hash && /^[0-9A-F]{8}$/.test(hash), "expected 8-char uppercase hash");
    const editRes = await harness.call("edit", {
      input: `[big-store.ts#${hash}]\nREPLACE MATCH:\n-        status TEXT\n+        status TEXT NOT NULL`,
    });
    assert.ok(!editRes.isError, `Turn-2 edit should succeed immediately: ${editRes.content?.[0]?.text}`);
    const disk = readFileSync(join(dir, "big-store.ts"), "utf8");
    assert.match(disk, /status TEXT NOT NULL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L3: read inline shorthand path?/pattern/, filter/pattern aliases, regex->literal fallback, gitignored file bypass, and secret refusal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-read-shorthand-"));
  try {
    writeFileSync(join(dir, ".gitignore"), "ignored.log\n", "utf8");
    const fakeBearer = ["Bearer", "demo0000000000000000"].join(" ");
    writeFileSync(join(dir, "ignored.log"), `ok line 1\nERR [unclosed_bracket ${fakeBearer}\nok line 3\n`, "utf8");
    writeFileSync(join(dir, "other.ts"), "export const marker = 'CREATE TABLE demo';\n", "utf8");
    const fakeEnvVal = ["demo", "env", "val", "00000000"].join("_");
    writeFileSync(join(dir, ".env"), `DEMO_KEY=${fakeEnvVal}\n`, "utf8");

    const harness = createHarness(dir);

    // 1. Inline shorthand read("other.ts?/CREATE TABLE/")
    const rInline = await harness.call("read", { path: "other.ts?/CREATE TABLE/" });
    assert.ok(!rInline.isError);
    assert.match(rInline.content[0].text, /\[MATCHED 1 windows/);
    assert.match(rInline.content[0].text, /CREATE TABLE demo/);

    // 2. Silent aliases filter & pattern + literal fallback on invalid regex "[unclosed_bracket" + gitignored file bypass + redactSecrets
    const rIgnored = await harness.call("read", {
      path: "ignored.log",
      filter: "[unclosed_bracket",
      redactSecrets: true,
    });
    assert.ok(!rIgnored.isError, `expected gitignored file to be readable by explicit name: ${rIgnored.content[0].text}`);
    assert.match(rIgnored.content[0].text, /unclosed_bracket/);
    assert.equal(rIgnored.content[0].text.includes("demo0000000000000000"), false);

    // 3. Batch paths with grep
    const rBatch = await harness.call("read", {
      paths: ["other.ts", "ignored.log"],
      pattern: "CREATE TABLE|unclosed_bracket",
      context: 1,
    });
    assert.ok(!rBatch.isError);
    assert.match(rBatch.content[0].text, /other\.ts#/);
    assert.match(rBatch.content[0].text, /ignored\.log#/);

    // 4. Secret file refusal (.env)
    const rSecret = await harness.call("read", { path: ".env", grep: "DEMO_KEY" });
    assert.equal(rSecret.isError, true);
    assert.match(rSecret.content[0].text, /Read refused: cannot grep secret\/credential file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L3: Anomaly-First ShapeDigest v2 slices >32KB JSON with outlier @r712, :1..20, and mandatory ⚠ PARTIAL: banner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-shapedigest-"));
  try {
    const rows = Array.from({ length: 800 }, (_, i) => ({
      id: i,
      status: i === 712 ? "CRITICAL_CRASH" : "ok",
      latencyMs: i === 712 ? 98765 : 12 + (i % 7),
      service: "billing-worker",
      ...(i === 712 ? { errorDetail: "deadlock on ledger_tx" } : {}),
    }));
    const payload = {
      meta: { has_more: true, next_cursor: "cur_800", total_count: 5000 },
      rows,
    };
    const jsonPath = join(dir, "events.json");
    writeFileSync(jsonPath, JSON.stringify(payload), "utf8");

    const harness = createHarness(dir);

    // 1. Bare read triggers Anomaly-First ShapeDigest v2 + ⚠ PARTIAL: banner + outlier @r712
    const digestRes = await harness.call("read", { path: "events.json" });
    assert.ok(!digestRes.isError);
    const digestText = digestRes.content[0].text;
    assert.match(digestText, /⚠ PARTIAL:/);
    assert.match(digestText, /Shape:/);
    assert.match(digestText, /@r712/);
    assert.match(digestText, /CRITICAL_CRASH/);

    // 2. 0-based outlier slice `:@r712`
    const outlierRes = await harness.call("read", { path: "events.json::rows:@r712" });
    assert.ok(!outlierRes.isError);
    assert.match(outlierRes.content[0].text, /CRITICAL_CRASH/);
    assert.match(outlierRes.content[0].text, /deadlock on ledger_tx/);

    // 3. 1-based range slice `:1..20`
    const pageRes = await harness.call("read", { path: "events.json::rows{id,status}:1..20" });
    assert.ok(!pageRes.isError);
    assert.match(pageRes.content[0].text, /20\/800 rows/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L3: lsp_validate({}) auto-discovers git-modified .ts file PLUS direct 1-hop .tsx importer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-lsp-auto-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, jsx: "react-jsx", noEmit: true, target: "ES2022", moduleResolution: "bundler" },
      include: ["src/**/*"],
    }), "utf8");
    writeFileSync(join(dir, "src", "types.ts"), "export interface BadgeProps { label: string; }\n", "utf8");
    writeFileSync(join(dir, "src", "Badge.tsx"), "import type { BadgeProps } from './types';\nexport function Badge(p: BadgeProps) { return p.label; }\n", "utf8");

    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // Modify ONLY src/types.ts (leaving src/Badge.tsx untouched in git status!)
    writeFileSync(join(dir, "src", "types.ts"), "export interface BadgeProps { title: string; }\n", "utf8");

    const harness = createHarness(dir);
    const res = await harness.call("lsp_validate", {});
    const text = res.content?.[0]?.text ?? "";
    // Verify auto-discovery normalization included BOTH modified file AND direct 1-hop .tsx importer!
    assert.match(text, /auto-discovered 1 git-modified .* \+ 1 direct 1-hop importer/i);
    const checkedFiles = (res.details?.files ?? []).map((f) => String(f.path ?? ""));
    assert.ok(checkedFiles.some((p) => p.endsWith("src/types.ts")), `expected src/types.ts in ${JSON.stringify(checkedFiles)}`);
    assert.ok(checkedFiles.some((p) => p.endsWith("src/Badge.tsx")), `expected direct 1-hop importer src/Badge.tsx in ${JSON.stringify(checkedFiles)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
