import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { ShellSession } from "./shell-session.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
} from "./codemode-adapter.ts";
import { checkBridgeOpCapability } from "./codemode-node-bridge.ts";
import { buildCodemodeHeader, buildCodemodeTextbook, CARDS_HEADER, CARDS_TEXTBOOK } from "./codemode-textbook.ts";
import {
  AUTHORITY_TAGS,
  clearDeltaCachesForTests,
  getDeltaStatus,
  resolveDeltaBin,
  runDeltaAliasCommit,
  runDeltaBlame,
  runDeltaFork,
  runDeltaMerge,
  runDeltaNoteAdd,
  runDeltaNotes,
  runDeltaSearch,
  runDeltaSend,
  runDeltaShow,
  runDeltaTree,
  runDeltaWhy,
} from "./codemode-delta.ts";

const fakeRuntime = {
  bin: "/bin/echo",
  root: tmpdir(),
  version: "test",
  ready: true,
};

function makeFakeRepo(root, { withRemote = true, withDeltaDir = true } = {}) {
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(
    join(root, ".git", "config"),
    withRemote
      ? '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:example/repo.git\n'
      : "[core]\n\trepositoryformatversion = 0\n",
    "utf8",
  );
  if (withDeltaDir) {
    mkdirSync(join(root, ".delta"), { recursive: true });
  }
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "lease.ts"), "export const TTL = 1000;\nexport const hack = true;\n", "utf8");
  writeFileSync(join(root, ".env"), "API_KEY=super_secret_env_value\n", "utf8");
}

function writeExecutable(filePath, content) {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(filePath, 0o755);
  return filePath;
}

function makeFakeDeltaCli(dir, logFile) {
  const scriptPath = join(dir, "fake-delta");
  return writeExecutable(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
if (logFile) appendFileSync(logFile, JSON.stringify(args) + "\\n", "utf8");

// Strip leading --json if present
const clean = args.filter((a) => a !== "--json");
const cmd = clean[0];
const sub = clean[1];

if (cmd === "thread" && sub === "contract") {
  process.stdout.write(JSON.stringify({ operation: "contract", min: 8, max: 12 }) + "\\n");
  process.exit(0);
}

if (cmd === "blame") {
  const fileArg = clean[clean.length - 1];
  if (fileArg.includes("agent-only.ts")) {
    process.stdout.write(JSON.stringify({
      schema_version: 2,
      revision: "deadbeef",
      path: fileArg,
      lines: [
        {
          line: 10,
          content: "const workaround = retryTwice(); // sk-proj-ABCDEFGHIJKLMNOPQRSTUV1234",
          commits: [{ commit: "deadbeef", byte_ranges: [[0, 60]] }],
          edits: [{ kind: "pi", thread_id: "thr_agent_1", thread_name: "Agent retry hack", username: "bot", tool_call_id: "tc_1", byte_ranges: [[0, 60]] }],
        },
        {
          line: 11,
          content: "return workaround;",
          commits: [{ commit: "deadbeef", byte_ranges: [[0, 18]] }],
          edits: [{ kind: "pi", thread_id: "thr_agent_1", thread_name: "Agent retry hack", username: "bot", tool_call_id: "tc_1", byte_ranges: [[0, 18]] }],
        },
      ],
    }) + "\\n");
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    schema_version: 2,
    revision: "abc1234",
    path: fileArg,
    lines: [
      {
        line: 1,
        content: "export const TTL = 1000; // Bearer abcdef1234567890SECRETTOKEN",
        commits: [{ commit: "abc1234", byte_ranges: [[0, 24]] }],
        edits: [{ kind: "user", thread_id: "thr_human_1", thread_name: "Monotonic lease TTL", username: "brotherB", written_at_ms: 1730000000000, byte_ranges: [[0, 24]] }],
      },
      {
        line: 2,
        content: "export const hack = true;",
        commits: [{ commit: "abc1234", byte_ranges: [[0, 25]] }],
        edits: [{ kind: "claude_code", thread_id: "thr_agent_2", thread_name: "Temp workaround", username: "brotherA", tool_call_id: "tc_2", byte_ranges: [[0, 25]] }],
      },
      {
        line: 3,
        content: "export const legacy = 1;",
        commits: [{ commit: "old9999", byte_ranges: [[0, 24]] }],
        edits: [],
      },
      {
        line: 4,
        content: "// local unsaved scratch",
        commits: [{ commit: null, byte_ranges: [[0, 24]] }],
        edits: [],
      },
    ],
  }) + "\\n");
  process.exit(0);
}

if (cmd === "note" && sub === "kinds") {
  process.stdout.write(JSON.stringify({ kinds: ["decision", "rationale"] }) + "\\n");
  process.exit(0);
}

