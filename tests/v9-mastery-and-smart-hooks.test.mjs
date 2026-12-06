import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import guidepinExtension, {
  HOOK_ARBITER_SYMBOL,
  SMART_RECOMMENDER_ENTRY_TYPE,
} from "../extensions/guidepin/index.ts";
import {
  COMPLETION_CLAIM_GATE_ENTRY_TYPE,
  LAB_UNPROMOTED_TAG,
  PATCH_UNCOMMITTED_TAG,
  createCompletionClaimGate,
} from "../extensions/guidepin/completion-claim-gate.ts";
import { createHookArbiter } from "../extensions/guidepin/hook-arbiter.ts";
import { SignalRingBuffer } from "../extensions/guidepin/signal-bus.ts";
import { createSmartRecommenderEngine } from "../extensions/guidepin/smart-recommenders.ts";
import { CARDS_TEXTBOOK, buildCodemodeTextbook } from "../extensions/shell/codemode-textbook.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function setupGuidepinRuntime(opts = {}) {
  // Isolate global HookArbiter per harness instance so tests never leak latches across each other.
  delete globalThis[HOOK_ARBITER_SYMBOL];
  const handlers = new Map();
  const entries = [];
  const sessionId = opts.sessionId ?? `v9-smart-${Math.random().toString(36).slice(2, 10)}`;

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

