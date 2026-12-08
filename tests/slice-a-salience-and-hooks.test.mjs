import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import guidepinExtension, {
  HOOK_ARBITER_SYMBOL,
  SMART_RECOMMENDER_ENTRY_TYPE,
} from "../extensions/guidepin/index.ts";
import { parsePromptSections } from "../extensions/guidepin/prompt-sections.ts";
import {
  SignalRingBuffer,
  extractUpperSnakeConfigKeys,
  hasMoneyScalingArithmetic,
  isConfigOrEnvFilePath,
} from "../extensions/guidepin/signal-bus.ts";
import { findOrphanConfigKeysInWorkspace } from "../extensions/guidepin/smart-recommenders.ts";
import {
  CARDS_TEXTBOOK,
  NON_JS_BROWSER_POINTER,
  buildCodemodeTextbook,
  detectWorkspaceStackSync,
  refreshCodemodeDescriptionForStack,
  setActiveWorkspaceStackContext,
} from "../extensions/shell/codemode-textbook.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function setupGuidepinRuntime(opts = {}) {
  delete globalThis[HOOK_ARBITER_SYMBOL];
  const handlers = new Map();
  const entries = [];
  const sessionId = opts.sessionId ?? `slice-a-${Math.random().toString(36).slice(2, 10)}`;

  const pi = {
    on(name, fn) {
      handlers.set(name, fn);
    },
    registerCommand() {},
    registerEntryRenderer() {},
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
  };

  guidepinExtension(pi);

  const ctx = {
    cwd: opts.cwd ?? REPO_ROOT,
    hasUI: true,
    getContextUsage: () => ({ tokens: 8_000, percent: 4 }),
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => entries,
    },
    ui: { notify() {} },
  };

  return {
    handlers,
    entries,
    ctx,
    sessionId,
    startUserTurn: (prompt) => handlers.get("before_agent_start")({ prompt }, ctx),
    toolResult: (ev) => handlers.get("tool_result")(ev, ctx),
    beforeSettle: (assistantText, extra = {}) =>
      handlers.get("agent_before_settle")(
        {
          outcome: "completed",
          messages: [{ role: "assistant", content: [{ type: "text", text: assistantText }] }],
          ...extra,
        },
        ctx,
      ),
  };
}

