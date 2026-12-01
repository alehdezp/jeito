import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import codeweaveExtension from "../index.ts";
import { attachGitHeadShiftNotice, checkGitHeadShift, resetGitHeadGuard } from "../src/core/git-head-guard.ts";
import { referenceTokenCount } from "../src/core/harness-result.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { compactAuthorityRecord } from "../src/tools/edit.ts";
import { registerGrepTool } from "../src/tools/grep.ts";

function makePi() {
  const tools = new Map();
  const handlers = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerShortcut() {},
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    tool(name) { return tools.get(name); },
    async emit(event, payload, ctx) {
      let last;
      for (const fn of handlers.get(event) ?? []) {
        const res = await fn(payload, ctx);
        if (res !== undefined) last = res;
      }
      return last;
    },
  };
}

function makeCtx(cwd, { sessionId = "sess-stage8f", branch = [] } = {}) {
  return {
    cwd,
    readOnly: true,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => cwd,
      getBranch: () => branch,
    },
  };
}

test("Stage 8F F1: cold replayBranch restores edit authority from bash cat [edit-ready: path#HASH] (direct & inside codemode)", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8f-f1-bash-replay-")));
  t.after(async () => { snapshots.clear(); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, "src"), { recursive: true });
  const directFile = join(root, "src", "direct.ts");
  const nestedFile = join(root, "src", "nested.ts");
  await writeFile(directFile, "export const direct = 1;\n");
  await writeFile(nestedFile, "export const nested = 1;\n");

  const pi = makePi();
  codeweaveExtension(pi);
  const editTool = pi.tool("edit");
  const branch = [];
  const ctx = makeCtx(root, { sessionId: "f1-replay", branch });

  // 1. Direct bash cat produces single-object details.seen + [edit-ready: src/direct.ts#HASH (1L)].
  const directCert = await pi.emit("tool_result", {
    toolCallId: "b-direct",
    toolName: "bash",
    input: { command: "cat src/direct.ts", mode: "raw" },
    content: [{ type: "text", text: "export const direct = 1;\n" }],
  }, ctx);
  assert.ok(directCert?.details?.seen?.tag, "direct bash cat must certify single-object details.seen");
  const directTag = directCert.details.seen.tag;

  // 2. Nested bash cat inside codemode records compactAuthorityRecord into outer codeweaveAuthority.
  await pi.emit("tool_call", { toolCallId: "cm-1", toolName: "codemode" }, ctx);
  await pi.emit("tool_call", { toolCallId: "cm-b1", parentToolCallId: "cm-1", toolName: "bash" }, ctx);
  const nestedCert = await pi.emit("tool_result", {
    toolCallId: "cm-b1",
    parentToolCallId: "cm-1",
    toolName: "bash",
    input: { command: "cat src/nested.ts", mode: "raw" },
    content: [{ type: "text", text: "export const nested = 1;\n" }],
  }, ctx);
  assert.ok(nestedCert?.details?.seen?.tag);
  const nestedTag = nestedCert.details.seen.tag;
  const compact = compactAuthorityRecord("bash", false, nestedCert.details);
  assert.ok(compact && Array.isArray(compact.details.seen) && compact.details.seen.length === 1);

  const cmDone = await pi.emit("tool_result", {
    toolCallId: "cm-1",
    toolName: "codemode",
    content: [{ type: "text", text: "Script completed\nOutput:\nok" }],
    details: {},
  }, ctx);
  assert.ok(Array.isArray(cmDone?.details?.codeweaveAuthority), "outer codemode must carry codeweaveAuthority");

  // Simulate cold session restart: wipe all in-memory snapshot state, keep only persisted branch entries.
  snapshots.clear();
  assert.equal(snapshots.head(canonicalExistingPath(directFile)), undefined);
  assert.equal(snapshots.head(canonicalExistingPath(nestedFile)), undefined);

  branch.push(
    {
      type: "message",
      message: { role: "toolResult", toolName: "bash", isError: false, details: directCert.details },
    },
    {
      type: "message",
      message: { role: "toolResult", toolName: "codemode", isError: false, details: cmDone.details },
    },
  );

  // Both direct and codemode-nested bash cat snapshots replay cleanly and authorize immediate edit!
  const editedDirect = await editTool.execute(
    "e-direct",
    { input: `[src/direct.ts#${directTag}]\nREPLACE 1:\n+export const direct = 2;` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editedDirect.isError, true, editedDirect.content?.[0]?.text);
  assert.equal(await readFile(directFile, "utf8"), "export const direct = 2;\n");

  const editedNested = await editTool.execute(
    "e-nested",
    { input: `[src/nested.ts#${nestedTag}]\nREPLACE 1:\n+export const nested = 2;` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(editedNested.isError, true, editedNested.content?.[0]?.text);
  assert.equal(await readFile(nestedFile, "utf8"), "export const nested = 2;\n");
});

test("Stage 8F F4: attachGitHeadShiftNotice respects optional maxTokens ceiling", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8f-f4-git-shift-")));
  t.after(async () => { resetGitHeadGuard(root); await rm(root, { recursive: true, force: true }); });
  await mkdir(join(root, ".git", "refs", "heads"), { recursive: true });
  await writeFile(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const sha3 = "c".repeat(40);
  await writeFile(join(root, ".git", "refs", "heads", "main"), `${sha1}\n`);
  resetGitHeadGuard(root);
  assert.equal(checkGitHeadShift(root), undefined);

  // Move HEAD sha1 -> sha2 with a tight maxTokens cap that cannot fit [git-shift: ...].
  await writeFile(join(root, ".git", "refs", "heads", "main"), `${sha2}\n`);
  const baseText = "alpha beta gamma delta epsilon";
  const tightCap = referenceTokenCount(baseText);
  const blocked = attachGitHeadShiftNotice({ content: [{ type: "text", text: baseText }], details: {} }, root, tightCap);
  assert.equal(blocked.content[0].text, baseText, "must not overflow maxTokens ceiling");

  // Move HEAD sha2 -> sha3 with generous maxTokens cap -> appends [git-shift: ...].
  await writeFile(join(root, ".git", "refs", "heads", "main"), `${sha3}\n`);
  const allowed = attachGitHeadShiftNotice({ content: [{ type: "text", text: baseText }], details: {} }, root, tightCap + 100);
  assert.match(allowed.content[0].text, /\[git-shift: HEAD moved bbbbbbbb → cccccccc/);
});

test("Stage 8F Coach Rule 5 retired in V5.10 + codemode visibility: stays silent across 7+ read-only turns and >=5 :full >400L spree", async t => {

  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8f-coach-codemode-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });

  for (let i = 1; i <= 5; i++) {
    const big = Array.from({ length: 420 }, (_, line) => `export const f${i}_${line} = ${line};`).join("\n") + "\n";
    await writeFile(join(root, "src", `file${i}.ts`), big);
  }

  const pi = makePi();
  codeweaveExtension(pi);
  const readTool = pi.tool("read");
  const editTool = pi.tool("edit");
  const ctx = makeCtx(root, { sessionId: "stage8f-paralysis" });

  // Turn 1: codemode reads 4 distinct files (none :full) -> inner reads stay 100% clean, outer silent.
  await pi.emit("tool_call", { toolCallId: "cm-t1", toolName: "codemode" }, ctx);
  for (let i = 1; i <= 4; i++) {
    await pi.emit("tool_call", { toolCallId: `cm-t1-r${i}`, parentToolCallId: "cm-t1", toolName: "read" }, ctx);
    const r = await readTool.execute(`cm-t1-r${i}`, { path: `src/file${i}.ts:1..10` }, undefined, undefined, ctx);
    assert.doesNotMatch(r.content[0].text, /💡/, "inner inCodemode read must stay clean for QuickJS");
  }
  const t1Out = await pi.emit("tool_result", {
    toolCallId: "cm-t1",
    toolName: "codemode",
    content: [{ type: "text", text: "Script completed\nOutput:\nt1" }],
    details: {},
  }, ctx);
  assert.doesNotMatch(t1Out?.content?.map(b => b.text).join("\n") ?? "", /💡/);

  // Turns 2..6: 5 more read-only codemode turns -> still < 7, must stay silent.
  for (let turn = 2; turn <= 6; turn++) {
    await pi.emit("tool_call", { toolCallId: `cm-t${turn}`, toolName: "codemode" }, ctx);
    const out = await pi.emit("tool_result", {
      toolCallId: `cm-t${turn}`,
      toolName: "codemode",
      content: [{ type: "text", text: `Script completed\nOutput:\nt${turn}` }],
      details: {},
    }, ctx);
    assert.doesNotMatch(out?.content?.map(b => b.text).join("\n") ?? "", /consecutive read-only turns/);
  }

  // Turn 7: V5.10 retired exploration_paralysis (Rule 5) -> outer codemode stays silent with zero coercive scolding.
  await pi.emit("tool_call", { toolCallId: "cm-t7", toolName: "codemode" }, ctx);
  const t7Out = await pi.emit("tool_result", {
    toolCallId: "cm-t7",
    toolName: "codemode",
    content: [{ type: "text", text: "Script completed\nOutput:\nt7" }],
    details: {},
  }, ctx);
  const t7Text = t7Out?.content?.map(b => b.text).join("\n") ?? "";
  assert.doesNotMatch(t7Text, /consecutive read-only turns/);
  // Land 1 edit -> immediately resets consecutive exploration streak & marks edit in turn!
  const rEdit = await readTool.execute("r-edit", { path: "src/file1.ts:1..2" }, undefined, undefined, ctx);
  const hash = rEdit.details.tag;
  const edited = await editTool.execute(
    "e-reset",
    { input: `[src/file1.ts#${hash}]\nREPLACE 1:\n+export const f1_0 = 999;` },
    undefined,
    undefined,
    ctx,
  );
  assert.notEqual(edited.isError, true);

  // Even after 12 more read-only codemode turns in the same user turn (past cooldown), Rule 5 stays silent because edit ran!
  for (let turn = 8; turn <= 20; turn++) {
    await pi.emit("tool_call", { toolCallId: `cm-t${turn}`, toolName: "codemode" }, ctx);
    const out = await pi.emit("tool_result", {
      toolCallId: `cm-t${turn}`,
      toolName: "codemode",
      content: [{ type: "text", text: `Script completed\nOutput:\nt${turn}` }],
      details: {},
    }, ctx);
    assert.doesNotMatch(out?.content?.map(b => b.text).join("\n") ?? "", /consecutive read-only turns/);
  }

  // Separate session: V5 keeps Rule 2 (bulk :full spree) silent on inner & outer codemode while keeping Rule 5 active.
  const ctxFull = makeCtx(root, { sessionId: "stage8f-bulk-full" });
  await pi.emit("tool_call", { toolCallId: "cm-big", toolName: "codemode" }, ctxFull);
  for (let i = 1; i <= 5; i++) {
    await pi.emit("tool_call", { toolCallId: `cm-big-r${i}`, parentToolCallId: "cm-big", toolName: "read" }, ctxFull);
    const r = await readTool.execute(`cm-big-r${i}`, { path: `src/file${i}.ts:full` }, undefined, undefined, ctxFull);
    assert.doesNotMatch(r.content[0].text, /💡/, "inner :full read in codemode stays clean");
  }
  const bigOut = await pi.emit("tool_result", {
    toolCallId: "cm-big",
    toolName: "codemode",
    content: [{ type: "text", text: "Script completed\nOutput:\ndone" }],
    details: {},
  }, ctxFull);
  assert.doesNotMatch(bigOut?.content?.map(b => b.text).join("\n") ?? "", /Pulled \d+ full >400L files/);
});

test("Stage 8F Spike A & B: single-file grep is fast on 820-file unindexed repo, and target+focus:['callers'] falls back fast to real matches", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8f-large-unindexed-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "packages", "shared", "lib"), { recursive: true });
  await mkdir(join(root, "applications", "drive", "src", "app", "store", "_links"), { recursive: true });
  await mkdir(join(root, "applications", "drive", "src", "app", "views"), { recursive: true });
  await mkdir(join(root, "packages", "noise"), { recursive: true });

  await writeFile(
    join(root, "packages", "shared", "lib", "constants.ts"),
    "export const HTTP_STATUS_CODE = {\n  TOO_MANY_REQUESTS: 429,\n  SERVICE_UNAVAILABLE: 503,\n} as const;\n",
  );
  await writeFile(
    join(root, "applications", "drive", "src", "app", "store", "_links", "useLink.ts"),
    "export function useLink(shareId: string) {\n  return { shareId };\n}\n",
  );
  await writeFile(
    join(root, "applications", "drive", "src", "app", "views", "FileRow.ts"),
    "import { useLink } from '../store/_links/useLink';\nexport function renderFileRow(id: string) {\n  return useLink(id);\n}\n",
  );
  await writeFile(
    join(root, "applications", "drive", "src", "app", "views", "ShareModal.ts"),
    "import { useLink } from '../store/_links/useLink';\nexport function openShareModal(id: string) {\n  return useLink(id);\n}\n",
  );

  // Create 820 filler TS files (> LARGE_UNINDEXED_LIVE_AST_FILES = 800) with no prepared SQLite graph.
  await Promise.all(
    Array.from({ length: 820 }, (_, i) =>
      writeFile(join(root, "packages", "noise", `mod_${i}.ts`), `export const noise_${i} = ${i};\n`),
    ),
  );

  let grepTool;
  registerGrepTool({ registerTool(tool) { grepTool = tool; } });

  // Spike A: single-file explicit matches grep must complete fast without scanning the 820-file repo.
  const t0 = performance.now();
  const singleRes = await grepTool.execute(
    "spike-a",
    { pattern: "HTTP_STATUS_CODE", paths: "packages/shared/lib/constants.ts", output: "matches" },
    undefined,
    undefined,
    { cwd: root },
  );
  const singleMs = performance.now() - t0;
  assert.notEqual(singleRes.isError, true);
  assert.match(singleRes.content[0].text, /HTTP_STATUS_CODE/);
  assert.match(singleRes.content[0].text, /\[packages\/shared\/lib\/constants\.ts#[0-9A-F]{8}\]/);
  assert.ok(singleMs < 1_000, `single-file matches grep should finish fast (<1000ms), took ${Math.round(singleMs)}ms`);

  // Spike B #1: unindexed target + focus:['callers'] on 820-file repo falls back automatically to fast identifier matches!
  const t1 = performance.now();
  const callersRes = await grepTool.execute(
    "spike-b-large",
    { target: "applications/drive/src/app/store/_links/useLink.ts:useLink", focus: ["callers"] },
    undefined,
    undefined,
    { cwd: root },
  );
  const callersMs = performance.now() - t1;
  assert.notEqual(callersRes.isError, true, callersRes.content[0].text);
  const callersText = callersRes.content[0].text;
  assert.match(callersText, /FileRow\.ts/);
  assert.match(callersText, /ShareModal\.ts/);
  assert.match(callersText, /useLink\(id\)/);
  assert.match(callersText, /unindexed live AST caller walk exceeded budget/);
  assert.ok(callersMs < 2_500, `unindexed large-repo callers fallback should finish fast (<2500ms), took ${Math.round(callersMs)}ms`);
});