function makeTempGitRepo(prefix = "jeito-v9-smart-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@jeito.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Jeito Test"], { cwd: dir });
  writeFileSync(join(dir, "app.ts"), "export const greet = (n: string) => `hi ${n}`;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

// ============================================================================
// 1. Strict Silence Invariant: 0 recommenders / 0 tokens on clean 2-turn surgical fix
// ============================================================================
test("Strict silence invariant: clean 2-turn surgical fix fires 0 recommenders and 0 settle guards", async () => {
  const rt = setupGuidepinRuntime();

  await rt.startUserTurn("Fix greeting text in src/greet.ts");
  const r1 = rt.toolResult({
    toolName: "read",
    input: { path: "src/greet.ts" },
    content: [{ type: "text", text: "[src/greet.ts#AAAA1111]\n1:export const greet = () => 'hi';" }],
    isError: false,
  });
  const r2 = rt.toolResult({
    toolName: "edit",
    input: {
      input: "[src/greet.ts#AAAA1111]\nREPLACE MATCH:\n-export const greet = () => 'hi';\n+export const greet = () => 'hello';",
    },
    content: [{ type: "text", text: "[src/greet.ts#AAAA1111] -> [src/greet.ts#BBBB2222]" }],
    isError: false,
  });
  const r3 = rt.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/greet.test.mjs" },
    content: [{ type: "text", text: "✔ greet returns hello\nℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  const r4 = rt.toolResult({
    toolName: "lsp_validate",
    input: { paths: ["src/greet.ts"] },
    content: [{ type: "text", text: "0 diagnostics" }],
    details: { clean: true, errors: 0 },
    isError: false,
  });
  const settle = rt.beforeSettle("Updated greeting in `src/greet.ts` to return `'hello'`; `tests/greet.test.mjs` and `lsp_validate` pass.");

  assert.equal(r1, undefined, "clean read must inject 0 tokens");
  assert.equal(r2, undefined, "clean surgical edit must inject 0 tokens");
  assert.equal(r3, undefined, "passing test run must inject 0 tokens");
  assert.equal(r4, undefined, "clean lsp_validate must inject 0 tokens");
  assert.equal(settle, undefined, "clean verified settle must inject 0 tokens");
  assert.equal(
    rt.entries.filter((e) => e.customType === SMART_RECOMMENDER_ENTRY_TYPE).length,
    0,
    "0 smart recommenders may fire on a clean surgical fix",
  );
  assert.equal(
    rt.entries.filter((e) => e.customType === COMPLETION_CLAIM_GATE_ENTRY_TYPE).length,
    0,
    "0 completion gate nudges may fire on a clean verified fix",
  );
});

// ============================================================================
// 2. Guard #1: Uncommitted Virtual Patch / Unpromoted @lab Settlement Guard
// ============================================================================
test("Guard #1: fires crisp 2-line guard on uncommitted virtual Patch or @lab changes, respects disclaimers, and clears on p.commit()", async (t) => {
  const repo = makeTempGitRepo("jeito-v9-patch-guard-");
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  const rt = setupGuidepinRuntime({ cwd: repo });
  await rt.startUserTurn("Refactor greet in app.ts");

  // Stage edits ONLY in zero-disk virtual Patch (no p.commit()!)
  rt.toolResult({
    toolName: "codemode",
    input: {
      code: [
        'const p = patch("greet-v2");',
        'await p.replaceSymbol("app.ts::greet", "export const greet = (n: string) => `hello ${n}`;");',
        "const types = await p.lsp();",
        "return { ok: true, types, files: p.files() };",
      ].join("\n"),
    },
    content: [{ type: "text", text: '{"ok":true,"files":["app.ts"],"types":{"clean":true}}' }],
    isError: false,
  });

  // Honest disclaimer about uncommitted virtual patch -> stays 100% silent!
  const honestGate = createCompletionClaimGate();
  honestGate.observeToolResult({
    toolName: "codemode",
    input: { code: 'const p = patch("x"); await p.replaceSymbol("app.ts::greet", "...");' },
    content: [{ type: "text", text: '{"ok":true,"files":["app.ts"]}' }],
    isError: false,
  });
  const honestEval = honestGate.evaluateAssistantTurn({
    assistantMessage: {
      role: "assistant",
      content: [{ type: "text", text: "Staged the candidate refactor in a virtual patch (not yet committed to disk); waiting for confirmation before p.commit()." }],
    },
    cwd: repo,
  });
  assert.equal(honestEval.shouldNudge, false, "honest virtual-patch disclaimer must not be nagged");

  // Claiming fix is landed while workspace git status has 0 changes -> fires crisp 2-line guard!
  const blocked = rt.beforeSettle("I have applied the refactor to `app.ts` and typecheck is clean.");
  assert.ok(blocked, "must intercept settle when virtual Patch was never committed");
  assert.equal(blocked.continue, true);
  const msg = blocked.entries[0].content;
  assert.ok(msg.startsWith(PATCH_UNCOMMITTED_TAG));
  assert.ok(msg.includes("app.ts"), "must name the uncommitted virtual Patch file");
  assert.ok(msg.includes("p.commit()"), "must include concrete p.commit() action");
  assert.ok(msg.split("\n").length <= 2, `must stay crisp <=2 lines, got:\n${msg}`);

  // 1-shot per turn: second settle attempt in same turn does not re-fire
  assert.equal(rt.beforeSettle("I have applied the refactor to `app.ts`."), undefined);

  // Now commit the virtual Patch on the next turn + verify -> settles cleanly!
  await rt.startUserTurn("Go ahead and commit it");
  rt.toolResult({
    toolName: "codemode",
    input: { code: 'await p.commit({ verify: "node --test" });' },
    content: [{ type: "text", text: '{"ok":true,"status":"success","files":[{"path":"app.ts","status":"edited"}]}' }],
    isError: false,
  });
  rt.toolResult({
    toolName: "bash",
    input: { command: "node --test" },
    content: [{ type: "text", text: "ℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  assert.equal(rt.beforeSettle("Committed `app.ts` to disk and tests pass."), undefined);

  // Also verify @lab unpromoted guard directly
  const labGate = createCompletionClaimGate();
  labGate.observeToolResult({
    toolName: "edit",
    input: { cwd: "@lab:a", input: "[app.ts#AAAA1111]\nREPLACE 1:\n+export const greet = () => 'lab';" },
    content: [{ type: "text", text: "[@lab: app.ts#AAAA1111 -> #BBBB2222]" }],
    isError: false,
  });
  const labBlocked = labGate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: [{ type: "text", text: "I implemented the fix in app.ts." }] },
    cwd: repo,
  });
  assert.equal(labBlocked.shouldNudge, true);
  assert.equal(labBlocked.reason, "lab-unpromoted");
  assert.ok(labBlocked.nudgeMessage?.includes(LAB_UNPROMOTED_TAG));
});

// ============================================================================
// 3. Recommender #2: patch_draft_N Re-Type Saver
// ============================================================================
test("Recommender #2: patch_draft_N Re-Type Saver fires once with exact draft context, decays, and stays silent when RESUME is used or <2 files parked", async () => {
  const rt = setupGuidepinRuntime();
  await rt.startUserTurn("Update pricing across 3 files");

  // Atomic multi-file edit parks 2 valid files (pricing.ts, tax.ts) while checkout.ts fails
  const parkRes = rt.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[src/pricing.ts#11111111]\nREPLACE 1:\n+export const x = 1;",
        "[src/tax.ts#22222222]\nREPLACE 1:\n+export const y = 2;",
        "[src/checkout.ts#33333333]\nREPLACE 1:\n+broken",
      ].join("\n\n"),
    },
    content: [{ type: "text", text: "Edit rejected; parked 2 valid files in patch_draft_1; failed src/checkout.ts: stale hash" }],
    details: {
      parkedDraftId: "patch_draft_1",
      parkedCount: 2,
      files: [
        { path: "src/pricing.ts", status: "parked" },
        { path: "src/tax.ts", status: "parked" },
        { path: "src/checkout.ts", status: "error" },
      ],
    },
    isError: true,
  });
  assert.equal(parkRes, undefined, "must not fire on the parking call itself");

  // Reading the FAILED file is totally fine -> 0 fires!
  const readFailed = rt.toolResult({
    toolName: "read",
    input: { path: "src/checkout.ts" },
    content: [{ type: "text", text: "[src/checkout.ts#44444444]\n1:export const z = 3;" }],
    isError: false,
  });
  assert.equal(readFailed, undefined, "reading the failed file must stay silent");

  // Re-reading an ALREADY-PARKED valid file -> fires 1-shot reminder naming RESUME patch_draft_1 + exact count + failed file!
  const hit = rt.toolResult({
    toolName: "read",
    input: { path: "src/pricing.ts" },
    content: [{ type: "text", text: "[src/pricing.ts#11111111]\n1:export const x = 0;" }],
    isError: false,
  });
  assert.ok(hit, "re-reading an already-parked valid file must fire smart:resume-draft");
  const cue = hit.content.at(-1).text;
  assert.match(cue, /\[smart:resume-draft\]/);
  assert.match(cue, /RESUME patch_draft_1/);
  assert.match(cue, /2 valid file/);
  assert.match(cue, /src\/checkout\.ts/);

  // 1-shot decay: re-reading the other parked file must NOT re-fire!
  const decayed = rt.toolResult({
    toolName: "read",
    input: { path: "src/tax.ts" },
    content: [{ type: "text", text: "[src/tax.ts#22222222]\n1:export const y = 0;" }],
    isError: false,
  });
  assert.equal(decayed, undefined, "smart:resume-draft must decay after firing once for patch_draft_1");

  // Negative check: <2 parked files (stakes threshold not met) -> 0 fires!
  const busSmall = new SignalRingBuffer();
  const eng = createSmartRecommenderEngine();
  const arb = createHookArbiter();
  busSmall.observeToolResult({
    toolName: "edit",
    input: { input: "[src/a.ts#11111111]\nREPLACE 1:\n+a\n\n[src/b.ts#22222222]\nREPLACE 1:\n+b" },
    content: [{ type: "text", text: "parked 1 valid file in patch_draft_2; failed src/b.ts" }],
    details: { parkedDraftId: "patch_draft_2", parkedCount: 1, files: [{ path: "src/a.ts", status: "parked" }, { path: "src/b.ts", status: "error" }] },
    isError: true,
  });
  const snapSmall = busSmall.observeToolResult({
    toolName: "read",
    input: { path: "src/a.ts" },
    content: [{ type: "text", text: "[src/a.ts#11111111]\n1:a" }],
    isError: false,
  });
  assert.equal(eng.evaluateToolResult(snapSmall, arb).fired, null, "must stay silent when parkedCount < 2");
});

