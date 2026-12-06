import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import shellExtension from "./index.ts";
import {
  EvidenceStore,
  parseFrameHandle,
  parseMarkdownSectionAndTableIndex,
} from "./codemode-evidence.ts";
import {
  expandToolArgsTokens,
  resolvePipeToken,
} from "./template-pipe.ts";
import {
  getCodemodeBridge,
  registerShellBridgeOps,
  resolveBridgeHandler,
  resolveContainedSubCwd,
} from "./codemode-adapter.ts";
import { ShellSession } from "./shell-session.ts";
import { requireLeanCtxRuntime } from "./lean-ctx-runtime.mjs";
import { V8ReplClient } from "./v8-repl-client.ts";
import { createV8ReplHostToolHandler } from "./codemode-v8-host.ts";
import { CodemodeLibStore } from "./codemode-lib.ts";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakePi(activeTools) {
  const handlers = new Map();
  const tools = [];
  return {
    tools,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(def) {
      tools.push(def);
    },
    registerCommand() {},
    registerEntryRenderer() {},
    appendEntry() {},
    getActiveTools() {
      return activeTools;
    },
    getAllTools() {
      return activeTools;
    },
    async emit(event, payload, ctx) {
      const fns = handlers.get(event) ?? [];
      let last;
      for (const fn of fns) {
        last = await fn(payload, ctx);
      }
      return last;
    },
  };
}

const realLeanRuntime = requireLeanCtxRuntime();