test("Stage 8F Spike B #2: live-AST budget timeout triggers automatic fast identifier matches fallback", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8f-spike-b-timeout-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "useLink.ts"), "export function useLink() { return 1; }\n");
  await writeFile(join(root, "src", "caller.ts"), "import { useLink } from './useLink';\nexport function boot() { return useLink(); }\n");

  const { callAnalysisNavigation } = await import("../src/core/pi-nav-native.ts");
  const seenOps = [];
  let grepTool;
  registerGrepTool(
    { registerTool(tool) { grepTool = tool; } },
    {
      callNative: async (req) => {
        seenOps.push({ op: req.operation, kind: req.args.kind, output: req.args.output, pattern: req.args.pattern });
        if (req.operation === "pi_nav_search" && req.args.kind === "symbol") {
          throw new Error("[pi-nav:live_ast_budget] live AST walk exceeded 4000ms budget");
        }
        return callAnalysisNavigation(req);
      },
    },
  );

  const res = await grepTool.execute(
    "spike-b-budget",
    { target: "src/useLink.ts:useLink", focus: ["callers"] },
    undefined,
    undefined,
    { cwd: root },
  );
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.match(res.content[0].text, /caller\.ts/);
  assert.match(res.content[0].text, /useLink\(\)/);
  assert.ok(seenOps.some(op => op.output === "matches" && op.pattern === "\\buseLink\\b"));
});

