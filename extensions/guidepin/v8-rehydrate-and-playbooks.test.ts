import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import promptRuntime, { POST_COMPRESS_RECALL_ENTRY_TYPE } from "./index.ts";
import { createCompletionClaimGate } from "./completion-claim-gate.ts";
import {
  PLAYBOOK_SURFACED_ENTRY_TYPE,
  SNAPSHOT_AUTHORITY_BRIDGE_KEY,
  STANDING_CAPSULE_MAX_BYTES,
  MAX_PLAYBOOK_CARD_TOKENS,
  USED_PING_OR_PIPE_SYMBOL,
  buildDomainPlaybookCard,
  buildInTurnPostCompressRehydration,
  createDomainPlaybookTracker,
} from "./rehydrate-and-playbooks.ts";
import { estimateStringTokens } from "./append-salience.ts";

function createFakePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const entries: Array<{ type: string; customType: string; data: any }> = [];
  const pi = {
    on(eventName: string, fn: (event: any, ctx: any) => any) {
      const list = handlers.get(eventName) ?? [];
      list.push(fn);
      handlers.set(eventName, list);
    },
    registerEntryRenderer() {},
    registerCommand() {},
    appendEntry(customType: string, data: any) {
      entries.push({ type: "custom", customType, data });
    },
    async emit(eventName: string, event: any, ctx: any) {
      let last: any;
      for (const fn of handlers.get(eventName) ?? []) {
        const res = await fn(event, ctx);
        if (res !== undefined) last = res;
      }
      return last;
    },
    entries,
  };
  return pi;
}

test("Pure-doc completion-gate fix: writing .md/.txt/.rst after code tests pass does NOT reset code verification or fire gate", () => {
  const gate = createCompletionClaimGate();

  // 1. Edit executable code
  gate.observeToolResult({
    toolName: "edit",
    input: { input: "[src/math.ts#AABBCCDD]\nREPLACE 1:\n+export const x = 1;" },
    content: [{ type: "text", text: "updated src/math.ts" }],
    isError: false,
  });
  // 2. Run passing test
  gate.observeToolResult({
    toolName: "bash",
    input: { command: "node --test src/math.test.ts" },
    content: [{ type: "text", text: "pass 2\nfail 0" }],
    isError: false,
  });
  // 3. Write pure markdown/text/rst docs outside runtime prompt/rule dirs
  for (const docPath of ["NOTES.md", "reports/summary.txt", "guides/setup.rst", "changelog.mdx"]) {
    gate.observeToolResult({
      toolName: "write",
      input: { path: docPath, content: "# Summary\nAll good." },
      content: [{ type: "text", text: `wrote ${docPath}` }],
      isError: false,
    });
  }

  const evalRes = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "All tests pass and docs are updated!" },
  });
  assert.equal(evalRes.shouldNudge, false, `expected pure-doc writes not to trigger gate, got: ${evalRes.nudgeMessage}`);

  // 4. Editing runtime config/SYSTEM.md MUST still require verification
  gate.observeToolResult({
    toolName: "edit",
    input: { input: "[config/SYSTEM.md#11223344]\nREPLACE 1:\n+# Updated" },
    content: [{ type: "text", text: "updated config/SYSTEM.md" }],
    isError: false,
  });
  const evalAfterConfig = gate.evaluateAssistantTurn({
    assistantMessage: { role: "assistant", content: "All tests pass!" },
  });
  assert.equal(evalAfterConfig.shouldNudge, true, "editing config/SYSTEM.md should require verification");
});