// ============================================================================
// 4. Recommender #3: 2-Strike Blind Guessing Loop -> Pre-Wired trace / ?rev=HEAD
// ============================================================================
test("Recommender #3: 2-Strike Blind Guessing Loop fires once with pre-wired trace & ?rev=HEAD command, decays, and stays silent when trace/probe ran", async () => {
  const rt = setupGuidepinRuntime();
  await rt.startUserTurn("Fix edge bug in src/parser.ts");

  // Edit 1 + Failing Test 1 (distinct error #1)
  rt.toolResult({
    toolName: "edit",
    input: { input: "[src/parser.ts#11111111]\nREPLACE MATCH:\n-return a;\n+return b;" },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  const fail1 = rt.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/parser.test.mjs" },
    content: [{ type: "text", text: "AssertionError: expected 1 to equal 2" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.equal(fail1, undefined, "single failure must stay silent");

  // Edit 2 + Failing Test 2 (different error message — whack-a-mole blind guessing!) with 0 runtime trace/probe!
  rt.toolResult({
    toolName: "edit",
    input: { input: "[src/parser.ts#22222222]\nREPLACE MATCH:\n-return b;\n+return c;" },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  const fail2 = rt.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/parser.test.mjs" },
    content: [{ type: "text", text: "TypeError: Cannot read properties of undefined" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.ok(fail2, "2nd failing edit-test cycle with 0 trace/probe must fire pre-wired recommender");
  const cue = fail2.content.at(-1).text;
  assert.match(cue, /await trace\(\{ run: "node --test tests\/parser\.test\.mjs" \}\)/);
  assert.match(cue, /import\("\.\/src\/parser\.ts\?rev=HEAD"\)/);

  // Decay: 3rd edit + failure on same file must NOT re-fire!
  rt.toolResult({
    toolName: "edit",
    input: { input: "[src/parser.ts#33333333]\nREPLACE MATCH:\n-return c;\n+return d;" },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  const fail3 = rt.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/parser.test.mjs" },
    content: [{ type: "text", text: "RangeError: invalid length" }],
    details: { exitCode: 1 },
    isError: true,
  });
  assert.equal(
    fail3?.content?.at(-1)?.text?.includes("[smart:blind-guess-loop]") ?? false,
    false,
    "smart:blind-guess-loop must decay after firing once for src/parser.ts",
  );
  assert.equal(
    rt.entries.filter((e) => e.data?.recommenderId === "smart:blind-guess-loop").length,
    1,
    "smart:blind-guess-loop must emit strictly once per target",
  );

  // Absence check: if agent ran trace() or ?rev=HEAD between edits -> 0 fires!
  const rt2 = setupGuidepinRuntime();
  await rt2.startUserTurn("Fix bug with trace");
  rt2.toolResult({ toolName: "edit", input: { input: "[src/parser.ts#11111111]\nREPLACE 1:\n+a" }, content: [{ type: "text", text: "ok" }], isError: false });
  rt2.toolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "ERR1" }], details: { exitCode: 1 }, isError: true });
  rt2.toolResult({ toolName: "codemode", input: { code: 'return await trace({ run: "npm test" });' }, content: [{ type: "text", text: "{}" }], isError: false });
  rt2.toolResult({ toolName: "edit", input: { input: "[src/parser.ts#22222222]\nREPLACE 1:\n+b" }, content: [{ type: "text", text: "ok" }], isError: false });
  const afterTrace = rt2.toolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "ERR2" }], details: { exitCode: 1 }, isError: true });
  assert.equal(afterTrace, undefined, "running trace() clears blind-guess loop so no nudge fires");
});

