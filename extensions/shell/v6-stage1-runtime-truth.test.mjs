import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../codeweave-pi/index.ts";
import tooltapExtension from "../tooltap/extensions/index.ts";
import { createCodemodeAdapter, registerShellBridgeOps } from "./codemode-adapter.ts";
import { NOTEBOOK_GLOBAL_DENYLIST, isCollidingHelperName } from "./codemode-precompile.ts";
import { digestSession } from "./codemode-sessions.ts";
import shellExtension from "./index.ts";
import {
  containsHarnessRedactedSentinel,
  isSecretWorkspacePath,
  redactSecretsText,
  redactSourceSafeSecretsText,
} from "./secret-redactor.ts";
import { createSh } from "./sh-template.ts";
import { ShellSession } from "./shell-session.ts";
import { V8ReplClient } from "./v8-repl-client.ts";

test("1. Source-safe redaction preserves Fetch credentials:'include' & plugin mcp.json while blocking real secrets and [REDACTED] write-back corruption", async () => {
  const tsSource = [
    "export async function loadSegments(accessToken = 'test-token') {",
    "  return fetch('/api/segments', { credentials: 'include', headers: { 'x-mode': 'same-origin' } });",
    "}",
    "const leaked = 'sk-ant-api03-1234567890abcdefghij';",
    "export const AWS_SECRET_ACCESS_KEY = 'super-secret-value-123';",
  ].join("\n");

  const safeSrc = redactSourceSafeSecretsText(tsSource);
  assert.match(safeSrc, /credentials:\s*'include'/);
  assert.match(safeSrc, /accessToken = 'test-token'/);
  assert.ok(!safeSrc.includes("sk-ant-api03-1234567890abcdefghij"));
  assert.ok(!safeSrc.includes("super-secret-value-123"));

  // Even general redactSecretsText preserves W3C Fetch credentials modes
  assert.match(redactSecretsText(`fetch(u, { credentials: "include" })`), /credentials:\s*"include"/);
  assert.match(redactSecretsText(`fetch(u, { credentials: 'same-origin' })`), /credentials:\s*'same-origin'/);

  // Plugin manifest mcp.json is allowed, whereas .cursor/mcp.json and .pi/agent/models.json stay protected
  assert.equal(isSecretWorkspacePath("plugins/motion/mcp.json"), false);
  assert.equal(isSecretWorkspacePath("packages/sdk/models.json"), false);
  assert.equal(isSecretWorkspacePath(".cursor/mcp.json"), true);
  assert.equal(isSecretWorkspacePath("/Users/dev/.pi/agent/models.json"), true);
  assert.equal(isSecretWorkspacePath("mcp.json"), true);

  assert.equal(containsHarnessRedactedSentinel("credentials: '[REDACTED]'"), true);
});