test("In-turn post-compress rehydration hydrates files via SnapshotStore hook, preserves user:model-routing & working set (<=4KB), blocks secrets, and deduplicates before_agent_start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-rehydrate-"));
  const stateHome = join(dir, ".nav-state");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  const prevBridge = (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY];
  process.env.JEITO_NAVIGATION_HOME = stateHome;

  const recordedSnapshots: Array<{ canonicalPath: string; tag: string; seenLines: number[] }> = [];
  (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY] = {
    recordSnapshotAuthority(canonicalPath: string, _text: string, seenLines?: Iterable<number>) {
      const tag = "CAFEBABE";
      recordedSnapshots.push({ canonicalPath, tag, seenLines: [...(seenLines ?? [])] });
      return { tag, digest: "CAFEBABE00000000" };
    },
  };

  try {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, ".pi", "APPEND_SYSTEM.md"),
      [
        "<!-- section: user:model-routing -->",
        "Default: antigravity/gemini-4-neon. Do NOT use gemini-4-argon or hungerg-free.",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "docs", "spec.md"),
      ["# Architecture", "Line 2", "## Decision", "Always preserve key isolation.", "Line 5", "## Next", "Other"].join("\n"),
      "utf8",
    );
    writeFileSync(join(dir, "src", "owner.ts"), "export const version = 8;\nexport function run() { return 8; }\n", "utf8");
    const fakeSecret = ["FAKE", "TOKEN", "0000000000000000"].join("_");
    writeFileSync(join(dir, ".env"), `DEMO_ENV_VAL=${fakeSecret}\n`, "utf8");

    // Seed frames.sqlite with a pin containing causal *because* (>120 chars to prove 320-char allowance!)
    const sessionId = "sess-rehydrate-01";
    const frameDir = join(stateHome, "frames", sessionId);
    mkdirSync(frameDir, { recursive: true });
    const db = new DatabaseSync(join(frameDir, "frames.sqlite"));
    db.exec(`
      CREATE TABLE pins (id INTEGER PRIMARY KEY, kind TEXT, frame_id TEXT, summary TEXT, created_at INTEGER);
      CREATE TABLE frames (canonical_id TEXT, tool TEXT, storage TEXT, body TEXT, blob_path TEXT, preview TEXT, created_ms INTEGER);
    `);
    const longPin = "Chose gateway routing for claude-^ because anthropic-messages.js laterTools invalidates the 200K+ system+messages KV cache on late declarations and costs 10x input tokens.";
    db.prepare("INSERT INTO pins (kind, frame_id, summary, created_at) VALUES (?, ?, ?, ?)").run("ruling", "tool:7", longPin, Date.now());
    db.close();

    const pi = createFakePi();
    promptRuntime(pi as any);

    const branch: any[] = [];
    const ctx = {
      cwd: dir,
      sessionManager: {
        getSessionId: () => sessionId,
        getBranch: () => branch,
      },
    };
    await pi.emit("session_start", {}, ctx);

    // Touch src/owner.ts so it enters Active Working Set
    await pi.emit(
      "tool_result",
      {
        toolName: "edit",
        input: { input: "[src/owner.ts#11111111]\nREPLACE 1:\n+export const version = 8;" },
        content: [{ type: "text", text: "edited" }],
        isError: false,
      },
      ctx,
    );

    // Fire compress tool_result with details.rehydrate including a valid selector, a secret file, and a path traversal!
    const compressEvent = {
      toolName: "compress",
      input: { content: "m00001-m00020 phase 1" },
      details: {
        blocksCreated: 1,
        rehydrate: ["docs/spec.md::architecture/decision#2", ".env", "../../../etc/passwd"],
      },
      content: [{ type: "text", text: "[Compressed 1 block]" }],
      isError: false,
    };
    const res = await pi.emit("tool_result", compressEvent, ctx);
    assert.ok(res?.content?.length >= 2, "expected rehydration capsule appended to compress tool_result");
    const appended = res.content[1].text;

    // Standing Policy preserved verbatim!
    assert.match(appended, /Do NOT use gemini-4-argon/);
    // Active working set with current disk #HASH!
    assert.match(appended, /\[src\/owner\.ts#[0-9A-F]{8}\]/);
    // Long causal pin preserved (>120 chars)!
    assert.match(appended, /invalidates the 200K\+ system\+messages KV cache/);
    // Explicit rehydrate section delivered + registered in SnapshotStore!
    assert.match(appended, /Always preserve key isolation\./);
    assert.ok(recordedSnapshots.some((r) => r.canonicalPath.endsWith("docs/spec.md") && r.seenLines.includes(3)));
    // Secrets & traversal refused!
    assert.equal(appended.includes(fakeSecret), false);
    assert.match(appended, /Refused secret target: \.env/);
    assert.match(appended, /Refused out-of-workspace target/);

    // Verify capsule size bound directly via builder
    const direct = buildInTurnPostCompressRehydration({
      cwd: dir,
      sessionId,
      stateHome,
      activeAppendPath: join(dir, ".pi", "APPEND_SYSTEM.md"),
      rehydrateTargets: ["docs/spec.md:1..4"],
    });
    assert.ok(direct.capsuleBytes <= STANDING_CAPSULE_MAX_BYTES, `capsule exceeded 4KB: ${direct.capsuleBytes}`);

    // Deduplication: push the compress toolResult onto branch and invoke before_agent_start -> MUST NOT duplicate!
    branch.push({
      type: "message",
      message: { role: "toolResult", toolName: "compress", isError: false, content: res.content },
    });
    const nextStart = await pi.emit("before_agent_start", { prompt: "Continue phase 2" }, ctx);
    const nextText = nextStart?.message?.content ?? "";
    assert.equal(nextText.includes("Post-Compress"), false, `before_agent_start duplicated post-compress recall: ${nextText}`);

    // Also test tools({ request: "compress" }) gateway path
    const gatewayRes = await pi.emit(
      "tool_result",
      {
        toolName: "tools",
        input: { request: "compress", arguments: { rehydrate: ["src/owner.ts:1..2"] } },
        details: { executedTool: "compress", blocksCreated: 1, rehydrate: ["src/owner.ts:1..2"] },
        content: [{ type: "text", text: "[Compressed via gateway]" }],
        isError: false,
      },
      ctx,
    );
    assert.ok(gatewayRes?.content?.[1]?.text?.includes("export const version = 8;"));
    assert.ok(pi.entries.some((e) => e.customType === POST_COMPRESS_RECALL_ENTRY_TYPE && e.data?.inTurn === true));
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    if (prevBridge === undefined) delete (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY];
    else (globalThis as any)[SNAPSHOT_AUTHORITY_BRIDGE_KEY] = prevBridge;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Once-per-domain situational playbook auto-triggers fire ONLY on upstream discovery (ls/find/read) BEFORE target tools are used, suppress permanently once target tools run, and respect <=380 token cap + once-per-session dedupe", async () => {
  // 1. Verify every pre-compiled tactical card is <= 380 tokens and points to read("<playbooks-dir>/<file>.md")
  for (const domain of ["browser-and-ui", "research-and-vaults", "shell-frames-and-teams", "code-and-debugging"] as const) {
    const card = buildDomainPlaybookCard(domain);
    const tok = estimateStringTokens(card);
    assert.ok(tok <= MAX_PLAYBOOK_CARD_TOKENS, `${domain} card exceeded 380 tokens (${tok})`);
    assert.match(card, new RegExp(`read\\("jeito:playbooks/${domain}\\.md"\\)`));
    assert.equal(card.includes("?__jeito_probe="), false, "card must not advertise broken ?__jeito_probe= syntax");
  }

  // 2. Verify upstream-only discovery triggers + strictly once-per-session deduplication (never re-arm on compress)
  const tracker = createDomainPlaybookTracker({ isEgoInstalled: () => true });

  // browser-and-ui on upstream .tsx read (BEFORE ego.* is called)
  const b1 = tracker.observeToolResult({ toolName: "read", input: { path: "src/App.tsx" }, content: [] });
  assert.equal(b1.length, 1);
  assert.equal(b1[0]!.domain, "browser-and-ui");
  // 2nd .tsx edit does NOT re-trigger
  const b2 = tracker.observeToolResult({ toolName: "edit", input: { input: "[src/App.tsx#AABBCCDD]" }, content: [] });
  assert.equal(b2.length, 0);

  // research-and-vaults on >=30 .md files from find (BEFORE docs_search/web_search is called)
  const thirtyMd = Array.from({ length: 32 }, (_, i) => `docs/doc-${i}.md`).join("\n");
  const r1 = tracker.observeToolResult({ toolName: "find", content: [{ type: "text", text: thirtyMd }] });
  assert.equal(r1.length, 1);
  assert.equal(r1[0]!.domain, "research-and-vaults");
  assert.equal(tracker.observeToolResult({ toolName: "docs_search", content: [] }).length, 0);

  // shell-frames-and-teams MUST NOT fire on a 1-shot >=25-line codemode script or post-hoc on subagent;
  // it fires on upstream ls/find/read discovery of .pi/agents or >=4 workspace packages BEFORE delegation!
  const longCode = Array.from({ length: 26 }, (_, i) => `const x${i} = ${i};`).join("\n");
  assert.equal(tracker.observeToolResult({ toolName: "codemode", input: { code: longCode }, content: [] }).length, 0);
  const s1 = tracker.observeToolResult({ toolName: "read", input: { path: ".pi/agents/jeito-inventor.md" }, content: [] });
  assert.equal(s1.length, 1);
  assert.equal(s1[0]!.domain, "shell-frames-and-teams");
  assert.equal(tracker.observeToolResult({ toolName: "read", input: { path: ".pi/agents/jeito-builder.md" }, content: [] }).length, 0);

  // code-and-debugging fires on upstream test-file read/find BEFORE probe.test/verify.race is called
  const c1 = tracker.observeToolResult({ toolName: "read", input: { path: "src/math.test.ts" }, content: [] });
  assert.equal(c1.length, 1);
  assert.equal(c1[0]!.domain, "code-and-debugging");
  assert.equal(tracker.observeToolResult({ toolName: "read", input: { path: "src/other.test.ts" }, content: [] }).length, 0);

  // Strictly once per session: rearmAfterCompress MUST NOT re-fire surfaced domains!
  tracker.rearmAfterCompress();
  const afterCompress = tracker.observeToolResult({ toolName: "find", content: [{ type: "text", text: thirtyMd }] });
  assert.equal(afterCompress.length, 0);

  // 2b. Post-hoc suppression: calling target tools FIRST permanently suppresses their domain cards!
  const suppressedTracker = createDomainPlaybookTracker({ isEgoInstalled: () => true });
  assert.equal(suppressedTracker.observeToolResult({ toolName: "codemode", input: { code: 'await ego.run("return 1")' }, content: [] }).length, 0);
  assert.equal(suppressedTracker.observeToolResult({ toolName: "read", input: { path: "src/App.tsx" }, content: [] }).length, 0, "browser-and-ui must stay suppressed after ego.run");

  assert.equal(suppressedTracker.observeToolResult({ toolName: "docs_search", input: { query: "RFC" }, content: [] }).length, 0);
  assert.equal(suppressedTracker.observeToolResult({ toolName: "find", content: [{ type: "text", text: thirtyMd }] }).length, 0, "research-and-vaults must stay suppressed after docs_search");

  assert.equal(suppressedTracker.observeToolResult({ toolName: "subagent", input: { task: "audit" }, content: [] }).length, 0, "subagent must NEVER trigger shell-frames-and-teams post-hoc");
  assert.equal(suppressedTracker.observeToolResult({ toolName: "read", input: { path: ".pi/agents/jeito-inventor.md" }, content: [] }).length, 0, "shell-frames-and-teams must stay suppressed after subagent");

  assert.equal(suppressedTracker.observeToolResult({ toolName: "codemode", input: { code: 'await probe.test("...", { baseDiff: true })' }, content: [] }).length, 0, "probe.test must NEVER trigger code-and-debugging post-hoc");
  assert.equal(suppressedTracker.observeToolResult({ toolName: "read", input: { path: "src/cart.spec.tsx" }, content: [] }).length, 0, "code-and-debugging must stay suppressed after probe.test");

  // Non-discovery tools (edit/write/bash) must NEVER fire tactical cards
  const mutTracker = createDomainPlaybookTracker({ isEgoInstalled: () => true });
  assert.equal(mutTracker.observeToolResult({ toolName: "edit", input: { input: "[src/App.tsx#AABBCCDD]" }, content: [] }).length, 0);
  assert.equal(mutTracker.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "exit code 1" }], isError: true }).length, 0);
  assert.equal(mutTracker.observeToolResult({ toolName: "bash", input: { command: "npm test" }, content: [{ type: "text", text: "exit code 1" }], isError: true }).length, 0);

  // 3. End-to-end hook wiring via promptRuntime: strictly once per session, context-gated browser-and-ui, upstream discovery before target tools!
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-playbook-hook-"));
  const uiDir = mkdtempSync(join(tmpdir(), "jeito-v8-playbook-ui-"));
  const prevEgo = process.env.EGO_BROWSER_INSTALLED;
  process.env.EGO_BROWSER_INSTALLED = "1";
  try {
    // Headless repo (no frontend deps or dev/preview scripts) -> browser-and-ui MUST NOT fire on .tsx read!
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "headless-lib", scripts: { test: "node --test" } }), "utf8");
    writeFileSync(join(uiDir, "package.json"), JSON.stringify({ name: "web-app", dependencies: { react: "^19.0.0" } }), "utf8");

    const pi = createFakePi();
    promptRuntime(pi as any);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => "pb-sess", getBranch: () => [] } };
    await pi.emit("session_start", {}, ctx);

    const headlessTsx = await pi.emit("tool_result", { toolName: "read", input: { path: "src/Widget.tsx" }, content: [{ type: "text", text: "ok" }] }, ctx);
    assert.equal(headlessTsx, undefined, "browser-and-ui must be suppressed in headless repos without UI deps/dev script");

    const uiCtx = { cwd: uiDir, sessionManager: { getSessionId: () => "pb-sess", getBranch: () => [] } };
    const reactTsx = await pi.emit("tool_result", { toolName: "read", input: { path: "src/Widget.tsx" }, content: [{ type: "text", text: "ok" }] }, uiCtx);
    assert.match(reactTsx.content[1].text, /\[Domain Tactical Card · browser-and-ui\]/);

    // Upstream multi-workspace ls/find BEFORE subagent fires shell-frames-and-teams once
    const multiPkgListing = "extensions/shell\nextensions/guidepin\nextensions/codeweave-pi\nextensions/tooltap\n";
    const out1 = await pi.emit("tool_result", { toolName: "ls", input: { path: "extensions" }, content: [{ type: "text", text: multiPkgListing }] }, ctx);
    assert.match(out1.content[1].text, /\[Domain Tactical Card · shell-frames-and-teams\]/);
    assert.ok(pi.entries.some((e) => e.customType === PLAYBOOK_SURFACED_ENTRY_TYPE && e.data?.domain === "shell-frames-and-teams"));

    const out2 = await pi.emit("tool_result", { toolName: "read", input: { path: ".pi/agents/jeito-builder.md" }, content: [{ type: "text", text: "ok" }] }, ctx);
    assert.equal(out2, undefined, "same domain must not fire twice before compress");

    // Compress MUST NOT re-arm domain triggers!
    await pi.emit("tool_result", { toolName: "compress", details: { blocksCreated: 1 }, content: [{ type: "text", text: "ok" }], isError: false }, ctx);
    const out3 = await pi.emit("tool_result", { toolName: "ls", input: { path: "extensions" }, content: [{ type: "text", text: multiPkgListing }] }, ctx);
    assert.equal(out3, undefined, "domain tactical cards must remain strictly once per session across compress");

    // Verify USED_PING_OR_PIPE_SYMBOL on an earlier tool also suppresses shell-frames-and-teams in a fresh session
    const pi2 = createFakePi();
    promptRuntime(pi2 as any);
    await pi2.emit("session_start", {}, ctx);
    const strippedInput: Record<string, unknown> = { name: "worker-1", task: "Audit cleanly" };
    Object.defineProperty(strippedInput, USED_PING_OR_PIPE_SYMBOL, { value: true, enumerable: false, configurable: true, writable: true });
    assert.equal(await pi2.emit("tool_result", { toolName: "subagent", input: strippedInput, content: [{ type: "text", text: "Subagent launched." }] }, ctx), undefined);
    assert.equal(await pi2.emit("tool_result", { toolName: "ls", input: { path: "extensions" }, content: [{ type: "text", text: multiPkgListing }] }, ctx), undefined);
  } finally {
    if (prevEgo === undefined) delete process.env.EGO_BROWSER_INSTALLED;
    else process.env.EGO_BROWSER_INSTALLED = prevEgo;
    rmSync(dir, { recursive: true, force: true });
    rmSync(uiDir, { recursive: true, force: true });
  }
});