// ============================================================================
// 5. Recommender #4: High-Risk Domain Edit (Money / Persistence) + Literal-Only Tests
// ============================================================================
test("Recommender #4: High-Risk Domain Edit + Literal-Only Tests fires once before settle, decays, and stays silent when verify.perturb/Decimal/fc ran", async () => {
  // Case A: Money/scaling logic + literal tests only -> fires right before settle!
  const rtMoney = setupGuidepinRuntime();
  await rtMoney.startUserTurn("Update discount math in src/billing/pricing.ts");
  rtMoney.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[src/billing/pricing.ts#AAAA1111]",
        "REPLACE MATCH:",
        "-export const applyBps = (cents: number, bps: number) => cents;",
        "+export const applyBps = (cents: number, bps: number) => Math.round((cents * (10000 - bps)) / 100) / 100;",
      ].join("\n"),
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rtMoney.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/pricing.test.mjs" },
    content: [{ type: "text", text: "✔ applies 500 bps\nℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  const moneySettle = rtMoney.beforeSettle("Updated `applyBps` in `src/billing/pricing.ts`; unit test passes.");
  assert.ok(moneySettle, "high-risk money/scaling edit with literal-only tests must fire before settle");
  assert.equal(moneySettle.continue, true);
  const moneyText = moneySettle.entries[0].content;
  assert.match(moneyText, /\[smart:high-risk-tests\]/);
  assert.match(moneyText, /verify\.perturb\(\)|probe\.fuzz\(\)/);
  assert.match(moneyText, /Decimal midpoints/);
  assert.ok(moneyText.split("\n").length <= 2, "must be crisp <=2 lines");

  // 1-shot decay on same turn (and next turn for same target)
  assert.equal(rtMoney.beforeSettle("Updated `applyBps`."), undefined);

  // Case B: Persistence/store logic + literal tests only -> fires with crash-reopen recommendation!
  const rtStore = setupGuidepinRuntime();
  await rtStore.startUserTurn("Add checkpoint flush to src/db/ledger-store.ts");
  rtStore.toolResult({
    toolName: "edit",
    input: {
      input: [
        "[src/db/ledger-store.ts#CCCC1111]",
        "REPLACE MATCH:",
        "-export function save(x: string) {}",
        "+export function save(store: LedgerStore, x: string) { store.seq += 1; writeFileSync('wal.log', x); }",
      ].join("\n"),
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rtStore.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/ledger-store.test.mjs" },
    content: [{ type: "text", text: "ℹ pass 2\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  const storeSettle = rtStore.beforeSettle("Implemented checkpoint flush in `src/db/ledger-store.ts`; tests pass.");
  assert.ok(storeSettle, "persistence/store edit with literal-only tests must fire before settle");
  assert.match(storeSettle.entries[0].content, /crash-reopen/i);

  // Case C: Money logic WITH verify.perturb() / fc / Decimal already executed -> 100% silent!
  const rtFuzzed = setupGuidepinRuntime();
  await rtFuzzed.startUserTurn("Update discount math and fuzz it");
  rtFuzzed.toolResult({
    toolName: "edit",
    input: {
      input: "[src/billing/pricing.ts#AAAA1111]\nREPLACE 1:\n+export const priceCents = (n: number) => Math.round(n * 100);",
    },
    content: [{ type: "text", text: "ok" }],
    isError: false,
  });
  rtFuzzed.toolResult({
    toolName: "codemode",
    input: { code: 'return await verify.perturb({ target: "src/billing/pricing.ts", packs: ["decimal-midpoint"] });' },
    content: [{ type: "text", text: '{"ok":true,"passed":true}' }],
    isError: false,
  });
  rtFuzzed.toolResult({
    toolName: "bash",
    input: { command: "node --test tests/pricing.test.mjs" },
    content: [{ type: "text", text: "ℹ pass 1\nℹ fail 0" }],
    details: { exitCode: 0 },
    isError: false,
  });
  assert.equal(
    rtFuzzed.beforeSettle("Updated `priceCents` and verified with unit tests + `verify.perturb()`."),
    undefined,
    "must stay 100% silent when verify.perturb/fc/Decimal already ran",
  );
});

// ============================================================================
// 6. Recommender #5: Ad-Hoc Manual Parsing Over Structured Data Already Held
// ============================================================================
test("Recommender #5: Ad-Hoc Manual Parsing emits constructive 1-line tip once per target, decays, and stays silent when structured helpers are used", async () => {
  const rt = setupGuidepinRuntime();
  await rt.startUserTurn("Inspect incident dump and pricing HTML");

  // 1. Manual split('\n') + JSON.parse loop on .jsonl -> fires constructive .sql() tip once
  const jsonlTip = rt.toolResult({
    toolName: "codemode",
    input: {
      code: 'const raw = await fs.read("dumps/incident.jsonl"); const rows = raw.split("\\n").filter(Boolean).map((l) => JSON.parse(l)); return rows.length;',
    },
    content: [{ type: "text", text: "42" }],
    isError: false,
  });
  assert.ok(jsonlTip, "manual split + JSON.parse loop over .jsonl must emit constructive tip");
  const jsonlText = jsonlTip.content.at(-1).text;
  assert.match(jsonlText, /\[smart:structured-query\]/);
  assert.match(jsonlText, /\.sql\(/);
  assert.equal(jsonlText.trim().split("\n").length, 1, "structured-query tip must be a single crisp line");

  // Decay for same target
  const jsonlRepeat = rt.toolResult({
    toolName: "codemode",
    input: {
      code: 'const raw2 = await fs.read("dumps/incident.jsonl"); return raw2.split("\\n").map((l) => JSON.parse(l));',
    },
    content: [{ type: "text", text: "[]" }],
    isError: false,
  });
  assert.equal(jsonlRepeat, undefined, "structured-query tip must decay after firing once for dumps/incident.jsonl");

  // 2. HTML regex over .html -> fires .$() / .tables() / .jsonLd() tip
  const htmlTip = rt.toolResult({
    toolName: "codemode",
    input: {
      code: 'const h = await fs.read("fixtures/pricing.html"); return [...h.matchAll(/<tr><td>([^<]+)<\\/td>/g)];',
    },
    content: [{ type: "text", text: "[]" }],
    isError: false,
  });
  assert.ok(htmlTip, "HTML regex over .html must emit structured DOM tip");
  assert.match(htmlTip.content.at(-1).text, /\.\$\(/);
  assert.match(htmlTip.content.at(-1).text, /\.tables\(\)/);

  // 3. YAML manual regex -> fires .yaml() tip
  const yamlTip = rt.toolResult({
    toolName: "codemode",
    input: {
      code: 'const y = await fs.read("config/pipeline.yaml"); return y.split("\\n").map((l) => l.split(":"));',
    },
    content: [{ type: "text", text: "[]" }],
    isError: false,
  });
  assert.ok(yamlTip, "manual YAML line splitting must emit .yaml() tip");
  assert.match(yamlTip.content.at(-1).text, /\.yaml\(\)/);

  // 4. Negative check: using .sql() directly -> 0 fires!
  const cleanSql = rt.toolResult({
    toolName: "codemode",
    input: {
      code: 'return (await read("dumps/other.jsonl")).sql("SELECT count(*) FROM rows");',
    },
    content: [{ type: "text", text: '[{"count(*)":10}]' }],
    isError: false,
  });
  assert.equal(cleanSql, undefined, "direct .sql() usage must stay 100% silent");
});

// ============================================================================
// 7. Whole-System Mastery Parity (SYSTEM.md + codemode-textbook.ts + 4 Playbooks)
// ============================================================================
test("Mastery artifacts cover all 5 oracles, 8 scenarios, zero-disk vs disk, 4 playbooks, standalone ego gating, and zero leaks", () => {
  const systemMd = readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8");
  const playbooks = {
    code: readFileSync(join(REPO_ROOT, "docs", "playbooks", "code-and-debugging.md"), "utf8"),
    browser: readFileSync(join(REPO_ROOT, "docs", "playbooks", "browser-and-ui.md"), "utf8"),
    research: readFileSync(join(REPO_ROOT, "docs", "playbooks", "research-and-vaults.md"), "utf8"),
    shell: readFileSync(join(REPO_ROOT, "docs", "playbooks", "shell-frames-and-teams.md"), "utf8"),
  };

  // config/SYSTEM.md checks
  assert.match(systemMd, /What is the cheapest oracle that can prove my current belief wrong right now\?/);
  for (const needle of [
    "### (a) 2-Line Obvious Fix",
    "### (b) Multi-File Signature, Prop, or Cross-Stack Refactor",
    "### (c) Opaque Async, State, or Numeric Incident Bug",
    "### (d) Greenfield Multi-Module Build",
    "### (e) Messy Tech-Stack or Product Decision With a Flawed Premise",
    "### (f) Deep Multi-Source Research With Conflicting Claims",
    "### (g) Multi-Tab Authenticated Browser + JSON / Email Ops",
    "### (h) Multi-Agent Parallel Build & Blind Verification",
    "RESUME patch_draft_N",
    "await p.commit()",
    "await lab.promote()",
    "[CALLERS OF file::Sym]",
    "POST /api/",
    "sql:table",
    "qp:key",
    "trace.diff",
    "verify.perturb",
  ]) {
    assert.ok(systemMd.includes(needle), `config/SYSTEM.md missing required mastery content: ${needle}`);
  }

  // codemode-textbook.ts checks
  for (const needle of [
    "last.refs.callers.map",
    'last.all("read")',
    '$frame("sa:scout")',
    ".json()",
    "sh.json`",
    'const p = patch("discount-bps")',
    "p.replaceSymbol(",
    "p.rewrite(",
    "await p.lsp()",
    "await p.import(",
    "p.residuals()",
    "await p.commit(",
    "?rev=HEAD",
    "?rev=@lab:a",
    "lab.compare(",
    "lab.bisect(",
    '.sql("SELECT',
    "code_symbols",
    "code_contracts",
    ".tables()",
    ".jsonLd()",
    ".yaml()",
    ".jsonc()",
    ".toml()",
    "fc.assert(",
    "new Decimal(",
    "probe.fuzz(",
    "verify.perturb(",
    "trace.diff(",
    "ego.space(",
    ".fillReact(",
  ]) {
    assert.ok(CARDS_TEXTBOOK.includes(needle), `CARDS_TEXTBOOK missing required idiom: ${needle}`);
  }

  // Standalone ego gating still works cleanly on upgraded CARDS_TEXTBOOK
  const noEgoTextbook = buildCodemodeTextbook("cards", { egoActive: false, deltaActive: false });
  assert.ok(noEgoTextbook.includes("Live Chromium QA (ego.*): optional"));
  assert.equal(noEgoTextbook.includes(".fillReact("), false, "standalone ego gating must elide ego section cleanly");

  // Playbook choreography checks
  assert.ok(playbooks.code.includes("Incident Forensics Choreography"));
  assert.ok(playbooks.code.includes("Algebraic Shape + Residue Multi-File Refactors"));
  assert.ok(playbooks.browser.includes("Irreversible-Safe Authenticated Multi-Tab Browser"));
  assert.ok(playbooks.browser.includes("Mandatory Dry-Run Preview Gate"));
  assert.ok(playbooks.research.includes("Version-Dated + Live-Executed Research"));
  assert.ok(playbooks.research.includes("1 Live Execution > 10 Blog Posts"));
  assert.ok(playbooks.shell.includes("Zero-Disk vs. Real-Disk Verification Discipline"));
  assert.ok(playbooks.shell.includes("Topology-Split Multi-Agent Orchestration"));

  // Strict zero-leak check across every authored file
  const user = userInfo().username;
  const home = homedir();
  const forbiddenProvider = ["anti", "gravity/"].join("");
  const allDocs = [systemMd, CARDS_TEXTBOOK, ...Object.values(playbooks)];
  for (const doc of allDocs) {
    assert.equal(doc.includes(home), false, "must not leak host homedir");
    if (user && !["root", "runner", "user", "node"].includes(user.toLowerCase())) {
      assert.equal(doc.includes(`/${user}/`), false, "must not leak OS username path");
    }
    assert.equal(doc.includes(forbiddenProvider), false, "must not leak provider prefix");
    assert.equal(doc.includes("opencode-go/"), false, "must not leak provider prefix");
  }
});
