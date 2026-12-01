import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import registerContextDiagnostics from "./index.ts";

// Optional module URL runs the public tool projection against the installed Pi SDK.
const { AgentSession, SessionManager, VERSION: PI_VERSION } = await import(process.env.CONTEXT_DIAGNOSTICS_TEST_PI_MODULE ?? "@earendil-works/pi-coding-agent");

function fakeContext(notifications, session = SessionManager.inMemory()) {
  if (!session.getEntries().length) session.appendMessage({ role: "user", content: "private message", timestamp: Date.now() });
  return {
    model: { id: "test-model", contextWindow: 1000 },
    getContextUsage: () => ({ tokens: 10, percent: 1 }),
    getSystemPrompt: () => "private prompt",
    getSystemPromptOptions: () => ({ appendSystemPrompt: "private append" }),
    sessionManager: { getEntries: () => session.getEntries(), getLeafId: () => session.getLeafId() },
    ui: { notify(message, kind) { notifications.push({ message, kind }); } },
  };
}

test(`Pi ${PI_VERSION} tool metadata reaches one explicit private dump with a sanitized label`, async () => {
  const root = mkdtempSync(join(tmpdir(), "context-diagnostics-"));
  const previousRoot = process.env.PI_CODING_AGENT_DIR;
  const previousAuto = process.env.PI_CONTEXT_DIAGNOSTICS_AUTO;
  process.env.PI_CODING_AGENT_DIR = root;
  delete process.env.PI_CONTEXT_DIAGNOSTICS_AUTO;
  const commands = new Map();
  const events = [];
  const notifications = [];
  const definition = {
    name: "read",
    description: "Read files",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    promptGuidelines: ["Read a file before editing it."],
  };
  const sourceInfo = { path: "/fixture/read.ts", source: "local", scope: "project", origin: "top-level", baseDir: "/fixture" };
  // Invoke Pi's shipped projection; only its registry input is a fixture.
  const session = { _toolDefinitions: new Map([[definition.name, { definition, sourceInfo }]]) };
  try {
    registerContextDiagnostics({
      registerCommand(name, command) { commands.set(name, command); },
      on(name) { events.push(name); },
      getAllTools() { return AgentSession.prototype.getAllTools.call(session); },
    });
    assert.deepEqual(events, []);
    await commands.get("dump-context").handler("../../ unsafe label", fakeContext(notifications));
    const directory = join(root, "context-dumps");
    const files = readdirSync(directory);
    assert.equal(files.length, 1);
    assert.match(files[0], /_unsafe-label\.json$/);
    assert.equal(statSync(join(directory, files[0])).mode & 0o777, 0o600);
    const dump = JSON.parse(readFileSync(join(directory, files[0]), "utf8"));
    assert.equal(dump.systemPrompt, "private prompt");
    assert.deepEqual(dump.toolDefinitions, [{ ...definition, sourceInfo }]);
    assert.deepEqual(dump.toolCapture, { status: "available" });
    assert.equal(Object.hasOwn(dump.toolDefinitions[0], "source"), false);
    assert.equal(Object.hasOwn(dump.toolDefinitions[0], "promptSnippet"), false);
    assert.equal(dump.messages[0].content, "private message");
    assert.deepEqual(dump.messageCapture, { source: "active-session-context", status: "available" });
    assert.equal(notifications[0].kind, "warning");
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousRoot;
    if (previousAuto === undefined) delete process.env.PI_CONTEXT_DIAGNOSTICS_AUTO;
    else process.env.PI_CONTEXT_DIAGNOSTICS_AUTO = previousAuto;
  }
});

test("registers automatic capture only after explicit opt-in", () => {
  const previous = process.env.PI_CONTEXT_DIAGNOSTICS_AUTO;
  process.env.PI_CONTEXT_DIAGNOSTICS_AUTO = "1";
  const events = [];
  try {
    registerContextDiagnostics({ registerCommand() {}, on(name) { events.push(name); } });
    assert.deepEqual(events, ["context", "agent_end", "before_agent_start"]);
  } finally {
    if (previous === undefined) delete process.env.PI_CONTEXT_DIAGNOSTICS_AUTO;
    else process.env.PI_CONTEXT_DIAGNOSTICS_AUTO = previous;
  }
});

