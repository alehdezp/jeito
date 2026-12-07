import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import jeitoShell, { resolveFullBashLogPath } from "./index.ts";
import { getFrameStore, closeEvidenceStore, isEphemeralTmpPath } from "./codemode-evidence.ts";
import { commandTargetsCredentialFile } from "./secret-redactor.ts";
import { LEAN_CTX_VERSION, inspectLeanCtxRuntime, leanCtxPaths, leanCtxTarget, setLeanCtxRuntimeRootForTests } from "./lean-ctx-runtime.mjs";
import { resolveFrameRead } from "../codeweave-pi/src/core/frame-read.ts";

function createCompressingLeanRoot(baseDir) {
  const leanRoot = mkdtempSync(join(baseDir, "fake-lean-compress-"));
  const paths = leanCtxPaths(leanRoot);
  mkdirSync(join(paths.root, "data"), { recursive: true });
  writeFileSync(join(paths.root, "data", "config.toml"), 'tee_mode = "always"\n', { mode: 0o600 });
  // Emulate real lean-ctx: capture FULL uncompressed stdout+stderr into $LEAN_CTX_STATE_DIR/tee/run.log,
  // while emitting only a 43-line compressed summary to stdout (job.logPath).
  writeFileSync(
    paths.binary,
    [
      "#!/bin/sh",
      'mkdir -p "$LEAN_CTX_STATE_DIR/tee"',
      'tee_file="$LEAN_CTX_STATE_DIR/tee/run.log"',
      '"$LEAN_CTX_SHELL" -c "$2" > "$tee_file" 2>&1',
      "rc=$?",
      'head -n 43 "$tee_file"',
      "exit $rc",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  writeFileSync(
    paths.ready,
    JSON.stringify({
      version: LEAN_CTX_VERSION,
      target: leanCtxTarget(),
      binarySha256: createHash("sha256").update(readFileSync(paths.binary)).digest("hex"),
    }),
  );
  return leanRoot;
}

function createMockPiHarness() {
  const tools = new Map();
  const handlers = new Map();
  const api = {
    registerTool(def) {
      tools.set(def.name, def);
    },
    on(eventName, fn) {
      if (!handlers.has(eventName)) handlers.set(eventName, []);
      handlers.get(eventName).push(fn);
    },
    registerCommand() {},
    registerShortcut() {},
    registerMessageRenderer() {},
    appendEntry() {},
    sendMessage() {},
    sendUserMessage() {},
    getActiveTools: () => [...tools.keys()],
    getAllTools: () => [...tools.keys()],
    events: { emit() {}, on() {} },
  };
  jeitoShell(api);
  return { tools, handlers };
}

test("frame:sh:1 recovers full uncompressed 109-line tee log after lean-ctx compression (Grafana Task 4 regression)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-piano-shell-"));
  const navHome = join(root, "nav-home");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  const sessionId = `piano-shell-${Date.now()}`;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
      getBranch: () => [],
    },
  };

  t.after(async () => {
    setLeanCtxRuntimeRootForTests(undefined);
    closeEvidenceStore(sessionId);
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(root, { recursive: true, force: true });
  });

  process.env.JEITO_NAVIGATION_HOME = navHome;
  const fakeLeanRoot = createCompressingLeanRoot(root);
  setLeanCtxRuntimeRootForTests(fakeLeanRoot);

  const { tools, handlers } = createMockPiHarness();
  const bashTool = tools.get("bash");
  assert.ok(bashTool, "bash tool must be registered");

  // Emit 109 distinct lines (>12KB so auto mode keeps lean-ctx compression active)
  const pad = "x".repeat(130);
  const cmd = `node -e 'for (let i = 1; i <= 109; i++) console.log("GRAFANA_LINE_" + String(i).padStart(3, "0") + " ${pad}");'`;
  const toolCallId = "call-bash-1";

  for (const fn of handlers.get("tool_call") ?? []) {
    await fn({ toolName: "bash", toolCallId, input: { command: cmd } }, ctx);
  }

  const rawResult = await bashTool.execute(toolCallId, { command: cmd }, undefined, undefined, ctx);
  assert.equal(rawResult.details.compressed, true, "auto mode must keep lean compression on >12KB output");
  assert.ok(rawResult.details.leanElidedLines >= 60, `expected >=60 elided lines, got ${rawResult.details.leanElidedLines}`);
  assert.equal(rawResult.details.recovery?.tee?.available, true);
  assert.ok(rawResult.details.recovery.tee.paths.length >= 1);

  const rawTextOut = rawResult.content.map((b) => b.text).join("\n");
  assert.match(rawTextOut, /\[elided \d+L · full: frame:sh:(?:1|last) or bash\(\{ mode: "raw" \}\)\]/);
  assert.equal(rawTextOut.includes("GRAFANA_LINE_109"), false, "compressed preview must not include elided line 109");

  // Run shell's tool_result hook (same path Pi executes after tool completion)
  let event = {
    toolName: "bash",
    toolCallId,
    input: { command: cmd },
    content: rawResult.content,
    details: rawResult.details,
    structuredContent: rawResult.structuredContent,
    isError: Boolean(rawResult.isError),
  };
  for (const fn of handlers.get("tool_result") ?? []) {
    const mod = await fn(event, ctx);
    if (mod?.content) event = { ...event, content: mod.content };
  }
  const postHookText = event.content.map((b) => b.text).join("\n");
  assert.match(postHookText, /\[elided \d+L · full: frame:sh:1 or bash\(\{ mode: "raw" \}\)\]/, "tool_result must upgrade elision notice to frame:sh:1");

  // 1. Direct FrameStore.slice("sh:1", 40, 109) MUST return all 70 lines up to GRAFANA_LINE_109!
  const frames = getFrameStore(ctx, sessionId, navHome);
  const sliced = await frames.slice("sh:1", 40, 109);
  assert.ok(sliced.totalLines >= 109, `frame sh:1 must hold all >=109 raw lines, got ${sliced.totalLines}`);
  assert.match(sliced.text, /40: GRAFANA_LINE_040/);
  assert.match(sliced.text, /109: GRAFANA_LINE_109/);

  // 2. End-to-end read("frame:sh:1:40-") via codeweave-pi's frame-read resolver MUST return lines 40..109!
  const frameRead = resolveFrameRead({
    rawPath: "frame:sh:1:40-",
    cwd: root,
    sessionId,
  });
  assert.equal(frameRead.kind, "handled", `resolveFrameRead failed: ${frameRead.text}`);
  assert.ok((frameRead.lineCount ?? 0) >= 109, `frameRead.lineCount must be >=109, got ${frameRead.lineCount}`);
  assert.match(frameRead.text, /40:GRAFANA_LINE_040/);
  assert.match(frameRead.text, /109:GRAFANA_LINE_109/);

  // Clean up session shutdown
  for (const fn of handlers.get("session_shutdown") ?? []) {
    await fn({}, ctx);
  }
});