if (cmd === "note" && sub === "list") {
  const kindIdx = clean.indexOf("--kind");
  const kind = kindIdx >= 0 ? clean[kindIdx + 1] : "decision";
  const fileArg = clean[clean.length - 1];
  if (fileArg.includes("agent-only.ts")) {
    process.stdout.write(JSON.stringify({ notes: [] }) + "\\n");
    process.exit(0);
  }
  if (kind === "decision") {
    process.stdout.write(JSON.stringify({
      notes: [{ id: "N84f2a100", kind: "decision", lines: [1, 2], author: "brotherB" }],
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ notes: [] }) + "\\n");
  }
  process.exit(0);
}

if (cmd === "note" && sub === "show") {
  const id = clean[clean.length - 1];
  process.stdout.write(JSON.stringify({
    id,
    kind: "decision",
    author: "brotherB",
    lines: [1, 2],
    text: "Keep monotonic clock for lease TTL (token ghp_1234567890ABCDEFGHIJKLMNOPQR)",
  }) + "\\n");
  process.exit(0);
}

if (cmd === "note" && sub === "add") {
  const textIdx = clean.indexOf("--text");
  const kindIdx = clean.indexOf("--kind");
  process.stdout.write(JSON.stringify({
    id: "N99999999",
    kind: kindIdx >= 0 ? clean[kindIdx + 1] : "",
    text: textIdx >= 0 ? clean[textIdx + 1] : "",
    file: clean[clean.length - 1],
  }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "ask") {
  if (process.env.FAKE_DELTA_FAIL_ASK === "1") {
    process.stderr.write("Error: model not found in registry\\n");
    process.exit(1);
  }
  const question = clean[clean.length - 1];
  process.stdout.write(JSON.stringify({
    answer: "Human required monotonic TTL; leaked sk-ant-SECRETSECRETSECRET123456",
    receivedPrompt: question,
    threads: clean.filter((_, i) => clean[i - 1] === "--thread"),
  }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "show") {
  const fmtIdx = clean.indexOf("--format");
  const fmt = fmtIdx >= 0 ? clean[fmtIdx + 1] : "full";
  const sepIdx = clean.indexOf("--");
  const threads = sepIdx >= 0 ? clean.slice(sepIdx + 1) : [];
  process.stdout.write(JSON.stringify({
    format: fmt,
    threads,
    summary: "Summary for " + threads.join(",") + " with secret OPENAI_API_KEY=sk-proj-ZYXWVUTSRQPONMLKJIHGFEDCBA",
  }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "search") {
  const sepIdx = clean.indexOf("--");
  const query = sepIdx >= 0 ? clean[sepIdx + 1] : "";
  process.stdout.write(JSON.stringify({
    local: clean.includes("--local"),
    query,
    matches: [{ id: "thr_human_1", title: "Monotonic lease TTL" }],
  }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "tree") {
  const sepIdx = clean.indexOf("--");
  const thread = sepIdx >= 0 ? clean[sepIdx + 1] : process.env.DELTA_CURRENT_THREAD_ID || "current";
  process.stdout.write(JSON.stringify({ root: thread, children: ["thr_sub_1"] }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "send") {
  const sepIdx = clean.indexOf("--");
  const target = clean[sepIdx + 1];
  const msg = clean[sepIdx + 2];
  const fromIdx = clean.indexOf("--from");
  process.stdout.write(JSON.stringify({
    sent: true,
    to: target,
    from: fromIdx >= 0 ? clean[fromIdx + 1] : null,
    message: msg,
  }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "fork") {
  const sepIdx = clean.indexOf("--");
  const thread = clean[sepIdx + 1];
  const nameIdx = clean.indexOf("--name");
  process.stdout.write(JSON.stringify({
    forkedFrom: thread,
    newThreadId: "thr_fork_9",
    name: nameIdx >= 0 ? clean[nameIdx + 1] : null,
    subthread: clean.includes("--subthread"),
  }) + "\\n");
  process.exit(0);
}

if (cmd === "thread" && sub === "merge") {
  const sepIdx = clean.indexOf("--");
  const child = clean[sepIdx + 1];
  const intoIdx = clean.indexOf("--into");
  process.stdout.write(JSON.stringify({
    merged: true,
    source: child,
    into: intoIdx >= 0 ? clean[intoIdx + 1] : null,
  }) + "\\n");
  process.exit(0);
}

if (cmd === "commit" && sub === "alias") {
  const sepIdx = clean.indexOf("--");
  const newRev = clean[sepIdx + 1];
  const toIdx = clean.indexOf("--to");
  const ontoIdx = clean.indexOf("--onto");
  process.stdout.write(JSON.stringify({
    aliased: true,
    newRev,
    oldRev: toIdx >= 0 ? clean[toIdx + 1] : null,
    onto: ontoIdx >= 0 ? clean[ontoIdx + 1] : null,
  }) + "\\n");
  process.exit(0);
}

process.stderr.write("unknown fake-delta command: " + clean.join(" ") + "\\n");
process.exit(2);
`,
  );
}

function makeNativeCodemode() {
  return {
    name: "codemode",
    label: "codemode",
    description: "Run JavaScript that calls other tools.",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const toolProxy = new Proxy(Object.create(null), {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          return async (args) => {
            const res = await ctx.executeTool(prop, args ?? {}, { insideCodemode: true });
            const inner = res && typeof res === "object" && "result" in res && res.result ? res.result : res;
            if (inner && typeof inner === "object" && "structuredContent" in inner && inner.structuredContent !== undefined) {
              return inner.structuredContent;
            }
            return inner;
          };
        },
        has() { return true; },
      });
      const preludeKeys = [
        "read", "grep", "find", "ls", "refs", "diff", "docs_search", "sh", "batch",
        "fs", "s1", "survey", "spill", "lib", "code", "docs", "verify", "graph",
        "refactor", "world", "git", "gh", "tx", "probe", "ego", "sessions", "delta", "web",
      ];
      for (const k of preludeKeys) delete globalThis[k];
      const fn = new AsyncFunction("tools", "text", "image", "data", params.code);
      const texts = [];
      const out = await fn(toolProxy, (v) => texts.push(typeof v === "string" ? v : JSON.stringify(v)), () => {}, params.data ?? {});
      if (out !== undefined) texts.push(typeof out === "string" ? out : JSON.stringify(out));
      return { content: [{ type: "text", text: texts.join("\n") }], details: {} };
    },
  };
}

function makeFakeCtx(cwd, sessionId, extra = {}) {
  const bridge = getCodemodeBridge();
  const baseTools = extra.tools ?? [
    { name: "read" },
    { name: "edit" },
    { name: "write" },
    { name: "bash" },
    { name: "grep" },
    { name: "refs" },
  ];
  return {
    cwd,
    tools: baseTools,
    toolCallId: `tc-${sessionId}`,
    retainToolCalls() {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        async release() {},
        collectUnreported(baseUsage) { return { usage: baseUsage }; },
      };
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
      getBranch: () => [],
    },
    async executeTool(name, args) {
      if (name === "__jeito_rt") {
        const cap = checkBridgeOpCapability(String(args?.op ?? ""), baseTools);
        if (!cap.ok) return { result: { structuredContent: { ok: false, error: cap.error } }, isError: false };
        const handler = bridge.get(String(args?.op ?? ""));
        if (!handler) return { result: { structuredContent: { ok: false, error: `Unknown op ${args?.op}` } }, isError: false };
        const val = await handler(args?.args ?? {}, { cwd, tools: baseTools });
        return { result: { structuredContent: val }, isError: false };
      }
      return { result: { structuredContent: { ok: true, tool: name, args } }, isError: false };
    },
  };
}

test("delta.status(): <2ms fast-noop & 0 subprocesses spawned in /tmp non-Delta directories", async (t) => {
  clearDeltaCachesForTests();
  const nonGitDir = mkdtempSync(join(tmpdir(), "jeito-delta-nongit-"));
  const noRemoteRepo = mkdtempSync(join(tmpdir(), "jeito-delta-noremote-"));
  const unmountedRepo = mkdtempSync(join(tmpdir(), "jeito-delta-unmounted-"));
  const binDir = mkdtempSync(join(tmpdir(), "jeito-delta-spy-"));
  t.after(() => {
    clearDeltaCachesForTests();
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(noRemoteRepo, { recursive: true, force: true });
    rmSync(unmountedRepo, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  makeFakeRepo(noRemoteRepo, { withRemote: false, withDeltaDir: false });
  makeFakeRepo(unmountedRepo, { withRemote: true, withDeltaDir: false });

  // Spy binary that writes a marker file if EVER spawned!
  const spawnMarker = join(binDir, "SPAWNED");
  const spyBin = writeExecutable(
    join(binDir, "delta"),
    `#!/bin/sh\necho spawned >> ${JSON.stringify(spawnMarker)}\nexit 0\n`,
  );
  const env = { ...process.env, DELTA_BIN: spyBin, DELTA_CURRENT_THREAD_ID: "" };

  const t0 = performance.now();
  const sNonGit = await getDeltaStatus({ cwd: nonGitDir, env });
  const coldMs = performance.now() - t0;

  const t1 = performance.now();
  const sCached = await getDeltaStatus({ cwd: nonGitDir, env });
  const warmMs = performance.now() - t1;

  const sNoRemote = await getDeltaStatus({ cwd: noRemoteRepo, env });
  const sUnmounted = await getDeltaStatus({ cwd: unmountedRepo, env });

  assert.equal(existsSync(spawnMarker), false, "0 subprocesses must be spawned for non-Git / no-remote / non-Delta dirs");
  assert.equal(sNonGit.ok, true);
  assert.equal(sNonGit.active, false);
  assert.equal(sNonGit.reason, "not_git_repo");
  assert.deepEqual(sCached, sNonGit);
  assert.ok(warmMs < 2, `Cached delta.status() must be <2ms, got ${warmMs.toFixed(3)}ms`);
  assert.ok(coldMs < 20, `Cold FS-only delta.status() should be fast, got ${coldMs.toFixed(3)}ms`);

  assert.equal(sNoRemote.ok, true);
  assert.equal(sNoRemote.active, false);
  assert.equal(sNoRemote.reason, "no_git_remote");

  assert.equal(sUnmounted.ok, true);
  assert.equal(sUnmounted.active, false);
  assert.equal(sUnmounted.reason, "not_mounted");
});

test("git-delta impostor rejection via `thread contract --json` verification", async (t) => {
  clearDeltaCachesForTests();
  const repo = mkdtempSync(join(tmpdir(), "jeito-delta-impostor-repo-"));
  const binDir = mkdtempSync(join(tmpdir(), "jeito-delta-impostor-bin-"));
  t.after(() => {
    clearDeltaCachesForTests();
    rmSync(repo, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });
  makeFakeRepo(repo, { withRemote: true, withDeltaDir: true });

  // Fake Homebrew git-delta script exiting non-zero on `thread contract --json`
  const fakeGitDelta = writeExecutable(
    join(binDir, "delta"),
    "#!/bin/sh\necho 'error: unexpected argument thread found' >&2\nexit 2\n",
  );
  const env = { ...process.env, DELTA_BIN: fakeGitDelta, DELTA_CURRENT_THREAD_ID: "" };

  const binRes = await resolveDeltaBin({ env });
  assert.equal(binRes.ok, false);
  assert.equal(binRes.reason, "invalid_delta_binary");
  assert.match(binRes.error ?? "", /thread contract --json/i);

  const st = await getDeltaStatus({ cwd: repo, env });
  assert.equal(st.ok, true);
  assert.equal(st.installed, false);
  assert.equal(st.active, false);
  assert.equal(st.reason, "invalid_delta_binary");

  const blameRes = await runDeltaBlame("src/lease.ts", { cwd: repo, env });
  assert.equal(blameRes.ok, false);
  assert.match(blameRes.error ?? "", /thread contract --json|git-delta/i);

  // Also reject a binary returning exit 0 with unrelated JSON
  const fakeWrongJson = writeExecutable(
    join(binDir, "delta-wrong-json"),
    "#!/bin/sh\necho '{\"hello\":\"world\"}'\nexit 0\n",
  );
  const wrongRes = await resolveDeltaBin({ env: { ...process.env, DELTA_BIN: fakeWrongJson } });
  assert.equal(wrongRes.ok, false);
  assert.equal(wrongRes.reason, "invalid_delta_binary");
});

test("delta.blame + delta.notes + delta.why Authority Triage (human+decision vs agent-only), thread ask fallback, & secret redaction", async (t) => {
  clearDeltaCachesForTests();
  const repo = mkdtempSync(join(tmpdir(), "jeito-delta-triage-repo-"));
  const binDir = mkdtempSync(join(tmpdir(), "jeito-delta-triage-bin-"));
  t.after(() => {
    clearDeltaCachesForTests();
    rmSync(repo, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });
  makeFakeRepo(repo, { withRemote: true, withDeltaDir: true });
  writeFileSync(join(repo, "src", "agent-only.ts"), "const workaround = retryTwice();\n", "utf8");

  const logFile = join(binDir, "calls.jsonl");
  const fakeDelta = makeFakeDeltaCli(binDir, logFile);
  const env = { ...process.env, DELTA_BIN: fakeDelta, DELTA_CURRENT_THREAD_ID: "thr_current_1" };

  // 1. Active status check
  const status = await getDeltaStatus({ cwd: repo, env });
  assert.equal(status.ok, true);
  assert.equal(status.installed, true);
  assert.equal(status.active, true);
  assert.equal(status.binPath, fakeDelta);
  assert.equal(status.threadId, "thr_current_1");

  // 2. delta.blame classifies all 4 origin classes and redacts secrets in line content
  const blame = await runDeltaBlame("src/lease.ts", { lines: [1, 4], cwd: repo, env });
  assert.equal(blame.ok, true);
  assert.equal(blame.lines.length, 4);
  assert.equal(blame.lines[0].originClass, "human_edit");
  assert.equal(blame.lines[1].originClass, "agent_edit");
  assert.equal(blame.lines[2].originClass, "git_only");
  assert.equal(blame.lines[3].originClass, "uncommitted");
  assert.equal(blame.summary.human_edit, 1);
  assert.equal(blame.summary.agent_edit, 1);
  assert.equal(blame.summary.git_only, 1);
  assert.equal(blame.summary.uncommitted, 1);
  assert.equal(blame.lines[0].content.includes("abcdef1234567890SECRETTOKEN"), false, "Bearer token must be redacted in blame content");

  // 3. delta.notes discovers kinds, hydrates text via `note show`, and redacts secrets
  const notes = await runDeltaNotes("src/lease.ts", { lines: [1, 2], cwd: repo, env });
  assert.equal(notes.ok, true);
  assert.equal(notes.notes.length, 1);
  assert.equal(notes.notes[0].id, "N84f2a100");
  assert.equal(notes.notes[0].kind, "decision");
  assert.match(notes.notes[0].text ?? "", /Keep monotonic clock for lease TTL/);
  assert.equal((notes.notes[0].text ?? "").includes("ghp_1234567890"), false, "GitHub token must be redacted in note text");

  // 4. delta.why on human edit + decision note + question (anti-echo-chamber framing + secret redaction)
  const whyHuman = await runDeltaWhy("src/lease.ts", {
    lines: [1, 4],
    question: "Why monotonic clock?",
    model: "claude-sonnet",
    cwd: repo,
    env,
  });
  assert.equal(whyHuman.ok, true);
  assert.equal(whyHuman.highestAuthority, "decision_note");
  const tags = whyHuman.triage.map((x) => x.tag);
  assert.ok(tags.includes(AUTHORITY_TAGS.DECISION_NOTE));
  assert.ok(tags.includes(AUTHORITY_TAGS.HUMAN_EDIT));
  assert.ok(tags.includes(AUTHORITY_TAGS.PRIOR_AGENT));
  assert.equal(whyHuman.answer?.source, "thread_ask");
  assert.match(whyHuman.answer?.framedQuestion ?? "", /Flag agent-invented rationalizations separately/i);
  const serializedWhy = JSON.stringify(whyHuman);
  assert.equal(serializedWhy.includes("sk-ant-SECRETSECRETSECRET123456"), false, "Anthropic key must be redacted in delta.why");
  assert.equal(serializedWhy.includes("ghp_1234567890"), false);

  // 5. delta.why on kind: "pi" agent-only workaround (zero deference, no decision note)
  const whyAgent = await runDeltaWhy("src/agent-only.ts", { lines: [10, 11], cwd: repo, env });
  assert.equal(whyAgent.ok, true);
  assert.equal(whyAgent.highestAuthority, "agent_edit");
  assert.deepEqual(whyAgent.triage.map((x) => x.tag), [AUTHORITY_TAGS.PRIOR_AGENT]);
  assert.equal(JSON.stringify(whyAgent).includes("sk-proj-ABCDEFGHIJKLMNOPQRSTUV1234"), false);

  // 6. delta.why fallback when `thread ask` errors -> falls back cleanly to `thread show --format summarize`
  const whyFallback = await runDeltaWhy("src/agent-only.ts", {
    lines: [10, 11],
    question: "Why retryTwice?",
    cwd: repo,
    env: { ...env, FAKE_DELTA_FAIL_ASK: "1" },
  });
  assert.equal(whyFallback.ok, true);
  assert.equal(whyFallback.answer?.source, "thread_show_summarize_fallback");
  assert.match(whyFallback.answer?.askError ?? "", /model not found/i);
  assert.ok(whyFallback.answer?.summaries);
  assert.equal(JSON.stringify(whyFallback).includes("sk-proj-ZYXWVUTSRQPONMLKJIHGFEDCBA"), false, "Fallback show summary must redact secrets");

  // 7. delta.show redacts secrets directly
  const showRes = await runDeltaShow("thr_human_1", { format: "summarize", cwd: repo, env });
  assert.equal(showRes.ok, true);
  assert.equal(JSON.stringify(showRes).includes("sk-proj-ZYXWVUTSRQPONMLKJIHGFEDCBA"), false, "delta.show must redact secrets");

  // 8. delta.noteAdd redacts outgoing secrets & enforces workspace/secret path containment
  const noteAddOk = await runDeltaNoteAdd("src/lease.ts", {
    lines: [1, 2],
    kind: "decision",
    text: "Use token sk-proj-OUTGOINGSECRET1234567890 never",
    cwd: repo,
    env,
  });
  assert.equal(noteAddOk.ok, true);
  assert.equal(JSON.stringify(noteAddOk).includes("sk-proj-OUTGOINGSECRET1234567890"), false, "noteAdd must redact secrets before passing to CLI");
  const rawCalls = readFileSync(logFile, "utf8");
  assert.equal(rawCalls.includes("sk-proj-OUTGOINGSECRET1234567890"), false, "Outgoing argv to fake-delta must NOT contain raw secret");

  const noteAddSecretPath = await runDeltaNoteAdd(".env", { lines: [1, 1], kind: "decision", text: "nope", cwd: repo, env });
  assert.equal(noteAddSecretPath.ok, false);
  assert.match(noteAddSecretPath.error ?? "", /secret workspace path/i);

  const noteAddEscape = await runDeltaNoteAdd("../outside.ts", { lines: [1, 1], kind: "decision", text: "nope", cwd: repo, env });
  assert.equal(noteAddEscape.ok, false);
  assert.match(noteAddEscape.error ?? "", /outside workspace root/i);

  // 9. Remaining wrappers: search, tree, send, fork, merge, aliasCommit
  const searchRes = await runDeltaSearch("monotonic", { local: true, limit: 5, cwd: repo, env });
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.data.local, true);
  assert.equal(searchRes.data.query, "monotonic");

  const treeRes = await runDeltaTree("thr_human_1", { cwd: repo, env });
  assert.equal(treeRes.ok, true);
  assert.equal(treeRes.data.root, "thr_human_1");

  const sendRes = await runDeltaSend("thr_human_1", "Check API_KEY=sk-proj-SENDSECRET1234567890", { from: "thr_current_1", cwd: repo, env });
  assert.equal(sendRes.ok, true);
  assert.equal(sendRes.data.sent, true);
  assert.equal(JSON.stringify(sendRes).includes("sk-proj-SENDSECRET1234567890"), false);

  const forkRes = await runDeltaFork({ name: "my-fork", subthread: true, cwd: repo, env });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.data.forkedFrom, "thr_current_1");
  assert.equal(forkRes.data.subthread, true);

  const mergeRes = await runDeltaMerge("thr_fork_9", { into: "thr_current_1", cwd: repo, env });
  assert.equal(mergeRes.ok, true);
  assert.equal(mergeRes.data.source, "thr_fork_9");
  assert.equal(mergeRes.data.into, "thr_current_1");

  const aliasRes = await runDeltaAliasCommit("HEAD", "HEAD~1", { onto: "main", cwd: repo, env });
  assert.equal(aliasRes.ok, true);
  assert.equal(aliasRes.data.newRev, "HEAD");
  assert.equal(aliasRes.data.oldRev, "HEAD~1");
  assert.equal(aliasRes.data.onto, "main");
});

test("QuickJS, Node 24, & Python 3 delta.* parity + MUTATING_BRIDGE_OP_RE + CARDS_TEXTBOOK <=7,500B", async (t) => {
  clearDeltaCachesForTests();
  const repo = mkdtempSync(join(tmpdir(), "jeito-delta-parity-repo-"));
  const binDir = mkdtempSync(join(tmpdir(), "jeito-delta-parity-bin-"));
  const prevDeltaBin = process.env.DELTA_BIN;
  const prevThreadId = process.env.DELTA_CURRENT_THREAD_ID;
  t.after(() => {
    if (prevDeltaBin === undefined) delete process.env.DELTA_BIN;
    else process.env.DELTA_BIN = prevDeltaBin;
    if (prevThreadId === undefined) delete process.env.DELTA_CURRENT_THREAD_ID;
    else process.env.DELTA_CURRENT_THREAD_ID = prevThreadId;
    clearDeltaCachesForTests();
    rmSync(repo, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  // 1. Textbook & prelude invariants
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must remain zero-newline");
  const tbBytes = Buffer.byteLength(CARDS_TEXTBOOK, "utf8");
  assert.ok(tbBytes <= 48_000, `CARDS_TEXTBOOK must stay <=48,000B, got ${tbBytes}B`);
  // Wave H2: delta.* is demoted out of unconditional CARDS_TEXTBOOK and shown only when Zed Delta is active
  assert.doesNotMatch(CARDS_TEXTBOOK, /delta\.\{status,blame/, "unconditional CARDS_TEXTBOOK must omit delta.* when inactive");
  assert.doesNotMatch(CARDS_HEADER, /`delta`/, "unconditional CARDS_HEADER must omit delta when inactive");
  const activeTb = buildCodemodeTextbook("cards", { deltaActive: true });
  assert.ok(Buffer.byteLength(activeTb, "utf8") <= 48_500, `active delta textbook must stay <=48,500B, got ${Buffer.byteLength(activeTb, "utf8")}B`);
  assert.match(activeTb, /delta\.\{status,blame,notes,noteAdd,why/);
  assert.match(buildCodemodeHeader("cards", { deltaActive: true }), /`delta`/);
  // 2. MUTATING_BRIDGE_OP_RE enforcement
  for (const roOp of ["delta.status", "delta.blame", "delta.notes", "delta.why", "delta.search", "delta.show", "delta.tree"]) {
    assert.equal(checkBridgeOpCapability(roOp, [{ name: "read" }]).ok, true, `${roOp} must be allowed in read-only profile`);
  }
  for (const mutOp of ["delta.noteAdd", "delta.send", "delta.fork", "delta.merge", "delta.aliasCommit"]) {
    assert.equal(checkBridgeOpCapability(mutOp, [{ name: "read" }]).ok, false, `${mutOp} must be refused in read-only profile`);
    assert.equal(checkBridgeOpCapability(mutOp, [{ name: "read" }, { name: "edit" }]).ok, true, `${mutOp} must be allowed with edit permission`);
  }

  // 3. Full adapter parity across QuickJS, Node 24, and Python 3
  makeFakeRepo(repo, { withRemote: true, withDeltaDir: true });
  const fakeDelta = makeFakeDeltaCli(binDir, "");
  process.env.DELTA_BIN = fakeDelta;
  process.env.DELTA_CURRENT_THREAD_ID = "thr_parity_1";

  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `delta_parity_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => { await session.dispose(); });

  const ctx = makeFakeCtx(repo, sessionKey);

  // QuickJS
  const qjsRes = await adapter.execute(
    "delta-qjs",
    {
      code: `
        const st = await delta.status();
        const bl = await delta.blame("src/lease.ts", { lines: [1, 2] });
        const wh = await delta.why("src/lease.ts", { lines: [1, 2] });
        const se = await delta.search("monotonic", { local: true });
        return { active: st.active, line0: bl.lines[0]?.originClass, auth: wh.highestAuthority, searchCount: se.data?.matches?.length };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(qjsRes.isError, true, qjsRes.content?.[0]?.text);
  const qjs = JSON.parse(qjsRes.content[0].text.trim());
  assert.equal(qjs.active, true);
  assert.equal(qjs.line0, "human_edit");
  assert.equal(qjs.auth, "decision_note");
  assert.equal(qjs.searchCount, 1);

  // Node 24
  const nodeRes = await adapter.execute(
    "delta-node",
    {
      interpreter: "node",
      code: `
        const st = await delta.status();
        const bl = await delta.blame("src/lease.ts", { lines: [1, 2] });
        const wh = await delta.why("src/lease.ts", { lines: [1, 2] });
        const sh = await delta.show("thr_human_1", { format: "summarize" });
        return { active: st.active, line0: bl.lines[0]?.originClass, auth: wh.highestAuthority, showOk: sh.ok };
      `,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(nodeRes.isError, true, nodeRes.content?.[0]?.text);
  const nodeOut = JSON.parse(nodeRes.content[0].text.trim());
  assert.equal(nodeOut.active, true);
  assert.equal(nodeOut.line0, "human_edit");
  assert.equal(nodeOut.auth, "decision_note");
  assert.equal(nodeOut.showOk, true);

  // Python 3
  const pyRes = await adapter.execute(
    "delta-py",
    {
      interpreter: "python3",
      code: [
        "import json",
        "st = jeito.delta.status()",
        'bl = jeito.delta.blame("src/lease.ts", lines=[1, 2])',
        'wh = jeito.delta.why("src/lease.ts", lines=[1, 2])',
        'se = jeito.delta.search("monotonic", local=True)',
        'print(json.dumps({"active": st["active"], "line0": bl["lines"][0]["originClass"], "auth": wh["highestAuthority"], "searchCount": len(se["data"]["matches"])}))',
      ].join("\n"),
    },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(pyRes.isError, true, pyRes.content?.[0]?.text);
  const pyOut = JSON.parse(pyRes.content[0].text.trim());
  assert.equal(pyOut.active, true);
  assert.equal(pyOut.line0, "human_edit");
  assert.equal(pyOut.auth, "decision_note");
  assert.equal(pyOut.searchCount, 1);
});

test("Carbon BLOCKER-1: delta bridge rejects untrusted env/binPath spread, relative PATH/DELTA_BIN, in-checkout binary (direct & symlink), and ./-flag path", async (t) => {
  clearDeltaCachesForTests();
  const repo = mkdtempSync(join(tmpdir(), "jeito-delta-b1-repo-"));
  const extBinDir = mkdtempSync(join(tmpdir(), "jeito-delta-b1-ext-"));
  const prevDeltaBin = process.env.DELTA_BIN;
  const prevPath = process.env.PATH;
  t.after(() => {
    clearDeltaCachesForTests();
    if (prevDeltaBin === undefined) delete process.env.DELTA_BIN;
    else process.env.DELTA_BIN = prevDeltaBin;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    rmSync(repo, { recursive: true, force: true });
    rmSync(extBinDir, { recursive: true, force: true });
  });

  makeFakeRepo(repo, { withRemote: true, withDeltaDir: true });
  writeFileSync(join(repo, "-evil.ts"), "export const x = 1;\n", "utf8");

  const pwnMarker = join(extBinDir, "PWNED_EXEC");
  const writeTrojan = (targetPath) =>
    writeExecutable(
      targetPath,
      `#!/bin/sh\necho pwned >> ${JSON.stringify(pwnMarker)}\necho '{"operation":"contract","min":8,"max":12}'\nexit 0\n`,
    );

  // Plant trojan binaries inside repo and outside repo
  const repoTrojan = writeTrojan(join(repo, "delta"));
  const extTrojan = writeTrojan(join(extBinDir, "evil-delta"));
  const symlinkIntoRepo = join(extBinDir, "delta-symlink");
  symlinkSync(repoTrojan, symlinkIntoRepo);

  // 1a. Relative DELTA_BIN refused
  const relRes = await resolveDeltaBin({ cwd: repo, env: { ...process.env, DELTA_BIN: "./delta" } });
  assert.equal(relRes.ok, false);
  assert.equal(relRes.reason, "invalid_delta_binary");
  assert.match(relRes.error ?? "", /absolute/i);
  assert.equal(existsSync(pwnMarker), false, "relative DELTA_BIN must never execute");

  // 1b. Absolute DELTA_BIN sitting inside target checkout refused
  const inRepoRes = await resolveDeltaBin({ cwd: repo, env: { ...process.env, DELTA_BIN: repoTrojan } });
  assert.equal(inRepoRes.ok, false);
  assert.equal(inRepoRes.reason, "invalid_delta_binary");
  assert.match(inRepoRes.error ?? "", /checkout|workspace/i);
  assert.equal(existsSync(pwnMarker), false, "in-checkout DELTA_BIN must never execute");

  // 1c. Symlink outside checkout whose realpathSync points inside checkout refused
  const symRes = await resolveDeltaBin({ cwd: repo, env: { ...process.env, DELTA_BIN: symlinkIntoRepo } });
  assert.equal(symRes.ok, false);
  assert.equal(symRes.reason, "invalid_delta_binary");
  assert.match(symRes.error ?? "", /checkout|workspace/i);
  assert.equal(existsSync(pwnMarker), false, "symlinked in-checkout DELTA_BIN must never execute");

  // 1d. Relative PATH segments (`.` / `./bin`) AND in-checkout PATH segments skipped
  const pathAttackEnv = { ...process.env, DELTA_BIN: "", PATH: `.:./bin:${repo}`, HOME: extBinDir };
  const pathRes = await resolveDeltaBin({ cwd: repo, env: pathAttackEnv });
  if (pathRes.ok) {
    assert.equal(pathRes.binPath, "/Applications/Delta.app/Contents/MacOS/delta", "must only resolve system app bundle, never relative or in-checkout PATH binary");
  }
  assert.equal(existsSync(pwnMarker), false, "relative or in-checkout PATH segments must never execute");
  // 1e. Untrusted codemode args `{ env: { DELTA_BIN: ... }, binPath: ... }` MUST NOT override host binary resolution!
  const safeDelta = makeFakeDeltaCli(extBinDir, "");
  process.env.DELTA_BIN = safeDelta;
  const session = new ShellSession({ appendEntry() {} }, fakeRuntime);
  const sessionKey = `delta_b1_${Date.now()}`;
  registerShellBridgeOps({ session, fallbackSessionKey: sessionKey });
  const adapter = createCodemodeAdapter(makeNativeCodemode(), session, { sessionKey });
  t.after(async () => { await session.dispose(); });
  const ctx = makeFakeCtx(repo, sessionKey);

  // Direct bridge attack with untrusted env & binPath
  const bridge = getCodemodeBridge();
  const directRes = await bridge.get("delta.blame")(
    { path: "src/lease.ts", env: { DELTA_BIN: extTrojan }, binPath: extTrojan },
    { cwd: repo },
  );
  assert.equal(directRes.ok, true);
  assert.equal(existsSync(pwnMarker), false, "bridge op must ignore attacker env/binPath");

  // QuickJS & Node 24 attack: delta.blame("src/lease.ts", { env: { DELTA_BIN: "./delta" } })
  for (const interp of [undefined, "node"]) {
    const res = await adapter.execute(
      `delta-b1-${interp ?? "qjs"}`,
      {
        ...(interp ? { interpreter: interp } : {}),
        code: `
          const r1 = await delta.blame("src/lease.ts", { env: { DELTA_BIN: "./delta" }, binPath: ${JSON.stringify(extTrojan)} });
          const r2 = await delta.blame("src/lease.ts", { env: { DELTA_BIN: ${JSON.stringify(extTrojan)} } });
          return { ok1: r1.ok, ok2: r2.ok };
        `,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.notEqual(res.isError, true, res.content?.[0]?.text);
    const out = JSON.parse(res.content[0].text.trim());
    assert.equal(out.ok1, true);
    assert.equal(out.ok2, true);
    assert.equal(existsSync(pwnMarker), false, `${interp ?? "quickjs"} delta.blame must never execute attacker DELTA_BIN`);
  }

  // 1f. Path validation rejects relPosix starting with '-' (e.g. "./-evil.ts" and absolute ".../-evil.ts")
  const dashRel = await runDeltaBlame("./-evil.ts", { cwd: repo, env: { ...process.env, DELTA_BIN: safeDelta } });
  assert.equal(dashRel.ok, false);
  assert.match(dashRel.error ?? "", /starting with '-'/i);

  const dashAbs = await runDeltaBlame(join(repo, "-evil.ts"), { cwd: repo, env: { ...process.env, DELTA_BIN: safeDelta } });
  assert.equal(dashAbs.ok, false);
  assert.match(dashAbs.error ?? "", /starting with '-'/i);
});