test("manual context follows the selected compacted branch and repeated labels never overwrite", async () => {
  const root = mkdtempSync(join(tmpdir(), "context-diagnostics-branch-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  try {
    const session = SessionManager.inMemory();
    const first = session.appendMessage({ role: "user", content: "old context", timestamp: Date.now() });
    session.appendMessage({ role: "user", content: "discarded branch", timestamp: Date.now() });
    session.branch(first);
    const kept = session.appendMessage({ role: "user", content: "active branch sentinel", timestamp: Date.now() });
    session.appendCompaction("summary sentinel", kept, 100);
    session.appendMessage({ role: "user", content: "after compaction", timestamp: Date.now() });
    let command;
    registerContextDiagnostics({ registerCommand(_name, entry) { command = entry; }, getAllTools() { return []; } });
    const ctx = fakeContext([], session);
    await command.handler("same", ctx);
    await command.handler("same", ctx);
    const directory = join(root, "context-dumps"), files = readdirSync(directory);
    assert.equal(files.length, 2);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
    for (const file of files) {
      const dump = JSON.parse(readFileSync(join(directory, file), "utf8"));
      const content = JSON.stringify(dump.messages);
      assert.match(content, /summary sentinel/);
      assert.match(content, /active branch sentinel/);
      assert.match(content, /after compaction/);
      assert.doesNotMatch(content, /discarded branch|old context/);
      assert.equal(statSync(join(directory, file)).mode & 0o777, 0o600);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("event arrays keep their observation identity and unavailable manual capture is explicit", async () => {
  const root = mkdtempSync(join(tmpdir(), "context-diagnostics-observation-"));
  const previous = process.env.PI_CODING_AGENT_DIR, previousAuto = process.env.PI_CONTEXT_DIAGNOSTICS_AUTO;
  process.env.PI_CODING_AGENT_DIR = root; process.env.PI_CONTEXT_DIAGNOSTICS_AUTO = "1";
  try {
    const events = new Map(), notifications = [];
    let command;
    const pi = { registerCommand(_name, entry) { command = entry; }, on(name, handler) { events.set(name, handler); }, getAllTools() { return []; } };
    registerContextDiagnostics(pi);
    const ctx = fakeContext(notifications);
    events.get("context")({ messages: [] }, ctx);
    events.get("agent_end")({ messages: [{ role: "user", content: "event sentinel" }] }, ctx);
    ctx.sessionManager = {};
    pi.getAllTools = () => { throw new Error("registry capture sentinel"); };
    await command.handler("unavailable", ctx);
    delete pi.getAllTools;
    await command.handler("missing-tools-api", fakeContext(notifications));
    const directory = join(root, "context-dumps");
    const dumps = readdirSync(directory).map(file => JSON.parse(readFileSync(join(directory, file), "utf8")));
    const unavailable = dumps.find(dump => dump.messageCapture.status === "unavailable");
    assert.deepEqual(unavailable.toolDefinitions, []);
    assert.deepEqual(unavailable.toolCapture, { status: "unavailable", error: "registry capture sentinel" });
    assert.equal(unavailable.messages, null);
    assert.match(notifications[0].message, /message capture unavailable/);
    assert.match(notifications[0].message, /tool capture unavailable/);
    const missingApi = dumps.find(dump => dump.messageCapture.source === "active-session-context" && dump.messageCapture.status === "available");
    assert.deepEqual(missingApi.toolDefinitions, []);
    assert.equal(missingApi.toolCapture.status, "unavailable");
    assert.match(missingApi.toolCapture.error, /getAllTools/);
    assert.match(notifications[1].message, /tool capture unavailable/);
    assert.doesNotMatch(notifications[1].message, /message capture unavailable/);
    const empty = dumps.find(dump => dump.messageCapture.source === "context-event");
    assert.deepEqual(empty.messages, []);
    assert.deepEqual(empty.toolDefinitions, []);
    assert.deepEqual(empty.toolCapture, { status: "available" });
    assert.equal(dumps.find(dump => dump.messageCapture.source === "agent-end-event").messages[0].content, "event sentinel");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousAuto === undefined) delete process.env.PI_CONTEXT_DIAGNOSTICS_AUTO; else process.env.PI_CONTEXT_DIAGNOSTICS_AUTO = previousAuto;
    rmSync(root, { recursive: true, force: true });
  }
});