// ============================================================================
// 1. config/SYSTEM.md & config/APPEND_SYSTEM.md salience, polyglot laws & zero slogans
// ============================================================================
test("Slice A1: config/SYSTEM.md & config/APPEND_SYSTEM.md have valid jeito_rev, zero banned slogans, all 4 polyglot laws, clean STOP distinction, and zero leaks", () => {
  const systemMd = readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8");
  const appendMd = readFileSync(join(REPO_ROOT, "config", "APPEND_SYSTEM.md"), "utf8");

  // APPEND_SYSTEM.md frontmatter rev & 9 sections
  const parsed = parsePromptSections(appendMd);
  assert.equal(parsed.jeitoRev, parsed.bodyRev, "APPEND_SYSTEM.md jeito_rev must match computeBodyRev(body)");
  assert.deepEqual(
    parsed.sections.map((s) => s.id),
    ["role", "why-gate", "harness", "context-hygiene", "authority", "delegation", "verification", "craft", "handoff"],
  );

  // Zero banned slogans across both manuals
  const bannedSlogans = [
    "Operating Soul",
    "20× elevation",
    "20×",
    "Beyond-Orthodoxy Rival",
    "Oracle Compass",
    "100-Run",
    "Anomaly-First ShapeDigest v2",
    "Capability-monotonic plumbing compression",
    "Proven Done",
  ];
  for (const slogan of bannedSlogans) {
    assert.equal(systemMd.includes(slogan), false, `config/SYSTEM.md must not contain banned slogan: ${slogan}`);
    assert.equal(appendMd.includes(slogan), false, `config/APPEND_SYSTEM.md must not contain banned slogan: ${slogan}`);
  }

  // All 4 concrete polyglot engineering laws prominently at top of SYSTEM.md
  const topSection = systemMd.split("\n").slice(0, 35).join("\n");
  assert.match(topSection, /Architecture-Order Reading/i);
  assert.match(topSection, /Empirical Native-First v0/i);
  assert.match(topSection, /Sideways Completeness/i);
  assert.match(topSection, /Deep-Module Cohesion/i);
  assert.match(topSection, /shallow pass-through getters/i);
  assert.match(topSection, /encapsulates real domain state or duplicated logic/i);
  assert.match(topSection, /Open Doubts & Unverified Seams/);

  // Clean STOP rule distinction (fixes arazu §3.1 collision)
  assert.match(topSection, /STOP before editing ONLY on genuinely silent or contradictory/i);
  assert.match(topSection, /Never hesitate or waste turns debating STOP when an explicit complete specification/i);
  assert.match(appendMd, /Never hesitate or debate STOP when an explicit complete specification/i);

  // Polyglot tool examples (Go, Rust, Python, TypeScript) & 4 pull-on-demand playbooks intact
  assert.match(systemMd, /\*\*Go:\*\*/);
  assert.match(systemMd, /go test -race/);
  assert.match(systemMd, /\*\*Rust:\*\*/);
  assert.match(systemMd, /cargo test/);
  assert.match(systemMd, /\*\*Python:\*\*/);
  assert.match(systemMd, /interpreter: "python3"/);
  assert.match(systemMd, /\*\*TypeScript \/ React \/ Full-Stack:\*\*/);
  for (const uri of [
    'jeito:playbooks/code-and-debugging.md',
    'jeito:playbooks/browser-and-ui.md',
    'jeito:playbooks/research-and-vaults.md',
    'jeito:playbooks/shell-frames-and-teams.md',
  ]) {
    assert.ok(systemMd.includes(uri), `config/SYSTEM.md missing playbook link: ${uri}`);
  }

  // Zero host / username leaks
  const home = homedir();
  const user = userInfo().username;
  for (const doc of [systemMd, appendMd]) {
    assert.equal(doc.includes("/Users/"), false, "must not contain /Users/ path");
    assert.equal(doc.includes(home), false, "must not leak host homedir");
    if (user && !["root", "runner", "user", "node"].includes(user.toLowerCase())) {
      assert.equal(doc.includes(`/${user}/`), false, "must not leak OS username path");
    }
  }
});