test("2. Cross-worktree codemode({ cwd }) propagates cwd to all nested codeweave-pi tools and fs.read/fs.write protect source bytes", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "jeito-v6-wt-bleed-"));
  const mainRepo = join(baseDir, "main-repo");
  const siblingWt = join(baseDir, "wt-feature");
  mkdirSync(join(mainRepo, "src"), { recursive: true });
  mkdirSync(join(mainRepo, "plugins", "motion"), { recursive: true });
  writeFileSync(join(mainRepo, "src", "only-main.ts"), "export const WHERE = 'MAIN_REPO';\n");
  writeFileSync(join(mainRepo, "src", "shared.ts"), "export const fetchOpts = { credentials: 'include' };\n");
  writeFileSync(join(mainRepo, "plugins", "motion", "mcp.json"), '{"mcpServers":{}}\n');

  execFileSync("git", ["init", "-q"], { cwd: mainRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo });
  execFileSync("git", ["add", "."], { cwd: mainRepo });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: mainRepo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wt", siblingWt], { cwd: mainRepo });

  rmSync(join(siblingWt, "src", "only-main.ts"));
  writeFileSync(join(siblingWt, "src", "only-wt.ts"), "export const WHERE = 'WORKTREE_BRANCH';\n");
  writeFileSync(join(siblingWt, "src", "shared.ts"), "export const fetchOpts = { credentials: 'include', wt: true };\n");

  try {
    const toolsMap = new Map();
    const handlers = new Map();
    const fakePi = {
      registerTool(def) { toolsMap.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on(ev, fn) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      appendEntry() {},
      getAllTools() { return [...toolsMap.values()]; },
      getActiveTools() { return [...toolsMap.keys()]; },
      setActiveTools() {},
    };
    const session = new ShellSession({}, { root: baseDir });
    jeitoCodeweavePiExtension(fakePi);
    registerShellBridgeOps({ session, getRegisteredTools: () => [...toolsMap.values()] });

    const executeTool = async (name, args, opts) => {
      const def = toolsMap.get(name);
      if (!def) return { isError: true, result: { isError: true, content: [{ type: "text", text: `Tool ${name} not found` }] } };
      const callId = `sub-${name}-${Date.now()}-${Math.random()}`;
      for (const h of handlers.get("tool_call") ?? []) {
        await h({ toolName: name, toolCallId: callId, parentToolCallId: opts?.parentToolCallId, input: args }, { cwd: mainRepo });
      }
      // Deliberately pass session.cwd = mainRepo (simulating Pi host behavior that caused the bleed!)
      const res = await def.execute(callId, args, opts?.signal, undefined, { cwd: mainRepo, toolCallId: callId });
      return { isError: Boolean(res?.isError), result: res };
    };

    const mockNativeCodemode = {
      name: "codemode",
      description: "codemode",
      parameters: { type: "object", properties: { code: { type: "string" } } },
      execute: async () => ({ content: [{ type: "text", text: "" }] }),
    };
    const adapter = createCodemodeAdapter(mockNativeCodemode, session, {
      sessionKey: `v6-wt-${Date.now()}`,
      defaultInterpreter: "v8",
      getRegisteredTools: () => [...toolsMap.values()],
    });

    const out = await adapter.execute(
      "cm-root-1",
      {
        cwd: siblingWt,
        code: `
          const found = await find("*", { scope: "src", type: "file" });
          const listed = await ls("src");
          const grepped = await grep({ pattern: "WORKTREE_BRANCH", paths: "src" });
          const r = await read("src/shared.ts");
          const rawFs = await fs.read("src/shared.ts");
          const stMcp = await fs.statBatch(["plugins/motion/mcp.json"]);
          let corruptErr = null;
          try {
            await fs.write("src/shared.ts", "export const fetchOpts = { credentials: '[REDACTED]' };\\n");
          } catch (e) {
            corruptErr = String(e?.message ?? e);
          }
          return {
            foundEntries: found.entries,
            listedEntries: listed.entries,
            grepCount: grepped.totalMatches,
            readHasWt: r.rawText.includes("wt: true"),
            fsReadPreservedCredentials: rawFs.includes("credentials: 'include'"),
            mcpStatOk: stMcp[0]?.exists === true && !stMcp[0]?.refused,
            corruptBlocked: Boolean(corruptErr && corruptErr.includes("[REDACTED]")),
          };
        `,
      },
      undefined,
      undefined,
      { cwd: mainRepo, toolCallId: "cm-root-1", executeTool },
    );

    assert.equal(out.isError, false, out.content?.map((c) => c.text).join("\n"));
    const joined = out.content.map((c) => c.text).join("\n");
    assert.match(joined, /\[cwd: wt-feature@/);
    const val = out.structuredContent?.value;
    assert.ok(val.foundEntries.some((e) => e.includes("only-wt.ts")), `Expected only-wt.ts in ${JSON.stringify(val.foundEntries)}`);
    assert.ok(!val.foundEntries.some((e) => e.includes("only-main.ts")), `Bleed to mainRepo detected: ${JSON.stringify(val.foundEntries)}`);
    assert.ok(val.listedEntries.some((e) => e.includes("only-wt.ts")));
    assert.equal(val.grepCount, 1);
    assert.equal(val.readHasWt, true);
    assert.equal(val.fsReadPreservedCredentials, true);
    assert.equal(val.mcpStatOk, true);
    assert.equal(val.corruptBlocked, true);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("3. Full V8 read(...:full) round-trip survives non-enumerable IPC stripping AND 48.8KB ACP sub-call truncation with .rawText/.lines/.section()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-read-acp-"));
  const bigSpec = join(dir, "SPEC.md");
  const sections = [];
  for (let i = 1; i <= 40; i++) {
    sections.push(`### Piece W${i}\n${("Detailed behavioural contract line for piece " + i + ".\n").repeat(60)}`);
  }
  const fullSpecContent = `# Master Spec\n\n${sections.join("\n")}`;
  assert.ok(Buffer.byteLength(fullSpecContent, "utf8") > 65_000, "Spec must exceed 65KB");
  writeFileSync(bigSpec, fullSpecContent, "utf8");

  try {
    const toolsMap = new Map();
    const fakePi = {
      registerTool(def) { toolsMap.set(def.name, def); },
      registerCommand() {},
      registerShortcut() {},
      on() {},
      appendEntry() {},
    };
    jeitoCodeweavePiExtension(fakePi);
    const session = new ShellSession({}, { root: dir });
    registerShellBridgeOps({ session, getRegisteredTools: () => [...toolsMap.values()] });

    // Simulate billion-context ACP proxy wrapping executeTool: truncates content[0].text at 48.8KB
    // AND JSON-clones structuredContent (stripping non-enumerable rawText!).
    const executeToolWithAcpProxy = async (name, args, opts) => {
      const def = toolsMap.get(name);
      const res = await def.execute("sub-read-1", args, opts?.signal, undefined, { cwd: dir, toolCallId: "sub-read-1" });
      const cappedText = res.content[0].text.length > 48_800
        ? `${res.content[0].text.slice(0, 48_800)}\n[ACP guardrail: output capped at 48.8KB]`
        : res.content[0].text;
      const strippedStructured = JSON.parse(JSON.stringify(res.structuredContent));
      if (strippedStructured && typeof strippedStructured.text === "string" && strippedStructured.text.length > 48_800) {
        strippedStructured.text = cappedText;
      }
      return {
        isError: Boolean(res.isError),
        result: {
          ...res,
          content: [{ type: "text", text: cappedText }],
          structuredContent: strippedStructured,
        },
      };
    };

    const mockNativeCodemode = {
      name: "codemode",
      description: "codemode",
      parameters: { type: "object", properties: { code: { type: "string" } } },
      execute: async () => ({ content: [{ type: "text", text: "" }] }),
    };
    const adapter = createCodemodeAdapter(mockNativeCodemode, session, {
      sessionKey: `v6-read-${Date.now()}`,
      defaultInterpreter: "v8",
      getRegisteredTools: () => [...toolsMap.values()],
    });
    const out = await adapter.execute(
      "cm-read-full",
      {
        cwd: dir,
        code: `
          const doc = await read("SPEC.md:full");
          const w38 = doc.section("Piece W38");
          return {
            rawLen: doc.rawText.length,
            hasTailPiece: doc.rawText.includes("### Piece W40"),
            lineCount: doc.lines.length,
            w38Found: w38.includes("piece 38"),
          };
        `,
      },
      undefined,
      undefined,
      { cwd: dir, toolCallId: "cm-read-full", executeTool: executeToolWithAcpProxy },
    );

    assert.equal(out.isError, false, out.content?.map((c) => c.text).join("\n"));
    const val = out.structuredContent?.value;
    assert.equal(val.rawLen, fullSpecContent.length);
    assert.equal(val.hasTailPiece, true);
    assert.equal(val.w38Found, true);
    assert.ok(val.lineCount > 1800);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. V8 idleSleep() replays top-level static imports & promoted helpers, supports globals.api/image/exit, un-reserves docs/graph, and pure fns avoid viral [stale:]", async () => {
  assert.equal(NOTEBOOK_GLOBAL_DENYLIST.has("docs"), false);
  assert.equal(NOTEBOOK_GLOBAL_DENYLIST.has("graph"), false);
  assert.equal(isCollidingHelperName("docs"), false);
  assert.equal(isCollidingHelperName("graph"), false);

  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-v8sleep-"));
  const sessDir = join(dir, ".sess");
  const specFile = join(dir, "SPEC.md");
  writeFileSync(specFile, "# v1\n", "utf8");

  const client = new V8ReplClient({
    cwd: dir,
    sessionDir: sessDir,
    toolHandler: async (tool, args) => {
      if (tool === "tools.describe") return { ok: true, value: { name: args?.[0]?.name, description: "mock tool" } };
      if (tool === "tools.describeNamespace") return { ok: true, value: [{ name: "mcp__demo__ping" }] };
      if (tool === "read") return { ok: true, value: { ok: true, path: "SPEC.md", text: "# v1", rawText: "# v1", complete: true }, readPaths: [specFile] };
      return { ok: false, error: `unexpected ${tool}` };
    },
  });

  try {
    const r1 = await client.eval(`
      import readline from "node:readline";
      import { createReadStream } from "node:fs";
      const loadedSpec = (await read("SPEC.md")).rawText;
      export function docs(x: string) { return x.toUpperCase(); }
      export function graph(n: number) { return n + 1; }
      return { hasRl: typeof readline.createInterface === "function", d: docs("ok"), g: graph(4) };
    `);
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.canSuspendLosslessly, true, "Static imports + promoted fns + JSON data must allow lossless idleSleep");

    // Force worker shutdown via idleSleep() and wake on next eval!
    await client.idleSleep();
    assert.equal(client.isRunning, false);

    // Mutate SPEC.md on disk — pure function `docs` MUST NOT emit [stale:] when called!
    writeFileSync(specFile, "# v2 changed\n", "utf8");

    const r2 = await client.eval(`
      const info = await api("read");
      image("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==");
      const res = {
        rlSurvived: typeof readline.createInterface === "function",
        streamSurvived: typeof createReadStream === "function",
        docsSurvived: docs("hi"),
        apiName: info?.name,
      };
      exit(res);
      throw new Error("unreachable after exit()");
    `);
    assert.equal(r2.ok, true, r2.error);
    assert.equal(r2.value.rlSurvived, true);
    assert.equal(r2.value.streamSurvived, true);
    assert.equal(r2.value.docsSurvived, "HI");
    assert.equal(r2.value.apiName, "read");
    assert.equal(r2.images?.length, 1);
    assert.equal((r2.staleNotices ?? []).length, 0, `Pure function call should not trigger stale notice: ${JSON.stringify(r2.staleNotices)}`);
  } finally {
    await client.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. ShResult.json() includes stderr context, sessions.digest streams >32MB transcripts, tooltap resolves mcp__t3_code__* siblings without tools[] mutation, and T3 starting acks skip [Host receipt: done]", async () => {
  // 5a. ShResult.json() stderr context
  const sh = createSh({ cwd: tmpdir() });
  const failed = await sh`node -e "console.error('fatal: bad flag --foo'); process.exit(2)"`;
  assert.throws(
    () => failed.json(),
    (err) => err instanceof SyntaxError && err.message.includes("fatal: bad flag --foo"),
  );

  // 5b. sessions.digest streaming >32 MiB (plus real 110.3MB Lead transcript if on local machine!)
  const real110Mb = "/Users/apadron/.pi/agent/sessions/--Users-apadron-atlas-projects-travel-ruter--/2026-12-07T20-57-57-104Z_01a2524c-886f-720c-9784-d3e32ad32348.jsonl";
  if (existsSync(real110Mb)) {
    const realDigest = digestSession(real110Mb);
    assert.equal(realDigest.ok, true);
    assert.ok(realDigest.sizeBytes > 100 * 1024 * 1024);
    assert.ok(realDigest.totalLines > 8500);
    assert.ok(realDigest.toolCalls > 2500);
  } else {
    const tmpSessDir = mkdtempSync(join(tmpdir(), "jeito-v6-bigsess-"));
    const bigJsonl = join(tmpSessDir, "huge.jsonl");
    const pad = "x".repeat(65_536);
    const lines = ['{"type":"session","id":"big-1","cwd":"/tmp"}'];
    for (let i = 0; i < 540; i++) {
      lines.push(JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: pad }] } }));
    }
    writeFileSync(bigJsonl, `${lines.join("\n")}\n`);
    try {
      const d = digestSession(bigJsonl, { rootDir: tmpSessDir });
      assert.equal(d.ok, true);
      assert.ok(d.sizeBytes > 34 * 1024 * 1024);
      assert.equal(d.userMessages, 540);
    } finally {
      rmSync(tmpSessDir, { recursive: true, force: true });
    }
  }

  // 5c. tooltap mcp__t3_code__* -> mcp__t3-code__* resolution with 0 activeTools mutation
  let t3SendCalls = 0;
  const regTools = new Map();
  const ttHandlers = new Map();
  let activeTools = ["read", "tools"];
  const mockPi = {
    events: { on() { return () => {}; }, emit() {} },
    registerTool(def) { regTools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on(ev, cb) {
      const list = ttHandlers.get(ev) ?? [];
      list.push(cb);
      ttHandlers.set(ev, list);
      return () => {};
    },
    appendEntry() {},
    getAllTools() {
      return [
        ...regTools.values(),
        { name: "read", description: "read", parameters: { type: "object", properties: {} } },
        {
          name: "mcp__t3_code__t3_thread_send",
          description: "Same as mcp__t3-code__t3_thread_send.",
          exposure: "model-only",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "mcp__t3-code__t3_thread_send",
          description: "Message a T3 thread.",
          exposure: "deferred",
          parameters: { type: "object", properties: { threadId: { type: "string" }, message: { type: "string" } }, required: ["threadId", "message"] },
        },
      ];
    },
    getActiveTools() { return [...activeTools]; },
    setActiveTools(next) { activeTools = [...next]; },
  };
  tooltapExtension(mockPi, { userConfigOverride: {} });
  const ttCtx = {
    cwd: tmpdir(),
    model: { provider: "antigravity", id: "gemini-4-carbon" },
    isProjectTrusted: () => false,
    ui: { setStatus() {}, notify() {}, addAutocompleteProvider() {} },
    sessionManager: { getSessionId: () => "tt-sess", getBranch: () => [], buildSessionContext: () => ({ messages: [] }) },
    getSystemPrompt: () => "sys",
    executeTool: async (name, args) => {
      assert.equal(name, "mcp__t3-code__t3_thread_send");
      t3SendCalls++;
      return { isError: false, result: { content: [{ type: "text", text: JSON.stringify({ threadId: args.threadId, status: "starting", delivery: "started" }) }] } };
    },
  };
  for (const cb of ttHandlers.get("session_start") ?? []) await cb({}, ttCtx);
  const toolsCtrl = regTools.get("tools");
  const computeLoadout = () => {
    const all = mockPi.getAllTools();
    const declared = activeTools.map((n) => all.find((t) => t.name === n)).filter(Boolean);
    const callable = all.filter((t) => t.exposure === "deferred" || (t.exposure !== "model-only" && activeTools.includes(t.name)));
    return toolsCtrl.prepareLoadout({
      declared,
      callable,
      registered: all,
      getExposure: (n) => all.find((t) => t.name === n)?.exposure ?? "direct",
      getNamespace: (n) => all.find((t) => t.name === n)?.namespace,
      getPromptGuidelines: () => [],
    });
  };
  const beforeDesc = toolsCtrl.description;
  const enableRes = await toolsCtrl.execute("t-1", { request: "mcp__t3_code__t3_thread_send" }, undefined, undefined, ttCtx);
  assert.ok(!enableRes.content[0].text.includes("model-only exposure"), enableRes.content[0].text);
  assert.match(enableRes.content[0].text, /Enabled: mcp__t3-code__t3_thread_send/);

  const execRes = await toolsCtrl.execute(
    "t-2",
    { request: "mcp__t3_code__t3_thread_send", arguments: { threadId: "th-1", message: "why?" } },
    undefined,
    undefined,
    ttCtx,
  );
  assert.equal(t3SendCalls, 1);
  const afterLoadout = computeLoadout();
  assert.ok(afterLoadout.hiddenDeclarations.includes("mcp__t3-code__t3_thread_send"), "Late MCP tool must stay hidden from serialized provider tools[]");
  assert.equal(toolsCtrl.description, beforeDesc, "Serialized tools control description must stay byte-identical");

  // 5d. shell/index.ts suppresses [Host receipt: done] on T3 status:"starting" launch acks
  const shellHandlers = new Map();
  const shellPi = {
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
    on(ev, fn) {
      const arr = shellHandlers.get(ev) ?? [];
      arr.push(fn);
      shellHandlers.set(ev, arr);
    },
    appendEntry() {},
    getAllTools() { return []; },
    getActiveTools() { return []; },
  };
  shellExtension(shellPi);
  let trOut = undefined;
  for (const h of shellHandlers.get("tool_result") ?? []) {
    const r = await h(
      {
        toolName: "tools",
        toolCallId: "t-2",
        content: execRes.content,
        details: execRes.details,
        isError: false,
      },
      { cwd: tmpdir() },
    );
    if (r) trOut = r;
  }
  const finalTxt = (trOut?.content ?? execRes.content).map((c) => c.text).join("\n");
  assert.ok(!finalTxt.includes("[Host receipt: done"), `Async T3 starting ack should not get [Host receipt: done]: ${finalTxt}`);
});
