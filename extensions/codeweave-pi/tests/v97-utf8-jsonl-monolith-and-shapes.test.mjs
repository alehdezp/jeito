// v97 Slice A L3 regression suite:
// 1. Rust pi-nav UTF-8 char-boundary panic fix (`??` + em-dash/emoji in .jsonl)
// 2. Rust ast_grep Call-Shape object-key normalization (30 callers -> 1 primary shape + commonKeys)
// 3. Rust `impl Type::method_name` outline, grep Within:, & read("mod.rs::process_payload")
// 4. read("file.jsonl::rows{col}:A..B") glob collision fix
// 5. read({ path, grep }) over >4KB JSONL lines + (?i) flags + single-line @chars= windowing
// 6. Monolith >300L read({ path, grep }) [Imports: L1..importEnd] + enclosing AST block expansion
// 7. Multi-word refs({ queries: ["hold adjustment", "store credit"] }) fallback
// 8. diff({ view: "seams" }) orphan added UPPER_SNAKE_CASE env/config key detection

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerReadTool } from "../src/tools/read.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerRefsTool } from "../src/tools/refs.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { computeSeamDigest } from "../src/core/seam-digest.ts";
import { astShapesWithPiNav } from "../src/core/pi-nav-native.ts";

function createToolHarness() {
  const tools = new Map();
  const pi = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on() {},
    appendEntry() {},
  };
  registerReadTool(pi);
  registerGrepTool(pi);
  registerRefsTool(pi);
  registerDiffTool(pi);
  return {
    async call(name, params, cwd) {
      const t = tools.get(name);
      assert.ok(t, `tool ${name} not registered`);
      return t.execute(`call-${name}-${Date.now()}`, params, undefined, undefined, { cwd });
    },
  };
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("1. Rust pi-nav grep handles zero-width quantifiers (`a??`, `.??`) over UTF-8 em-dashes and emojis without panicking", async () => {
  const dir = makeTempDir("jeito-v97-utf8-");
  try {
    const jsonlPath = join(dir, "transcript.jsonl");
    const line1 = `${"a".repeat(185)}—tail foo?? bar 🎉`;
    const line2 = JSON.stringify({
      id: 2,
      text: `${"x".repeat(1200)}—middle—${"y".repeat(1600)}🦀🔥—tail`,
    });
    writeFileSync(jsonlPath, `${line1}\n${line2}\n`, "utf8");

    const harness = createToolHarness();
    for (const pattern of ["a??", ".??", "foo??|🦀"]) {
      const res = await harness.call("grep", { pattern, paths: [jsonlPath], syntax: "regex" }, dir);
      const text = res.content[0].text;
      assert.equal(res.isError, undefined, `pattern ${pattern} errored: ${text}`);
      assert.ok(!text.includes("pi-nav:panic"), `pattern ${pattern} panicked: ${text}`);
      assert.equal(res.structuredContent.ok, true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. ast_grep Call-Shape clusters 30 varying object-literal callers into 1 primary shape with commonKeys", async () => {
  const dir = makeTempDir("jeito-v97-shapes-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/audit.ts"),
      "export function recordAuditEvent(ctx: unknown, payload: Record<string, unknown>) { return { ctx, payload }; }\n",
      "utf8",
    );
    const callerLines = ['import { recordAuditEvent } from "./audit";'];
    for (let i = 0; i < 30; i++) {
      callerLines.push(
        `export function handler_${i}(ctx: any) { return recordAuditEvent(ctx, { action: "evt_${i}", actorId: "u_${i}", field_${i}: ${i} }); }`,
      );
    }
    callerLines.push("export function arrHandler(ctx: any) { return recordAuditEvent(ctx, [1, 2], () => true); }");
    const callersFile = join(dir, "src/routes.ts");
    writeFileSync(callersFile, `${callerLines.join("\n")}\n`, "utf8");

    const shapesRes = await astShapesWithPiNav({
      root: dir,
      symbol: "recordAuditEvent",
      files: [{ path: callersFile, display: "src/routes.ts" }],
    });
    assert.equal(shapesRes.ok, true);
    assert.equal(shapesRes.shapes.length, 2, `expected 2 primary shapes, got: ${JSON.stringify(shapesRes.shapes)}`);
    assert.equal(shapesRes.shapes[0].signature, "recordAuditEvent($0, {...})");
    assert.equal(shapesRes.shapes[0].count, 30);
    assert.deepEqual(shapesRes.shapes[0].commonKeys, ["action", "actorId"]);
    assert.equal(shapesRes.shapes[1].signature, "recordAuditEvent($0, [...], fn)");
    assert.equal(shapesRes.shapes[1].count, 1);

    // Also verify refs text output displays the normalized single shape + common keys
    const harness = createToolHarness();
    const refsRes = await harness.call("refs", { target: "src/audit.ts::recordAuditEvent" }, dir);
    const text = refsRes.content[0].text;
    assert.match(text, /Shape A \(30×\): recordAuditEvent\(\$0, \{\.\.\.\}\) \[common keys: action, actorId\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Rust impl Type::method_name exposes Connection::process_payload in grep/outline and resolves read('mod.rs::process_payload')", async () => {
  const dir = makeTempDir("jeito-v97-rust-impl-");
  try {
    mkdirSync(join(dir, "src/connection"), { recursive: true });
    const rsLines = [
      "use std::fmt;",
      "",
      "pub struct Connection<'a> {",
      "    pub name: &'a str,",
      "}",
      "",
      "impl<'a> Connection<'a> {",
      "    pub fn new(name: &'a str) -> Self {",
      "        Self { name }",
      "    }",
      "",
      "    pub fn process_payload(&mut self, bytes: &[u8]) -> usize {",
      "        let marker = \"PAYLOAD_NEEDLE\";",
      "        let _ = marker;",
      "        bytes.len()",
      "    }",
      "}",
      "",
      "impl<'a> fmt::Display for Connection<'a> {",
      "    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {",
      "        write!(f, \"{}\", self.name)",
      "    }",
      "}",
    ];
    const modRs = join(dir, "src/connection/mod.rs");
    writeFileSync(modRs, `${rsLines.join("\n")}\n`, "utf8");

    const harness = createToolHarness();

    // grep must expose `impl Connection` (never `impl <anonymous>`) and `Connection::process_payload`
    const grepRes = await harness.call("grep", { pattern: "PAYLOAD_NEEDLE", paths: [modRs] }, dir);
    const grepText = grepRes.content[0].text;
    assert.ok(!grepText.includes("impl <anonymous>"), `must not emit impl <anonymous>: ${grepText}`);
    assert.ok(
      grepText.includes("impl Connection") || grepText.includes("Connection::process_payload"),
      `expected Connection impl scope in grep output:\n${grepText}`,
    );

    // read("src/connection/mod.rs::process_payload") resolves bare method inside impl block
    const readBare = await harness.call("read", { path: "src/connection/mod.rs::process_payload" }, dir);
    assert.equal(readBare.isError, undefined, readBare.content[0].text);
    assert.match(readBare.content[0].text, /pub fn process_payload/);

    // read("src/connection/mod.rs::Connection::process_payload") also resolves qualified method
    const readQual = await harness.call("read", { path: "src/connection/mod.rs::Connection::process_payload" }, dir);
    assert.equal(readQual.isError, undefined, readQual.content[0].text);
    assert.match(readQual.content[0].text, /pub fn process_payload/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. read('file.jsonl::rows{message}:2..3') splits :: data selector before glob expansion (no brace-glob error)", async () => {
  const dir = makeTempDir("jeito-v97-jsonl-glob-");
  try {
    const rows = [
      { id: 1, status: "ok", message: "alpha-row" },
      { id: 2, status: "warn", message: "beta-row" },
      { id: 3, status: "err", message: "gamma-row" },
      { id: 4, status: "ok", message: "delta-row" },
    ];
    writeFileSync(join(dir, "events.jsonl"), `${rows.map(r => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const harness = createToolHarness();
    const res = await harness.call("read", { path: "events.jsonl::rows{id,message}:2..3" }, dir);
    const text = res.content[0].text;
    assert.equal(res.isError, undefined, `must not fail with glob error: ${text}`);
    assert.ok(!text.includes("no files matched glob pattern"), text);
    assert.match(text, /beta-row/);
    assert.match(text, /gamma-row/);
    assert.ok(!text.includes("alpha-row"), "row 1 should be excluded by :2..3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. read({ path, grep }) finds all matches on >4KB JSONL lines with ±240-char windows & read('file.jsonl:4..4') pages oversized single line via @chars=", async () => {
  const dir = makeTempDir("jeito-v97-megaline-");
  try {
    const lines = [];
    for (let i = 1; i <= 12; i++) {
      if (i === 4) {
        // ~95 KB realistic prose/tool-output single mega-line (spaces so it's NOT collapsed as base64)
        const proseA = Array.from({ length: 2400 }, (_, k) => `event_${k} status=ok payload=${k}`).join(" ");
        const proseB = Array.from({ length: 2400 }, (_, k) => `tail_${k} metric=${k * 2}`).join(" ");
        lines.push(JSON.stringify({ row: 4, startMark: "HEAD_MARK", text: proseA, midMark: "MID_MARK_END", tailText: proseB }));
      } else if (i === 6 || i === 9 || i === 11) {
        const before = Array.from({ length: 220 }, (_, k) => `ctx_before_${k}`).join(" ");
        const after = Array.from({ length: 220 }, (_, k) => `ctx_after_${k}`).join(" ");
        lines.push(JSON.stringify({ row: i, before, hit: `TARGET_EVENT_${i}`, after }));
      } else {
        lines.push(JSON.stringify({ row: i, filler: `normal record ${i} with text` }));
      }
    }
    writeFileSync(join(dir, "session.jsonl"), `${lines.join("\n")}\n`, "utf8");

    const harness = createToolHarness();

    // (a) read({ path, grep }) with (?i) flag over >4KB lines finds lines 6, 9, 11 with ±240-char windows
    const grepRes = await harness.call("read", { path: "session.jsonl", grep: "(?i)target_event_" }, dir);
    const grepText = grepRes.content[0].text;
    assert.equal(grepRes.isError, undefined, grepText);
    assert.match(grepText, /TARGET_EVENT_6/);
    assert.match(grepText, /TARGET_EVENT_9/);
    assert.match(grepText, /TARGET_EVENT_11/);
    assert.match(grepText, /@\[chars \d+\.\.\d+ of \d+\]:/);
    assert.ok(grepText.length < 8_000, `expected compact windowed grep output, got ${grepText.length} chars`);

    // (b) read("session.jsonl:4..4") returns bounded char window + @chars= continuation hint (never dead-end refusal!)
    const mega1 = await harness.call("read", { path: "session.jsonl:4..4" }, dir);
    const mega1Text = mega1.content[0].text;
    assert.equal(mega1.isError, undefined, `must not dead-end refuse oversized line 4: ${mega1Text}`);
    assert.ok(!mega1Text.startsWith("Read refused:"), mega1Text);
    assert.match(mega1Text, /HEAD_MARK/);
    const contMatch = /continue:\s*read\("([^"]+@chars=\d+\.\.\d+)"\)/.exec(mega1Text);
    assert.ok(contMatch, `expected explicit @chars= continuation hint in:\n${mega1Text.slice(-400)}`);

    // Follow continuation hint directly
    const mega2 = await harness.call("read", { path: contMatch[1] }, dir);
    assert.equal(mega2.isError, undefined, mega2.content[0].text);
    assert.match(mega2.content[0].text, /\[Oversized line 4: showing chars /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. Monolith >300L read({ path, grep }) prepends [Imports: L1..importEnd] and expands <=6 hits to enclosing AST blocks", async () => {
  const dir = makeTempDir("jeito-v97-monolith-");
  try {
    const srcLines = [
      'import React, { useState } from "react";',
      'import { formatPrice } from "./pricing";',
      'import { trackEvent } from "./telemetry";',
      "",
    ];
    for (let i = 0; i < 310; i++) {
      srcLines.push(`const filler_${i} = ${i};`);
    }
    srcLines.push(
      "export function renderProposalCard(priceCents: number) {",
      "  const formatted = formatPrice(priceCents);",
      '  const badge = "PROPOSAL_UNIQUE_BADGE";',
      "  trackEvent(badge, formatted);",
      "  return `${badge}:${formatted}`;",
      "}",
      "",
      "export const tailConst = 42;",
    );
    writeFileSync(join(dir, "ProposalsTab.tsx"), `${srcLines.join("\n")}\n`, "utf8");

    const harness = createToolHarness();
    const res = await harness.call("read", { path: "ProposalsTab.tsx", grep: "PROPOSAL_UNIQUE_BADGE" }, dir);
    const text = res.content[0].text;
    assert.equal(res.isError, undefined, text);
    assert.match(text, /\[Imports: L1\.\.3\]/, `expected [Imports: L1..3] header:\n${text}`);
    assert.match(text, /import \{ formatPrice \} from "\.\/pricing";/);
    // Full enclosing AST function expanded (signature + return line)
    assert.match(text, /export function renderProposalCard\(priceCents: number\)/);
    assert.match(text, /return `\$\{badge\}:\$\{formatted\}`;/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("7. Multi-word refs({ queries: ['hold adjustment', 'store credit'] }) resolves phrases cleanly instead of unresolved [DISJOINT]", async () => {
  const dir = makeTempDir("jeito-v97-multiword-refs-");
  try {
    mkdirSync(join(dir, "src/billing"), { recursive: true });
    writeFileSync(
      join(dir, "src/billing/storeCredit.ts"),
      "export function applyStoreCredit(accountId: string, cents: number) {\n  return { accountId, cents };\n}\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "src/billing/holdAdjustment.ts"),
      'import { applyStoreCredit } from "./storeCredit";\nexport function createHoldAdjustment(accountId: string, delta: number) {\n  return applyStoreCredit(accountId, delta);\n}\n',
      "utf8",
    );

    const harness = createToolHarness();
    const res = await harness.call("refs", { queries: ["hold adjustment", "store credit"] }, dir);
    const text = res.content[0].text;
    assert.equal(res.isError, undefined, text);
    assert.ok(!text.includes("unresolved"), `multi-word queries must resolve instead of unresolved:\n${text}`);
    assert.match(text, /holdAdjustment\.ts/);
    assert.match(text, /storeCredit\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8. diff({ view: 'seams' }) deterministically flags orphan newly added UPPER_SNAKE_CASE env/config keys", async () => {
  const dir = makeTempDir("jeito-v97-orphan-config-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/config.ts"),
      "export const apiTimeout = Number(process.env.ACTIVE_API_TIMEOUT ?? 5000);\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "docker-compose.yml"),
      "services:\n  api:\n    environment:\n      - NODE_ENV=production\n",
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    // Add both a wired key (ACTIVE_API_TIMEOUT) and a dead orphan key (QUOTA_ENFORCEMENT_MODE) + .env.example + config.toml
    writeFileSync(
      join(dir, "docker-compose.yml"),
      "services:\n  api:\n    environment:\n      - NODE_ENV=production\n      - ACTIVE_API_TIMEOUT=3000\n      - QUOTA_ENFORCEMENT_MODE=strict\n",
      "utf8",
    );
    writeFileSync(join(dir, ".env.example"), "ORPHAN_RETRY_POLICY=exponential\n", "utf8");
    writeFileSync(join(dir, "settings.toml"), "DEAD_CACHE_TTL_MS = 60000\n", "utf8");

    const digest = await computeSeamDigest({ root: dir, source: "uncommitted" });
    const orphanAlerts = digest.seams.alerts.filter(a => a.kind === "orphan-config-key");
    const msgAll = orphanAlerts.map(a => a.message).join("\n");
    assert.match(msgAll, /QUOTA_ENFORCEMENT_MODE/);
    assert.match(msgAll, /ORPHAN_RETRY_POLICY/);
    assert.match(msgAll, /DEAD_CACHE_TTL_MS/);
    assert.ok(!msgAll.includes("ACTIVE_API_TIMEOUT"), "wired key must not be flagged as orphan");
    assert.ok(!msgAll.includes("NODE_ENV"), "standard NODE_ENV must not be flagged as orphan");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