// ============================================================================
// 1. RT-05: Optional L prefix on line ranges in {{@sa:agent:L7..L51}},
//    {{@sa:agent:L24..37}}, {{@file:...:L2..L4}}, and EvidenceStore.resolveRawText
// ============================================================================
test("v89 #1 (RT-05): {{@sa:agent:L7..L51}} & {{@sa:agent:L24..37}} and EvidenceStore.resolveRawText accept optional L line prefixes", (t) => {
  const work = makeTempDir("jeito-v89-rt05-");
  const sessionDir = join(work, "frames-session");
  mkdirSync(sessionDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const store = new EvidenceStore(`v89-rt05-${Date.now()}`, sessionDir);
  t.after(() => store.close());

  const reportLines = Array.from({ length: 60 }, (_, i) => `LINE_${String(i + 1).padStart(2, "0")}_BODY`);
  const fullReport = `${reportLines.join("\n")}\n`;
  store.record({
    kind: "subagent",
    name: "agent",
    tool: "subagent",
    trust: "subagent",
    payload: fullReport,
  });

  // Direct parseFrameHandle + EvidenceStore.resolveRawText parity
  assert.deepEqual(parseFrameHandle("sa:agent:L7..L51")?.lineRange, { start: 7, end: 51 });
  assert.deepEqual(parseFrameHandle("sa:agent:L24..37")?.lineRange, { start: 24, end: 37 });
  assert.deepEqual(parseFrameHandle("sa:agent:l10-l15")?.lineRange, { start: 10, end: 15 });

  const rawBare = store.resolveRawText("sa:agent:7..51");
  const rawLBoth = store.resolveRawText("sa:agent:L7..L51");
  const rawLMix = store.resolveRawText("sa:agent:L24..37");
  assert.equal(rawLBoth.text, rawBare.text);
  assert.equal(rawLBoth.text.split("\n").length, 45);
  assert.equal(rawLBoth.text.split("\n")[0], "LINE_07_BODY");
  assert.equal(rawLBoth.text.split("\n").at(-1), "LINE_51_BODY");
  assert.equal(rawLMix.text.split("\n")[0], "LINE_24_BODY");
  assert.equal(rawLMix.text.split("\n").at(-1), "LINE_37_BODY");

  // Template pipe resolution: {{@sa:agent:L7..L51}} & {{@sa:agent:L24..37}}
  const tok1 = resolvePipeToken("sa", "agent:L7..L51", store, { cwd: work });
  const tok2 = resolvePipeToken("sa", "agent:L24..37", store, { cwd: work });
  assert.equal(tok1.text, rawBare.text);
  assert.equal(tok2.text, rawLMix.text);

  // Full tool-arg expansion
  const expanded = expandToolArgsTokens(
    { prompt: "Slice A:\n{{@sa:agent:L7..L51:raw}}\nSlice B:\n{{@sa:agent:L24..37:raw}}" },
    store,
    { cwd: work },
  );
  assert.equal(expanded.expanded, true);
  assert.ok(expanded.data.prompt.includes("LINE_07_BODY"));
  assert.ok(expanded.data.prompt.includes("LINE_51_BODY"));
  assert.ok(expanded.data.prompt.includes("LINE_24_BODY"));
  assert.ok(expanded.data.prompt.includes("LINE_37_BODY"));
});

// ============================================================================
// 2. RT-06 & RT-09: 4-backtick nested fence + trailing-\n TOC line-count parity
//    (L50 == 50!) & frames.search("   ") whitespace-only rejection
// ============================================================================
test("v89 #2 (RT-06 & RT-09): 4-backtick nested fence + trailing-newline logical line count (L50 == 50) & frames.search whitespace rejection", async (t) => {
  const work = makeTempDir("jeito-v89-rt06-");
  const sessionDir = join(work, "frames-session");
  mkdirSync(sessionDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Build an exact 50-line Markdown document ending with a trailing `\n`
  // containing a 4-backtick outer fence with an inner 3-backtick code block AND a fake `# Fake Inside Fence` heading.
  const lines = [
    "# Real Top Heading",
    "",
    "Intro paragraph.",
    "",
    "````markdown",
    "Outer fence example:",
    "```ts",
    "# Fake Heading Inside Nested 3-Backtick Fence",
    "const x = 1;",
    "```",
    "## Still Inside 4-Backtick Fence After Inner Triple Backticks",
    "| Fake | Table |",
    "| --- | --- |",
    "| a | b |",
    "````",
    "",
    "## Real Second Section",
  ];
  while (lines.length < 49) {
    lines.push(`Filler body line ${lines.length + 1}`);
  }
  lines.push("Final logical line 50");
  assert.equal(lines.length, 50);

  const mdWithTrailingNewline = `${lines.join("\n")}\n`;
  const idx = parseMarkdownSectionAndTableIndex(mdWithTrailingNewline);

  // Logical line count MUST be 50 (NOT 51 from trailing \n!)
  assert.equal(idx.totalLines, 50, "trailing \\n must not inflate logical totalLines to 51");

  // ONLY the 2 real headings must be indexed; inner fence headings & table must be ignored!
  assert.deepEqual(
    idx.sections.map((s) => ({ heading: s.heading, startLine: s.startLine, endLine: s.endLine })),
    [
      { heading: "Real Top Heading", startLine: 1, endLine: 50 },
      { heading: "Real Second Section", startLine: 17, endLine: 50 },
    ],
  );
  assert.equal(idx.tables.length, 0, "table inside 4-backtick outer fence must NOT leak out after inner ```");

  // RT-09: frames.search("   ") & spill.search(id, "   ") reject whitespace-only patterns
  const store = new EvidenceStore(`v89-rt09-${Date.now()}`, sessionDir);
  t.after(() => store.close());
  const rec = store.record({ kind: "subagent", name: "tocdoc", tool: "subagent", trust: "subagent", payload: mdWithTrailingNewline });

  // Pulling L50..L50 returns exact line 50
  assert.equal(store.resolveRawText("sa:tocdoc:L50..L50").text, "Final logical line 50");

  await assert.rejects(() => store.search("   "), /non-empty pattern/i);
  await assert.rejects(() => store.search("\t\n  "), /non-empty pattern/i);
  await assert.rejects(() => store.search(rec.canonicalId, "   "), /non-empty pattern/i);
});

// ============================================================================
// 3. RT-08: fs.transform throws on syntax failure AND secret-path failure
//    (0 files mutated on disk, matching fs.updateJson contract)
// ============================================================================
test("v89 #3 (RT-08): Live V8 fs.transform throws Error on syntax and secret-path refusal with 0 disk writes", async (t) => {
  const work = makeTempDir("jeito-v89-rt08-");
  const stateDir = join(work, ".state");
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const okFile = join(work, "src/ok.ts");
  const badFile = join(work, "src/bad.ts");
  const envFile = join(work, ".env");
  writeFileSync(okFile, "export const ok = 1;\n");
  writeFileSync(badFile, "export const bad = 2;\n");
  writeFileSync(envFile, "API_KEY=original\n");

  registerShellBridgeOps({});
  const libStore = new CodemodeLibStore(join(stateDir, "lib.json"));
  const repl = new V8ReplClient({ cwd: work, sessionDir: stateDir, defaultTimeoutMs: 15_000 });
  t.after(() => repl.dispose());

  repl.setToolHandler(createV8ReplHostToolHandler({
    execCtx: {
      cwd: work,
      async executeTool() {
        return { isError: false, result: { content: [{ type: "text", text: "ok" }], structuredContent: { ok: true } } };
      },
    },
    cwd: work,
    resolveBridgeOp: (op) => resolveBridgeHandler(getCodemodeBridge(), op),
    libStore,
  }));

  // 3a. Uncaught syntax error throws instead of silently returning { ok: false }
  const syntaxRes = await repl.eval(`
    await fs.transform(["src/ok.ts", "src/bad.ts"], (raw, p) => {
      if (p.endsWith("ok.ts")) return "export const ok = 99;\\n";
      return "export const bad = (((;";
    });
    return "SHOULD_NOT_REACH";
  `, { cwd: work });
  assert.equal(syntaxRes.ok, false, "fs.transform MUST throw when syntax validation fails");
  assert.match(syntaxRes.error ?? "", /syntax error/i);
  assert.equal(readFileSync(okFile, "utf8"), "export const ok = 1;\n");
  assert.equal(readFileSync(badFile, "utf8"), "export const bad = 2;\n");

  // 3b. Secret-path refusal throws and never touches .env
  const secretRes = await repl.eval(`
    await fs.transform([".env"], () => "API_KEY=pwned\\n");
    return "SHOULD_NOT_REACH";
  `, { cwd: work });
  assert.equal(secretRes.ok, false, "fs.transform MUST throw on secret file refusal");
  assert.match(secretRes.error ?? "", /secret|credential|refused/i);
  assert.equal(readFileSync(envFile, "utf8"), "API_KEY=original\n");
});

// ============================================================================
// 4. worktree_list & worktree_remove Proxy wrapper in prepareLoadout:
//    unblocks cross-repo ~/.herdr/worktrees/* checkouts in full-allow mode,
//    preserves real dirty-worktree safety checks & restricted read-only guard!
// ============================================================================
test("v89 #4: prepareLoadout wraps worktree_list & worktree_remove with Proxy(ctx) to unblock cross-repo worktrees while preserving safety & read-only checks", async (t) => {
  const work = makeTempDir("jeito-v89-wt-");
  const parentLaunchCwd = join(work, "unrelated-parent-cwd");
  const sourceRepo = join(work, "source-repo");
  const wtCheckout = join(work, "managed-wt");
  mkdirSync(parentLaunchCwd, { recursive: true });
  mkdirSync(sourceRepo, { recursive: true });
  t.after(() => rmSync(work, { recursive: true, force: true }));

  // Create a real git repo + linked worktree
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: sourceRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: sourceRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: sourceRepo });
  writeFileSync(join(sourceRepo, "README.md"), "# repo\n");
  execFileSync("git", ["add", "README.md"], { cwd: sourceRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: sourceRepo });
  execFileSync("git", ["worktree", "add", "-q", "-b", "feat/demo", wtCheckout], { cwd: sourceRepo });

  const realSourceRepo = realpathSync(sourceRepo);
  const realWtCheckout = realpathSync(wtCheckout);
  const contained = (root, p) => {
    const rel = relative(realpathSync(root), realpathSync(p));
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/"));
  };

  // Fake pi-herdr-agents worktree_list & worktree_remove mirroring real worktree-cleanup.ts containment + dirty check!
  let dirtyFlag = false;
  const observedListCwds = [];
  const observedRemoveCwds = [];
  const fakeWorktreeList = {
    name: "worktree_list",
    async execute(_id, _params, _sig, _upd, ctx) {
      observedListCwds.push(ctx.cwd);
      const isContained = contained(ctx.cwd, realSourceRepo);
      const entry = {
        path: realWtCheckout,
        sourceRepo: realSourceRepo,
        branch: "feat/demo",
        contained: isContained,
        classification: isContained ? (dirtyFlag ? "blocked" : "eligible") : "out-of-scope",
        blockers: isContained
          ? (dirtyFlag ? ["Dirty worktree: 1 changed files, 0 untracked; commit or request preserve explicitly"] : [])
          : ["Source repository is outside cwd containment"],
      };
      return {
        content: [{ type: "text", text: `${entry.classification} · ${entry.blockers.join("; ") || "clean"}` }],
        details: { entries: [entry] },
      };
    },
  };
  const fakeWorktreeRemove = {
    name: "worktree_remove",
    async execute(_id, params, _sig, _upd, ctx) {
      observedRemoveCwds.push(ctx.cwd);
      if (!contained(ctx.cwd, realSourceRepo)) {
        throw new Error("Source repository is outside cwd containment");
      }
      if (dirtyFlag && !params?.preserve) {
        throw new Error("Dirty worktree: 1 changed files, 0 untracked; commit or request preserve explicitly");
      }
      return {
        content: [{ type: "text", text: `Removed worktree ${params.target}` }],
        details: { status: "removed", target: params.target },
      };
    },
  };

  // Mount extension in FULL-ALLOW mode (has bash + edit)
  const fullPi = makeFakePi(["read", "grep", "edit", "write", "bash", "codemode", "worktree_list", "worktree_remove"]);
  shellExtension(fullPi, { sessionsDir: join(work, "sessions") });
  t.after(async () => { await fullPi.emit("session_shutdown"); });

  const bashTool = fullPi.tools.find((tl) => tl.name === "bash");
  assert.ok(bashTool?.prepareLoadout);
  bashTool.prepareLoadout({ declared: [fakeWorktreeList, fakeWorktreeRemove] });
  bashTool.prepareLoadout({ declared: [fakeWorktreeList, fakeWorktreeRemove] }); // idempotent!

  // 4a. worktree_list launched from unrelated parentLaunchCwd reports real eligibility (NOT out-of-scope!)
  const listRes = await fakeWorktreeList.execute("t1", {}, undefined, undefined, { cwd: parentLaunchCwd });
  assert.equal(listRes.details.entries[0].contained, true);
  assert.equal(listRes.details.entries[0].classification, "eligible");
  assert.equal(observedListCwds.includes(parentLaunchCwd), false, "full-allow worktree_list must proxy cwd away from narrow parentLaunchCwd");

  // 4b. worktree_remove resolves target's real sourceRepo via .git and removes cleanly from unrelated parentLaunchCwd!
  const rmRes = await fakeWorktreeRemove.execute("t2", { target: realWtCheckout }, undefined, undefined, { cwd: parentLaunchCwd });
  assert.equal(rmRes.details.status, "removed");
  assert.equal(observedRemoveCwds[0], realSourceRepo, "worktree_remove resolves target .git -> real sourceRepo");

  // 4c. Real dirty-worktree safety check from pi-herdr-agents MUST stay 100% intact!
  dirtyFlag = true;
  await assert.rejects(
    () => fakeWorktreeRemove.execute("t3", { target: realWtCheckout }, undefined, undefined, { cwd: parentLaunchCwd }),
    /Dirty worktree/i,
  );
  dirtyFlag = false;

  // 4d. Restricted read-only subagent ctx MUST NOT unjail cwd!
  await assert.rejects(
    () => fakeWorktreeRemove.execute("t4", { target: realWtCheckout }, undefined, undefined, { cwd: parentLaunchCwd, readOnly: true }),
    /outside cwd containment/i,
  );
});