test("resolveFullBashLogPath handles empty tee fallback, raw mode, and credential-file redaction safely", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-piano-shell-edge-"));
  const navHome = join(root, "nav-home");
  const sessionId = `piano-shell-edge-${Date.now()}`;
  t.after(() => {
    closeEvidenceStore(sessionId);
    rmSync(root, { recursive: true, force: true });
  });

  const emptyTee = join(root, "empty.tee.log");
  const goodTee = join(root, "good.tee.log");
  const leanLog = join(root, "run-1.log");
  writeFileSync(emptyTee, "");
  writeFileSync(goodTee, 'line1\n{"api_key": "super-secret-value-12345", "key": "cred-val-999"}\nline3\n');
  writeFileSync(leanLog, "compressed-only\n");

  // Empty tee falls back to logPath
  assert.equal(
    resolveFullBashLogPath({ details: { logPath: leanLog, recovery: { tee: { paths: [emptyTee] } } } }),
    leanLog,
  );
  // Non-empty tee wins over compressed logPath
  assert.equal(
    resolveFullBashLogPath({ details: { logPath: leanLog, recovery: { tee: { paths: [emptyTee, goodTee] } } } }),
    goodTee,
  );
  // Raw mode with no tee uses logPath
  assert.equal(
    resolveFullBashLogPath({ details: { logPath: leanLog, recovery: { tee: { available: false } } } }),
    leanLog,
  );

  // /jeito-shell- path is always treated as ephemeral even if cwd is /tmp
  assert.equal(isEphemeralTmpPath("/tmp/jeito-shell-abc/leanctx-run-1/tee/run.log", "/tmp"), true);

  // Credential-file flag redacts generic JSON values in recorded externalPath snapshots
  const frames = getFrameStore({ cwd: root }, sessionId, navHome);
  const meta = frames.record({
    kind: "tool",
    tool: "bash",
    trust: "tool",
    externalPath: goodTee,
    aliases: ["sh:cred"],
    credentialFile: true,
  });
  const out = await frames.slice("sh:cred", 1, 10);
  assert.equal(out.text.includes("super-secret-value-12345"), false, "api_key must be redacted");
  assert.equal(out.text.includes("cred-val-999"), false, "credentialFile mode must redact generic JSON key values");
  assert.match(out.text, /3: line3/);
  assert.ok(meta.secretRedacted);
});