test("Stage 8F Part 5: find({}) defaults pattern to '*' like Unix find and founder-gtm includes human no-em-dash copy rule", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8f-find-default-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await writeFile(join(root, ".gitignore"), "secret.env\n");
  await writeFile(join(root, "index.ts"), "export const ok = true;\n");
  await writeFile(join(root, "secret.env"), "KEY=1\n");

  const pi = makePi();
  codeweaveExtension(pi);
  const findTool = pi.tool("find");
  const ctx = makeCtx(root, { sessionId: "stage8f-find" });

  // find({}) behaves like Unix `find .`
  const bare = await findTool.execute("f-bare", {}, undefined, undefined, ctx);
  assert.equal(bare.structuredContent.status, "success");
  assert.ok(bare.structuredContent.entries.some(e => e.includes("index.ts")));

  // find({ visibility: "all", sort: "path" }) omits pattern/patterns and returns real files including gitignored ones
  const all = await findTool.execute("f-all", { visibility: "all", sort: "path" }, undefined, undefined, ctx);
  assert.equal(all.structuredContent.status, "success");
  assert.ok(all.structuredContent.entries.some(e => e.includes("index.ts")));
  assert.ok(all.structuredContent.entries.some(e => e.includes("secret.env")));

  // founder-gtm skill contains the human no-em-dash copy rule
  const skillText = await readFile(fileURLToPath(new URL("../../../skills/founder-gtm/SKILL.md", import.meta.url)), "utf8");
  assert.match(skillText, /no em-dash/i);
});
