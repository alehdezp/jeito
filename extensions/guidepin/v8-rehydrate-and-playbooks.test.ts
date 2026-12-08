import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import promptRuntime, { POST_COMPRESS_RECALL_ENTRY_TYPE } from "./index.ts";
import { createCompletionClaimGate } from "./completion-claim-gate.ts";
import {
  SNAPSHOT_AUTHORITY_BRIDGE_KEY,
  STANDING_CAPSULE_MAX_BYTES,
  buildInTurnPostCompressRehydration,
  resolvePlaybooksDir,
} from "./rehydrate-and-playbooks.ts";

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

test("Domain Tactical Card auto-injection is deleted on ls/find/read while pull-on-demand jeito:playbooks URIs remain intact", async () => {
  assert.equal(resolvePlaybooksDir(), "jeito:playbooks");
  const uiDir = mkdtempSync(join(tmpdir(), "jeito-v8-playbook-silent-"));
  try {
    writeFileSync(join(uiDir, "package.json"), JSON.stringify({ name: "web-app", dependencies: { react: "^19.0.0" } }), "utf8");
    const pi = createFakePi();
    promptRuntime(pi as any);
    const ctx = { cwd: uiDir, sessionManager: { getSessionId: () => "pb-silent-sess", getBranch: () => [] } };
    await pi.emit("session_start", {}, ctx);

    const rTsx = await pi.emit("tool_result", { toolName: "read", input: { path: "src/Widget.tsx" }, content: [{ type: "text", text: "ok" }] }, ctx);
    assert.equal(rTsx, undefined, "read(.tsx) must emit 0 Domain Tactical Cards");
    const rTest = await pi.emit("tool_result", { toolName: "read", input: { path: "src/math.test.ts" }, content: [{ type: "text", text: "ok" }] }, ctx);
    assert.equal(rTest, undefined, "read(*.test.ts) must emit 0 Domain Tactical Cards");
    const lsMulti = await pi.emit("tool_result", { toolName: "ls", input: { path: "extensions" }, content: [{ type: "text", text: "extensions/a\nextensions/b\nextensions/c\nextensions/d\n" }] }, ctx);
    assert.equal(lsMulti, undefined, "ls(extensions) must emit 0 Domain Tactical Cards");
    const findMd = await pi.emit("tool_result", { toolName: "find", content: [{ type: "text", text: Array.from({ length: 35 }, (_, i) => `docs/d${i}.md`).join("\n") }] }, ctx);
    assert.equal(findMd, undefined, "find(*.md) must emit 0 Domain Tactical Cards");
  } finally {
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

test("EXP-004: Post-compress capsule places Verbatim Human-Intent Spine above code #HASHes, filters automated subagent wakes, ignores untouched stale goal.md, and strips YAML frontmatter on session-touched goal.md", () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-exp004-spine-"));
  const stateHome = join(dir, ".nav-state");
  try {
    mkdirSync(join(dir, ".pi", "goals", "stale-october"), { recursive: true });
    mkdirSync(join(dir, ".pi", "goals", "active-session"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "code.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(
      join(dir, ".pi", "goals", "stale-october", "goal.md"),
      "---\ntitle: \"Stale October Goal\"\n---\n# Stale outcome that must NEVER be injected\n",
      "utf8",
    );
    const activeGoalPath = join(dir, ".pi", "goals", "active-session", "goal.md");
    writeFileSync(
      activeGoalPath,
      "---\ntitle: \"Active Goal\"\ncreated: 2026-12-08\n---\n## 1. Real Outcome\n- Never sacrifice thinking sharpness for token vanity; resist code-gravity drift.\n",
      "utf8",
    );

    const sessionId = "exp004-sess";
    const frameDir = join(stateHome, "frames", sessionId);
    mkdirSync(frameDir, { recursive: true });
    const db = new DatabaseSync(join(frameDir, "frames.sqlite"));
    db.exec(`
      CREATE TABLE pins (id INTEGER PRIMARY KEY, kind TEXT, frame_id TEXT, summary TEXT, created_at INTEGER);
      CREATE TABLE frames (canonical_id TEXT, tool TEXT, storage TEXT, body TEXT, blob_path TEXT, preview TEXT, created_ms INTEGER);
    `);
    const ins = db.prepare("INSERT INTO frames (canonical_id, tool, storage, body, preview, created_ms) VALUES (?, ?, 'inline', ?, ?, ?)");
    ins.run("prompt:1", "prompt", "Build a 20x greenfield co-worker, not a closed benchmark assistant.", "Build a 20x...", 1000);
    ins.run("prompt:2", "prompt", 'Persistent specialist "council-a" completed task 12345 and is idle.', "Persistent specialist...", 2000);
    ins.run("prompt:3", "prompt", "Do NOT measure progress only via P1-ts; preserve sharpness across compression.\n\n[Zoom-Out Check] Goal is sacred...", "Do NOT measure...", 3000);
    db.close();

    const withoutGoalTouch = buildInTurnPostCompressRehydration({
      cwd: dir,
      sessionId,
      stateHome,
      workingSet: [{ path: "src/code.ts", canonicalPath: join(dir, "src", "code.ts"), op: "edit", at: 10 }],
    });
    assert.equal(withoutGoalTouch.text.includes("Stale October Goal"), false);
    assert.equal(withoutGoalTouch.text.includes("Persistent specialist"), false, "automated subagent wakes must be excluded from Human-Intent Spine");
    assert.equal(withoutGoalTouch.text.includes("[Zoom-Out Check]"), false, "hook banners must be stripped from Human-Intent Spine");
    assert.match(withoutGoalTouch.text, /Verbatim Human-Intent Spine/);
    assert.match(withoutGoalTouch.text, /Build a 20x greenfield co-worker/);
    assert.match(withoutGoalTouch.text, /Do NOT measure progress only via P1-ts/);
    assert.ok(
      withoutGoalTouch.text.indexOf("Verbatim Human-Intent Spine") < withoutGoalTouch.text.indexOf("Active Working Set (current disk #HASHes):"),
      "Human-Intent Spine must appear ABOVE code #HASHes to prevent code-gravity takeover",
    );

    const withGoalTouch = buildInTurnPostCompressRehydration({
      cwd: dir,
      sessionId,
      stateHome,
      workingSet: [
        { path: ".pi/goals/active-session/goal.md", canonicalPath: activeGoalPath, op: "edit", at: 20 },
        { path: "src/code.ts", canonicalPath: join(dir, "src", "code.ts"), op: "edit", at: 10 },
      ],
    });
    assert.equal(withGoalTouch.text.includes("created: 2026-12-08"), false, "YAML frontmatter must be stripped");
    assert.match(withGoalTouch.text, /Never sacrifice thinking sharpness for token vanity/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