// ============================================================================
// 2. Workspace-Matched Compiled Mastery (codemode-textbook.ts)
// ============================================================================
test("Slice A2: workspace-matched codemode-textbook delivers native Rust/Go/Python recipes with zero JS/Browser wallpaper and 0% nerf on JS/TS+ego", (t) => {
  const prevActive = setActiveWorkspaceStackContext(null);
  const root = mkdtempSync(join(tmpdir(), "jeito-slice-a-stack-"));
  t.after(() => {
    setActiveWorkspaceStackContext(prevActive);
    rmSync(root, { recursive: true, force: true });
  });

  // 2a. Pure Rust workspace (Cargo.toml only)
  const rustDir = join(root, "rust-cli");
  mkdirSync(join(rustDir, "src"), { recursive: true });
  writeFileSync(join(rustDir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
  writeFileSync(join(rustDir, "src", "main.rs"), "fn main() {}\n");

  const rustStack = detectWorkspaceStackSync(rustDir, { egoActive: true });
  assert.equal(rustStack.hasRust, true);
  assert.equal(rustStack.hasJsTs, false);
  assert.equal(rustStack.profile, "rust");

  const rustTb = buildCodemodeTextbook("cards", { cwd: rustDir, egoActive: true, deltaActive: false });
  assert.match(rustTb, /Rust Workspace/);
  assert.match(rustTb, /cargo build/);
  assert.match(rustTb, /cargo metadata --format-version 1/);
  assert.match(rustTb, /\.\/target\/debug\//);
  assert.ok(rustTb.includes(NON_JS_BROWSER_POINTER), "Rust workspace must include crisp 2-line browser playbook pointer");
  for (const wallpaper of [
    "ego.fillReact",
    "ws.gmail",
    "?rev=HEAD",
    "p.lsp()",
    "WorkspaceSettingsPanel.tsx",
    "vitest",
  ]) {
    assert.equal(rustTb.includes(wallpaper), false, `Rust textbook must omit JS/React/Browser wallpaper: ${wallpaper}`);
  }
  assert.ok(rustTb.includes('jeito:playbooks/browser-and-ui.md'));
  assert.ok(rustTb.includes(".sql("), "Universal SQL helper must stay available");
  assert.ok(rustTb.includes(".tables()"), "Universal HTML tables helper must stay available");

  // 2b. Pure Go workspace (go.mod only)
  const goDir = join(root, "go-svc");
  mkdirSync(join(goDir, "cmd"), { recursive: true });
  writeFileSync(join(goDir, "go.mod"), "module example.com/svc\n\ngo 1.22\n");
  const goStack = detectWorkspaceStackSync(goDir, { egoActive: true });
  assert.equal(goStack.hasGo, true);
  assert.equal(goStack.hasJsTs, false);
  assert.equal(goStack.profile, "go");
  const goTb = buildCodemodeTextbook("cards", { cwd: goDir, egoActive: true, deltaActive: false });
  assert.match(goTb, /Go Workspace/);
  assert.match(goTb, /go test -race/);
  assert.match(goTb, /go test -json/);
  assert.equal(goTb.includes("ego.fillReact"), false);
  assert.equal(goTb.includes("ws.gmail"), false);
  assert.equal(goTb.includes("?rev=HEAD"), false);

  // 2c. Pure Python workspace (pyproject.toml only)
  const pyDir = join(root, "py-tool");
  mkdirSync(join(pyDir, "app"), { recursive: true });
  writeFileSync(join(pyDir, "pyproject.toml"), '[project]\nname = "py-tool"\n');
  const pyStack = detectWorkspaceStackSync(pyDir, { egoActive: true });
  assert.equal(pyStack.hasPython, true);
  assert.equal(pyStack.hasJsTs, false);
  assert.equal(pyStack.profile, "python");
  const pyTb = buildCodemodeTextbook("cards", { cwd: pyDir, egoActive: true, deltaActive: false });
  assert.match(pyTb, /Python Workspace/);
  assert.match(pyTb, /interpreter: "python3"/);
  assert.match(pyTb, /urllib\.parse/);
  assert.match(pyTb, /tests\/test_app\.py/);
  assert.equal(pyTb.includes("ego.fillReact"), false);
  assert.equal(pyTb.includes("ws.gmail"), false);

  // 2d. JS/TS + ego workspace -> 100% byte-identical to CARDS_TEXTBOOK (0% nerf!)
  const jsDir = join(root, "js-app");
  mkdirSync(jsDir, { recursive: true });
  writeFileSync(join(jsDir, "package.json"), '{"name":"js-app"}\n');
  const jsTb = buildCodemodeTextbook("cards", { cwd: jsDir, egoActive: true, deltaActive: false });
  assert.equal(jsTb, CARDS_TEXTBOOK, "JS/TS + ego workspace must stay 100% byte-identical to CARDS_TEXTBOOK");

  // 2e. Empty folder + ego -> full JS/TS + ego mastery (0% nerf!)
  const emptyDir = join(root, "empty-sandbox");
  mkdirSync(emptyDir, { recursive: true });
  const emptyTb = buildCodemodeTextbook("cards", { cwd: emptyDir, egoActive: true, deltaActive: false });
  assert.equal(emptyTb, CARDS_TEXTBOOK, "empty workspace with ego must retain full mastery");

  // 2f. refreshCodemodeDescriptionForStack swaps textbook cleanly when session cwd switches to Rust
  const fakeDesc = `Header intro.\n\n${CARDS_TEXTBOOK}\n\nShell continuation: keep running.`;
  const refreshed = refreshCodemodeDescriptionForStack(fakeDesc, rustStack, { deltaActive: false });
  assert.ok(refreshed.startsWith("Header intro.\n\n## jeito Codemode Quick Reference (Rust Workspace)"));
  assert.ok(refreshed.endsWith("\n```\n\nShell continuation: keep running."));
  assert.equal(refreshed.includes("ego.fillReact"), false);
});

// ============================================================================
// 3. signal-bus.ts self-referential regex literal false-positive fix
// ============================================================================
test("Slice A3: signal-bus ignores regex literal definitions (/priceCents.../) while preserving real financial arithmetic detection", () => {
  const regexDefLines = [
    "const MONEY_WORD_RE = /\\b(?:priceCents|amountCents|discountRate|taxRate)\\b/i;",
    "const QUANT_RE = /priceCents.*100|billing\\w*/gi;",
    "if (/cents|invoice|subtotal/.test(line)) return true;",
    "  /(?:fee|tax|discount)_rate/i,",
  ];
  assert.equal(
    hasMoneyScalingArithmetic(regexDefLines),
    false,
    "regex literal definitions mentioning priceCents/discountRate must NEVER trigger money/scaling hook",
  );

  // End-to-end check through guidepin runtime: editing a regex file never triggers [smart:high-risk-tests]
  const rt = setupGuidepinRuntime();
  rt.startUserTurn("Update financial regex in extensions/guidepin/signal-bus.ts");
  rt.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[extensions/guidepin/signal-bus.ts#AAAA1111]",
        "REPLACE MATCH:",
        "-const MONEY_RE = /cents/i;",
        "+const MONEY_RE = /\\b(?:priceCents|amountCents|discountRate)\\w*/i;",
      ].join("\n"),
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rt.toolResult({
    toolName: "bash",
    input: { command: "node --test extensions/guidepin/piano-tune-guidepin.test.mjs" },
    content: [{ type: "text", text: "ℹ pass 4\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  const settle = rt.beforeSettle("Updated MONEY_RE regex in extensions/guidepin/signal-bus.ts; tests pass.");
  assert.equal(settle, undefined, "editing regex definition must NOT trigger [smart:high-risk-tests]");

  // Real division & scaling arithmetic MUST still return true!
  for (const realExpr of [
    "const rounded = Math.round(price * qty * 100) / 100;",
    "const half = priceCents / 100 / 2;",
    "const net = (amountCents * (10000 - bps)) / 10000;",
    "const line = unitPrice * qty;",
  ]) {
    assert.equal(
      hasMoneyScalingArithmetic([realExpr]),
      true,
      `real financial arithmetic must still classify true: ${realExpr}`,
    );
  }
});

// ============================================================================
// 4. Precision Dynamic Hooks: [coordinator-cohesion], [orphan-config-key], [tool-escape-redirect]
// ============================================================================
test("Slice A4a: [coordinator-cohesion] fires 1-shot on overgrown coordinator edits or [shape] duplicates, with 0 FP on small fixes/tests/docs", async () => {
  // Case A: >600L production file with >=2 edits adding >=25 net lines
  const rt = setupGuidepinRuntime();
  await rt.startUserTurn("Extend dispatch in app/cli.py");

  rt.toolResult({
    toolName: "read",
    input: { path: "app/cli.py" },
    content: [{ type: "text", text: "[app/cli.py#AAAA1111]\n640 lines. Structural source summary;" }],
    isError: false,
  });

  // Edit 1: adds 10 lines -> still <2 edits and <25 net lines -> silent
  const e1 = rt.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[app/cli.py#AAAA1111]",
        "REPLACE MATCH:",
        " def dispatch(cmd):",
        ...Array.from({ length: 10 }, (_, i) => `+    branch_${i} = handle_${i}(cmd)`),
      ].join("\n"),
    },
    content: [{ type: "text", text: "[app/cli.py#AAAA1111] -> [app/cli.py#BBBB2222]" }],
    isError: false,
  });
  assert.equal(e1, undefined, "1st edit adding 10L must stay silent");

  // Edit 2: adds 20 more net lines (30 total across 2 edits on >600L file) -> fires crisp 2-line redirect!
  const e2 = rt.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[app/cli.py#BBBB2222]",
        "REPLACE MATCH:",
        "     return True",
        ...Array.from({ length: 20 }, (_, i) => `+    extra_${i} = compute_${i}(cmd)`),
      ].join("\n"),
    },
    content: [{ type: "text", text: "[app/cli.py#BBBB2222] -> [app/cli.py#CCCC3333]" }],
    isError: false,
  });
  assert.ok(e2, "2nd edit pushing >600L coordinator by >=25 net lines must fire [coordinator-cohesion]");
  const cue = e2.content.at(-1).text;
  assert.match(cue, /\[coordinator-cohesion\]/);
  assert.match(cue, /Coordinator app\/cli\.py is now 670L/);
  assert.match(cue, /in-scope maintenance, not scope creep/);
  assert.ok(cue.trim().split("\n").length <= 2, `must stay <=2 lines, got:\n${cue}`);

  // 1-shot latch: Edit 3 on same file must NOT re-fire!
  const e3 = rt.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[app/cli.py#CCCC3333]",
        "REPLACE MATCH:",
        "     return True",
        ...Array.from({ length: 30 }, (_, i) => `+    more_${i} = step_${i}(cmd)`),
      ].join("\n"),
    },
    content: [{ type: "text", text: "[app/cli.py#CCCC3333] -> [app/cli.py#DDDD4444]" }],
    isError: false,
  });
  assert.equal(e3, undefined, "[coordinator-cohesion] must decay after firing once per file");

  // Case B: [shape] reports >=3 duplicated >=8L blocks on a >600L file
  const rtShape = setupGuidepinRuntime();
  await rtShape.startUserTurn("Add subcommand handler in src/main.rs");
  const shapeHit = rtShape.toolResult({
    toolName: "edit",
    input: {
      input: "[src/main.rs#11112222]\nREPLACE MATCH:\n-    old();\n+    new_call();",
    },
    content: [
      {
        type: "text",
        text: "[src/main.rs#11112222] -> [src/main.rs#33334444]\n[shape] src/main.rs (720L): 4 duplicated >=8L blocks (L110..122, L240..252, L380..392, L510..522)",
      },
    ],
    isError: false,
  });
  assert.ok(shapeHit, "[shape] >=3 duplicated >=8L blocks on >600L file must fire [coordinator-cohesion]");
  const shapeCue = shapeHit.content.at(-1).text;
  assert.match(shapeCue, /\[coordinator-cohesion\] Coordinator src\/main\.rs is now 720L \(with 4 duplicated >=8L blocks\)/);
  assert.match(shapeCue, /in-scope maintenance, not scope creep/);

  // Negative checks: tiny 2-line surgical edits on 700L file, test files, and docs stay 100% silent
  const rtNeg = setupGuidepinRuntime();
  await rtNeg.startUserTurn("Small fix in 700L file and big test file");
  rtNeg.toolResult({
    toolName: "read",
    input: { path: "src/engine.go" },
    content: [{ type: "text", text: "[src/engine.go#AAAA1111] (700L)" }],
    isError: false,
  });
  assert.equal(
    rtNeg.toolResult({
      toolName: "edit",
      input: { input: "[src/engine.go#AAAA1111]\nREPLACE MATCH:\n-a()\n+b()\n+c()" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    }),
    undefined,
  );
  assert.equal(
    rtNeg.toolResult({
      toolName: "edit",
      input: { input: "[src/engine.go#BBBB2222]\nREPLACE MATCH:\n-d()\n+e()\n+f()" },
      content: [{ type: "text", text: "ok" }],
      isError: false,
    }),
    undefined,
    "small surgical edits (+2L total) on 700L file must stay silent",
  );
  assert.equal(
    rtNeg.toolResult({
      toolName: "edit",
      input: { input: "[tests/big.test.ts#11112222]\nREPLACE MATCH:\n-a\n+b" },
      content: [{ type: "text", text: "[shape] tests/big.test.ts (800L): 5 duplicated >=8L blocks (L1..9)" }],
      isError: false,
    }),
    undefined,
    "test files must never trigger [coordinator-cohesion]",
  );
});