test("commandTargetsCredentialFile covers credentials.json & secrets.json and redacts \"key\" in frame:sh:1", async (t) => {
  assert.equal(commandTargetsCredentialFile("cat credentials.json"), true);
  assert.equal(commandTargetsCredentialFile("cat ./config/credentials.json"), true);
  assert.equal(commandTargetsCredentialFile("cat secrets.json"), true);
  assert.equal(commandTargetsCredentialFile("jq . /tmp/secrets.json"), true);
  assert.equal(commandTargetsCredentialFile("cat package.json"), false);

  const root = mkdtempSync(join(tmpdir(), "jeito-piano-shell-cred-"));
  const navHome = join(root, "nav-home");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  const sessionId = `piano-shell-cred-${Date.now()}`;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
      getBranch: () => [],
    },
  };
  t.after(async () => {
    setLeanCtxRuntimeRootForTests(undefined);
    closeEvidenceStore(sessionId);
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(root, { recursive: true, force: true });
  });

  process.env.JEITO_NAVIGATION_HOME = navHome;
  setLeanCtxRuntimeRootForTests(createCompressingLeanRoot(root));
  writeFileSync(join(root, "credentials.json"), '{"key": "top-secret-cred-json-777", "project": "demo"}\n');

  const { tools, handlers } = createMockPiHarness();
  const bashTool = tools.get("bash");
  const cmd = "cat credentials.json";
  const toolCallId = "call-cred-json";

  for (const fn of handlers.get("tool_call") ?? []) {
    await fn({ toolName: "bash", toolCallId, input: { command: cmd } }, ctx);
  }
  const rawResult = await bashTool.execute(toolCallId, { command: cmd }, undefined, undefined, ctx);
  for (const fn of handlers.get("tool_result") ?? []) {
    await fn(
      {
        toolName: "bash",
        toolCallId,
        input: { command: cmd },
        content: rawResult.content,
        details: rawResult.details,
        structuredContent: rawResult.structuredContent,
        isError: Boolean(rawResult.isError),
      },
      ctx,
    );
  }

  const frames = getFrameStore(ctx, sessionId, navHome);
  const sliced = await frames.slice("sh:1", 1, 10);
  assert.equal(sliced.text.includes("top-secret-cred-json-777"), false, 'frame:sh:1 must redact "key" from cat credentials.json');
  assert.match(sliced.text, /"key"\s*:\s*"\[REDACTED\]"/);
  assert.match(sliced.text, /"project"\s*:\s*"demo"/);

  for (const fn of handlers.get("session_shutdown") ?? []) {
    await fn({}, ctx);
  }
});

const realShellRoot = fileURLToPath(new URL(".", import.meta.url));
const realLeanInfo = inspectLeanCtxRuntime(realShellRoot);

test("LIVE real lean-ctx binary: frame:sh:1 recovers full raw log when lean-ctx compresses", { skip: !realLeanInfo.ok }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "jeito-piano-shell-live-"));
  const navHome = join(root, "nav-home");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  const sessionId = `piano-shell-live-${Date.now()}`;
  const ctx = {
    cwd: root,
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
      getBranch: () => [],
    },
  };
  t.after(async () => {
    setLeanCtxRuntimeRootForTests(undefined);
    closeEvidenceStore(sessionId);
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    rmSync(root, { recursive: true, force: true });
  });

  process.env.JEITO_NAVIGATION_HOME = navHome;
  setLeanCtxRuntimeRootForTests(realShellRoot);
  const { tools, handlers } = createMockPiHarness();
  const bashTool = tools.get("bash");

  // Force lean mode on repetitive log output so real lean-ctx compresses it and tees the full output
  const cmd = `node -e 'for (let i = 1; i <= 120; i++) console.log("2026-12-07T12:00:00Z INFO worker=1 request_id=" + i + " status=200 ok payload=" + "a".repeat(120));'`;
  const toolCallId = "call-live-lean";
  for (const fn of handlers.get("tool_call") ?? []) {
    await fn({ toolName: "bash", toolCallId, input: { command: cmd, mode: "lean" } }, ctx);
  }
  const rawResult = await bashTool.execute(toolCallId, { command: cmd, mode: "lean" }, undefined, undefined, ctx);
  assert.equal(rawResult.details.recovery?.tee?.available, true, "real lean-ctx must create tee log");

  for (const fn of handlers.get("tool_result") ?? []) {
    await fn(
      {
        toolName: "bash",
        toolCallId,
        input: { command: cmd, mode: "lean" },
        content: rawResult.content,
        details: rawResult.details,
        structuredContent: rawResult.structuredContent,
        isError: Boolean(rawResult.isError),
      },
      ctx,
    );
  }

  const frameRead = resolveFrameRead({ rawPath: "frame:sh:1:100-", cwd: root, sessionId });
  assert.equal(frameRead.kind, "handled");
  assert.ok((frameRead.lineCount ?? 0) >= 120, `live frame:sh:1 must contain all >=120 raw lines, got ${frameRead.lineCount}`);
  assert.match(frameRead.text, /request_id=120/);

  for (const fn of handlers.get("session_shutdown") ?? []) {
    await fn({}, ctx);
  }
});