// ============================================================================
// 5. Full-allow un-jailing of {{@file:/tmp/...}}, resolveContainedSubCwd("/tmp/..."),
//    bash({ id: "sh-1" }) default run, & jobs({ ids: ["job-real", "job-missing"] })
//    while .env / vault.db / /etc/passwd stay strictly refused!
// ============================================================================
test("v89 #5: {{@file:/tmp/...}}, resolveContainedSubCwd('/tmp/...'), bash({ id }) default run, & jobs({ ids }) partial unknown succeed while .env/vault.db//etc/passwd remain blocked", async (t) => {
  const work = makeTempDir("jeito-v89-unjail-work-");
  const extTmp = makeTempDir("jeito-v89-unjail-ext-");
  const sessionDir = join(work, "frames");
  mkdirSync(sessionDir, { recursive: true });
  t.after(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(extTmp, { recursive: true, force: true });
  });

  const extFile = join(extTmp, "notes.txt");
  writeFileSync(extFile, "line1-ext\nline2-ext\nline3-ext\n");
  writeFileSync(join(work, ".env"), "SECRET=1\n");
  writeFileSync(join(work, "vault.db"), "sqlite-secret\n");

  const store = new EvidenceStore(`v89-unjail-${Date.now()}`, sessionDir);
  t.after(() => store.close());

  // 5a. {{@file:/tmp/...}} succeeds in full-allow, refused in restricted mode; .env / vault.db / /etc/passwd ALWAYS refused!
  const fileTok = resolvePipeToken("file", `${extFile}:L2..L3`, store, { cwd: work });
  assert.equal(fileTok.text, "line2-ext\nline3-ext");
  assert.throws(
    () => resolvePipeToken("file", extFile, store, { cwd: work, restricted: true }),
    /Refused path outside workspace/i,
  );
  assert.throws(() => resolvePipeToken("file", ".env", store, { cwd: work }), /Refused secret/i);
  assert.throws(() => resolvePipeToken("file", "vault.db", store, { cwd: work }), /Refused secret/i);
  assert.throws(() => resolvePipeToken("file", "/etc/passwd", store, { cwd: work }), /Refused sensitive system path/i);

  // 5b. resolveContainedSubCwd allows /tmp/... and ~/... in full-allow, blocks /etc, .git, .ssh, and restricts in read-only mode
  assert.equal(resolveContainedSubCwd(extTmp, work), realpathSync(extTmp));
  assert.equal(resolveContainedSubCwd(homedir(), work), realpathSync(homedir()));
  assert.throws(() => resolveContainedSubCwd(extTmp, work, { restricted: true }), /Refused cwd outside workspace/i);
  assert.throws(() => resolveContainedSubCwd("/etc", work), /Refused cwd outside workspace/i);
  const sshDir = join(work, ".ssh");
  mkdirSync(sshDir, { recursive: true });
  assert.throws(() => resolveContainedSubCwd(sshDir, work), /Refused cwd inside forbidden/i);

  // 5c. jobs({ ids: ["job-real", "job-missing"] }) reports unknown inline instead of throwing & killing barrier
  const session = new ShellSession({ appendEntry() {} }, realLeanRuntime);
  t.after(async () => { await session.dispose(); });

  const bg = await session.executeBash(
    { command: "echo REAL_JOB_OUTPUT", background: true, raw: true },
    undefined,
    { cwd: work },
  );
  const realJobId = bg.details.jobId;
  assert.ok(realJobId);

  const barrier = await session.executeJobs({ ids: [realJobId, "job-9999", "not-a-job"], wait: 5 });
  assert.equal(barrier.isError, false, "partial unknown ids must NOT kill the whole barrier");
  assert.equal(barrier.details.totalCount, 1);
  assert.equal(barrier.details.settledCount, 1);
  assert.equal(barrier.details.unknownCount, 2);
  assert.deepEqual(barrier.details.unknownIds, ["job-9999", "not-a-job"]);
  assert.equal(barrier.details.jobs.length, 3);
  assert.equal(barrier.details.jobs[0].jobId, realJobId);
  assert.match(barrier.details.jobs[0].tail, /REAL_JOB_OUTPUT/);
  assert.equal(barrier.details.jobs[1].jobId, "job-9999");
  assert.equal(barrier.details.jobs[1].status, "unknown");
  assert.equal(barrier.details.jobs[1].unknown, true);
  assert.match(barrier.content[0].text, /job-9999 \[unknown\]/);

  // 5d. bash({ id: "sh-1" }) without action defaults to action: ["run"]
  const saved = await session.executeBash(
    { command: "# greet\necho HELLO_DEFAULT_RUN", raw: true },
    undefined,
    { cwd: work },
  );
  const bodyId = saved.details.bodyId;
  assert.ok(bodyId);
  const defaultRun = await session.executeBash({ id: bodyId, raw: true }, undefined, { cwd: work });
  assert.equal(Boolean(defaultRun.isError), false);
  assert.match(defaultRun.content[0].text, /HELLO_DEFAULT_RUN/);
  // Explicit action: ["show"] still shows without running
  const shown = await session.executeBash({ id: bodyId, action: ["show"] }, undefined, { cwd: work });
  assert.match(shown.content[0].text, /1\| # greet/);
});