test("Slice A4b: [orphan-config-key] catches unread UPPER_SNAKE_CASE config keys at settle and stays silent when wired, infra-standard, or edited in place", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "jeito-slice-a-orphan-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "server.ts"), 'export const port = process.env.API_PORT ?? "3000";\n');
  writeFileSync(join(repo, "docker-compose.yml"), "services:\n  api:\n    environment:\n      - API_PORT=3000\n");

  assert.equal(isConfigOrEnvFilePath("docker-compose.yml"), true);
  assert.equal(isConfigOrEnvFilePath(".env.example"), true);
  assert.equal(isConfigOrEnvFilePath("config.yaml"), true);
  assert.equal(isConfigOrEnvFilePath("config/SYSTEM.md"), false);
  assert.deepEqual([...extractUpperSnakeConfigKeys(["QUOTA_ENFORCEMENT_MODE=strict", "NODE_ENV=prod", "TEST_MODE_FLAG=1"])], [
    "QUOTA_ENFORCEMENT_MODE",
  ]);

  // Case A: Adding unread QUOTA_ENFORCEMENT_MODE fires crisp 2-line nudge before settle
  const rt = setupGuidepinRuntime({ cwd: repo });
  await rt.startUserTurn("Add quota enforcement config");
  rt.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[docker-compose.yml#11112222]",
        "REPLACE MATCH:",
        "       - API_PORT=3000",
        "+      - QUOTA_ENFORCEMENT_MODE=strict",
      ].join("\n"),
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rt.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/smoke.test.mjs" },
    content: [{ type: "text", text: "ℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });

  const settle = rt.beforeSettle("Added QUOTA_ENFORCEMENT_MODE to docker-compose.yml and verified tests pass.");
  assert.ok(settle, "unread UPPER_SNAKE_CASE key in docker-compose.yml must trigger [orphan-config-key]");
  assert.equal(settle.continue, true);
  const msg = settle.entries[0].content;
  assert.match(msg, /\[orphan-config-key\]/);
  assert.match(msg, /QUOTA_ENFORCEMENT_MODE/);
  assert.match(msg, /docker-compose\.yml/);
  assert.ok(msg.trim().split("\n").length <= 2, `must stay <=2 lines, got:\n${msg}`);

  // 1-shot latch per turn
  assert.equal(rt.beforeSettle("Done."), undefined);

  // Case B: Once production source reads QUOTA_ENFORCEMENT_MODE, findOrphanConfigKeysInWorkspace returns [] and settle stays silent!
  writeFileSync(
    join(repo, "src", "server.ts"),
    'export const port = process.env.API_PORT ?? "3000";\nexport const quotaMode = process.env.QUOTA_ENFORCEMENT_MODE ?? "off";\n',
  );
  assert.deepEqual(
    findOrphanConfigKeysInWorkspace([{ file: "docker-compose.yml", keys: ["QUOTA_ENFORCEMENT_MODE"] }], repo),
    [],
  );

  const rtWired = setupGuidepinRuntime({ cwd: repo });
  await rtWired.startUserTurn("Add quota enforcement config");
  rtWired.toolResult({
    toolName: "edit",
    input: {
      input: "[docker-compose.yml#11112222]\nREPLACE MATCH:\n       - API_PORT=3000\n+      - QUOTA_ENFORCEMENT_MODE=strict",
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rtWired.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/smoke.test.mjs" },
    content: [{ type: "text", text: "ℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  assert.equal(
    rtWired.beforeSettle("Added QUOTA_ENFORCEMENT_MODE and wired it in src/server.ts; tests pass."),
    undefined,
    "wired config key must stay 100% silent",
  );

  // Case C: Modifying value of an existing key (on both - and +) or adding NODE_ENV stays silent
  const rtEditExisting = setupGuidepinRuntime({ cwd: repo });
  await rtEditExisting.startUserTurn("Tune existing env values");
  rtEditExisting.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[.env.example#11112222]",
        "REPLACE MATCH:",
        "-UNREAD_LEGACY_FLAG=false",
        "+UNREAD_LEGACY_FLAG=true",
        "+NODE_ENV=production",
        "+TEST_ONLY_TOGGLE=1",
      ].join("\n"),
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rtEditExisting.toolResult({
    toolName: "bash",
    input: { command: "node --test" },
    content: [{ type: "text", text: "ℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  assert.equal(
    rtEditExisting.beforeSettle("Updated existing .env.example values; tests pass."),
    undefined,
    "updating existing key values and infra/test keys must stay silent",
  );
});

test("Slice A4c: [tool-escape-redirect] fires crisp 1-line hint once per session on >=3 consecutive bash git grep/rg calls, with 0 FP on test runners or interleaved tools", async () => {
  const rt = setupGuidepinRuntime();
  await rt.startUserTurn("Search for Engine callers");

  // 1st and 2nd bash git grep / rg calls -> silent
  assert.equal(
    rt.toolResult({
      toolName: "bash",
      input: { command: "git grep 'Engine' pkg/" },
      content: [{ type: "text", text: "pkg/core/engine.go:10:type Engine struct" }],
      details: { exitCode: 0 },
      isError: false,
    }),
    undefined,
  );
  assert.equal(
    rt.toolResult({
      toolName: "bash",
      input: { command: "rg 'Abort' pkg/" },
      content: [{ type: "text", text: "pkg/execution/abort.go:5:func Abort()" }],
      details: { exitCode: 0 },
      isError: false,
    }),
    undefined,
  );

  // 3rd consecutive bash search escape -> fires crisp 1-line non-blocking hint!
  const hit = rt.toolResult({
    toolName: "bash",
    input: { command: "git grep 'Ingester' pkg/" },
    content: [{ type: "text", text: "pkg/metrics/ingester.go:12:type Ingester struct" }],
    details: { exitCode: 0 },
    isError: false,
  });
  assert.ok(hit, "3rd consecutive bash git grep/rg call must fire [tool-escape-redirect]");
  const cue = hit.content.at(-1).text.trim();
  assert.match(cue, /^\[tool-escape-redirect\]/);
  assert.match(cue, /grep\(\{ patterns, expandTests: true \}\)/);
  assert.match(cue, /refs\(/);
  assert.equal(cue.split("\n").length, 1, "tool-escape-redirect must be strictly 1 line");

  // 4th call (and later streak in same session) -> stays silent (once per session!)
  assert.equal(
    rt.toolResult({
      toolName: "bash",
      input: { command: "rg 'Shutdown' pkg/" },
      content: [{ type: "text", text: "pkg/core/engine.go:99:func Shutdown()" }],
      details: { exitCode: 0 },
      isError: false,
    }),
    undefined,
    "tool-escape-redirect must fire at most once per session",
  );

  // Negative check: interleaved grep/read or test runner commands reset streak -> 0 fires!
  const rtNeg = setupGuidepinRuntime();
  await rtNeg.startUserTurn("Run tests and occasional rg");
  for (const ev of [
    { toolName: "bash", input: { command: "rg 'Engine' pkg/" } },
    { toolName: "bash", input: { command: "git grep 'Abort' pkg/" } },
    { toolName: "read", input: { path: "pkg/core/engine.go" } },
    { toolName: "bash", input: { command: "rg 'Shutdown' pkg/" } },
    { toolName: "bash", input: { command: "go test ./..." } },
    { toolName: "bash", input: { command: "git grep 'Run' cmd/" } },
  ]) {
    const res = rtNeg.toolResult({
      ...ev,
      content: [{ type: "text", text: "ok" }],
      details: { exitCode: 0 },
      isError: false,
    });
    assert.equal(res, undefined, `interleaved or test-runner command must not fire [tool-escape-redirect]: ${JSON.stringify(ev.input)}`);
  }
  assert.equal(
    rtNeg.entries.filter((e) => e.customType === SMART_RECOMMENDER_ENTRY_TYPE).length,
    0,
  );
});