test("Post-compress in-turn rehydration strips stale read-immediately warning and auto-includes small (<=60L) active working-set .d.ts files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v8-dts-rehydrate-"));
  const stateHome = join(dir, ".nav-state");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "ambient.d.ts"), "declare module 'virtual:env' {\n  export const FLAG: boolean;\n}\n", "utf8");
    writeFileSync(join(dir, "src", "huge.d.ts"), Array.from({ length: 85 }, (_, i) => `declare const X_${i}: number;`).join("\n") + "\n", "utf8");

    const pi = createFakePi();
    promptRuntime(pi as any);
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => "dts-sess", getBranch: () => [] } };
    await pi.emit("session_start", {}, ctx);

    // Read both small and large .d.ts files so both enter active working set
    await pi.emit("tool_result", { toolName: "read", input: { path: "src/ambient.d.ts" }, content: [{ type: "text", text: "ok" }], isError: false }, ctx);
    await pi.emit("tool_result", { toolName: "read", input: { path: "src/huge.d.ts" }, content: [{ type: "text", text: "ok" }], isError: false }, ctx);

    const compressRes = await pi.emit(
      "tool_result",
      {
        toolName: "compress",
        details: { blocksCreated: 1 },
        content: [{ type: "text", text: "Compressed 1 block — read these immediately if not auto-attached by your host." }],
        isError: false,
      },
      ctx,
    );
    assert.ok(compressRes?.content?.length >= 2, "expected rehydration attached");
    assert.equal(compressRes.content[0].text.includes("read these immediately if not auto-attached by your host"), false, "stale warning must be stripped when in-turn rehydration attaches");
    assert.match(compressRes.content[1].text, /declare module 'virtual:env'/, "small <=60L .d.ts working-set file must be auto-rehydrated");
    assert.equal(compressRes.content[1].text.includes("declare const X_80"), false, ">60L .d.ts file must NOT be auto-rehydrated");
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Step 0A: mid-turn compress attaches capsule without double-firing subagent reanchor and ignores failed ACP compress markers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-step0a-compress-"));
  const stateHome = join(dir, ".nav-state");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  try {
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "APPEND_SYSTEM.md"),
      "<!-- section: user:model-routing -->\nKeep deep thinking intact.\n",
      "utf8",
    );
    const pi = createFakePi();
    promptRuntime(pi as any);
    const branch: any[] = [];
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => "step0a-compress-sess", getBranch: () => branch },
    };
    await pi.emit("session_start", {}, ctx);

    // Failed compress output without isError:true MUST NOT attach capsule or increment dedupe counter
    const failedRes = await pi.emit(
      "tool_result",
      {
        toolName: "compress",
        content: [{ type: "text", text: "❌ [ACP] Compress FAILED: summary exceeded character cap" }],
        isError: false,
      },
      ctx,
    );
    assert.equal(failedRes, undefined, "failed ACP compress marker must not attach rehydration capsule");

    // Two subagent receipts followed by a real compress must emit ONE capsule (not duplicate subagent reanchor)
    await pi.emit("tool_result", { toolName: "subagent", content: [{ type: "text", text: "🔔 [Subagent ping sa:a]" }], isError: false }, ctx);
    await pi.emit("tool_result", { toolName: "subagent", content: [{ type: "text", text: "🔔 [Subagent ping sa:b]" }], isError: false }, ctx);
    const okRes = await pi.emit(
      "tool_result",
      {
        toolName: "compress",
        details: { blocksCreated: 1 },
        content: [{ type: "text", text: "📦 [ACP] Compressed m00001-m00020" }],
        isError: false,
      },
      ctx,
    );
    const text = okRes?.content?.[1]?.text ?? "";
    assert.match(text, /\[Post-Compress Rehydration Capsule/);
    assert.equal(text.includes("[Boundary-Reanchor Capsule"), false, "compress must not double-fire subagent boundary reanchor on the same tool_result");
  } finally {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
