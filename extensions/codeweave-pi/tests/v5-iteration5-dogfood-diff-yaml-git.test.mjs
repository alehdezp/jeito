import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import jeitoCodeweavePiExtension from "../index.ts";
import { DIFF_OUTPUT_SCHEMA, LS_OUTPUT_SCHEMA } from "../src/core/structured-output.ts";
import { graphBridge } from "../src/core/graph-primitives.ts";
import {
  CODEMODE_PRELUDE,
  createCodemodeAdapter,
  getCodemodeBridge,
  registerShellBridgeOps,
} from "../../shell/codemode-adapter.ts";
import { CARDS_HEADER, CARDS_TEXTBOOK } from "../../shell/codemode-textbook.ts";

function makePi() {
  const tools = new Map();
  const events = new Map();
  return {
    registerTool(tool) {
      tools.set(tool.name, { ...tool, sourceInfo: { source: "v5-iter5-test" } });
    },
    on(name, handler) {
      const list = events.get(name) ?? [];
      list.push(handler);
      events.set(name, list);
    },
    getActiveTools() { return [...tools.keys()]; },
    getAllTools() { return [...tools.values()]; },
    setActiveTools() {},
    tool(name) {
      const tool = tools.get(name);
      assert.ok(tool, `missing tool ${name}`);
      return tool;
    },
  };
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Iter5 Tester",
      GIT_AUTHOR_EMAIL: "iter5@example.com",
      GIT_COMMITTER_NAME: "Iter5 Tester",
      GIT_COMMITTER_EMAIL: "iter5@example.com",
    },
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  return res.stdout;
}

function initRepo(root) {
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Iter5 Tester");
  git(root, "config", "user.email", "iter5@example.com");
}
async function runPreludeScript(userCode, toolsObj) {
  const sandbox = vm.createContext({ tools: toolsObj, console });
  return await vm.runInContext(
    `(async () => {\n${CODEMODE_PRELUDE}\n${userCode}\n})();`,
    sandbox,
  );
}

// ---------------------------------------------------------------------------
// 1A. Bug 1A: billion-context [ACP guardrail] dropping structuredContent
// ---------------------------------------------------------------------------
test("Bug 1A: CODEMODE_PRELUDE restores structuredContent on >32KB :full read when external hook drops it", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter5-bug1a-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));

  const bigLines = [];
  for (let i = 1; i <= 700; i++) {
    bigLines.push(`export const line_${i} = "${"x".repeat(60)}_${i}";`);
  }
  await writeFile(join(root, "big-module.ts"), bigLines.join("\n") + "\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const readTool = pi.tool("read");

  // Simulate billion-context's tool_result hook capping content at 48.8KB and wiping structuredContent
  const simulateGuardrailRead = async (args) => {
    const res = await readTool.execute("cm-read-big", args, undefined, undefined, { cwd: root });
    assert.ok(res.structuredContent?.hash, "read tool itself minted hash");
    const rawText = res.content[0].text;
    const capped = rawText.slice(0, 34_000) + "\n\n[ACP guardrail: output capped at 48.8KB (~12KB dropped).]";
    // Hook dropped structuredContent -> Pi's toScriptValue returns bare string!
    return capped;
  };

  // Path A: with __jeito_rt bridge active -> restores exact cached structuredContent with updated .text and complete:false
  const withBridge = await runPreludeScript(
    `const r = await tools.read({ path: "big-module.ts:full" });
     return { type: typeof r, ok: r.ok, path: r.path, hash: r.hash, complete: r.complete, head: r.text.slice(0, 40), hasGuardrail: r.text.includes("[ACP guardrail:") };`,
    {
      read: simulateGuardrailRead,
      __jeito_rt: async ({ op, args }) => bridge.get(op)(args, { cwd: root }),
    },
  );
  assert.equal(withBridge.type, "object");
  assert.equal(withBridge.ok, true);
  assert.equal(withBridge.path, "big-module.ts");
  assert.match(withBridge.hash, /^[0-9A-F]{8}$/);
  assert.equal(withBridge.complete, false, "guardrail-capped output must mark complete:false");
  assert.equal(withBridge.hasGuardrail, true);
  assert.ok(withBridge.head.startsWith("[big-module.ts#"));

  // Path B: without __jeito_rt bridge -> pure-JS [path#HASH] reconstruction still returns structured object
  const withoutBridge = await runPreludeScript(
    `const r = await tools.read({ path: "big-module.ts:full" });
     return { type: typeof r, ok: r.ok, exists: r.exists, path: r.path, hash: r.hash, complete: r.complete, textLen: r.text.length };`,
    {
      read: simulateGuardrailRead,
    },
  );
  assert.equal(withoutBridge.type, "object");
  assert.equal(withoutBridge.ok, true);
  assert.equal(withoutBridge.exists, true);
  assert.equal(withoutBridge.path, "big-module.ts");
  assert.match(withoutBridge.hash, /^[0-9A-F]{8}$/);
  assert.equal(withoutBridge.complete, false);
  assert.ok(withoutBridge.textLen > 30_000);

  // Zero newlines in CODEMODE_PRELUDE preserves 1:1 cm-N line parity
  assert.equal(CODEMODE_PRELUDE.includes("\n"), false, "CODEMODE_PRELUDE must have zero newlines");

  // Path C: tools.refs restoration via __jeito_rt when external hook drops structuredContent
  const refsTool = pi.tool("refs");
  const refsRestored = await runPreludeScript(
    `const r = await tools.refs({ target: "big-module.ts" });
     return { type: typeof r, ok: r.ok, target: r.target, complete: r.complete };`,
    {
      refs: async (args) => {
        const res = await refsTool.execute("cm-refs-big", args, undefined, undefined, { cwd: root });
        return res.content[0].text + "\n\n[ACP guardrail: output capped at 48.8KB]";
      },
      __jeito_rt: async ({ op, args }) => bridge.get(op)(args, { cwd: root }),
    },
  );
  assert.equal(refsRestored.type, "object");
  assert.equal(refsRestored.ok, true);
  assert.equal(refsRestored.target, "big-module.ts");
  assert.equal(refsRestored.complete, false);
});

// ---------------------------------------------------------------------------
// 1B. Bug 1B: refs / graph.* cross-worktree absolute path handling
// ---------------------------------------------------------------------------
test("Bug 1B: refs and graph.bridge resolve cross-worktree absolute paths to repo-relative paths and real callers", async (t) => {
  const worktreeA = await realpath(await mkdtemp(join(tmpdir(), "v5-iter5-wtA-")));
  const worktreeB = await realpath(await mkdtemp(join(tmpdir(), "v5-iter5-wtB-")));
  t.after(() => rm(worktreeA, { recursive: true, force: true }));
  t.after(() => rm(worktreeB, { recursive: true, force: true }));

  await mkdir(join(worktreeA, ".git"));
  await writeFile(join(worktreeA, "index.ts"), "// unrelated repo A\n");

  await mkdir(join(worktreeB, ".git"));
  await mkdir(join(worktreeB, "extensions/pkg/src/core"), { recursive: true });
  await mkdir(join(worktreeB, "extensions/pkg/src/tools"), { recursive: true });
  await mkdir(join(worktreeB, "extensions/pkg/docs"), { recursive: true });

  await writeFile(
    join(worktreeB, "extensions/pkg/src/core/harness-result.ts"),
    "export function harnessEnvelope(x: string) { return x; }\n",
  );
  await writeFile(
    join(worktreeB, "extensions/pkg/src/tools/diff.ts"),
    'import { harnessEnvelope } from "../core/harness-result.ts";\nexport function registerDiffTool() { return harnessEnvelope("ok"); }\n',
  );
  await writeFile(
    join(worktreeB, "extensions/pkg/index.ts"),
    'import { registerDiffTool } from "./src/tools/diff.ts";\nexport function boot() { return registerDiffTool(); }\n',
  );
  await writeFile(
    join(worktreeB, "extensions/pkg/docs/tool-operating-reference.md"),
    "---\ntitle: Tool Reference\ncode:\n  - extensions/pkg/src/tools/diff.ts\n---\n# Tools\n\n`diff.ts` handles diffs.\n",
  );

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const refsTool = pi.tool("refs");

  const absTarget = join(worktreeB, "extensions/pkg/src/tools/diff.ts");
  const res = await refsTool.execute("test-refs-cross-wt", { target: absTarget }, undefined, undefined, { cwd: worktreeA });
  const sc = res.structuredContent;
  assert.equal(sc.ok, true);

  // Imports must be repo-relative inside worktreeB, never bare basename "harness-result.ts"
  assert.ok(sc.imports.items.some(it => it.path === "extensions/pkg/src/core/harness-result.ts"),
    `expected repo-relative import path, got: ${JSON.stringify(sc.imports.items)}`);
  assert.ok(sc.imports.items.every(it => it.path.includes("/")),
    `imports must not degrade to bare basename: ${JSON.stringify(sc.imports.items)}`);

  // Callers must find extensions/pkg/index.ts (not empty [])
  assert.ok(sc.callers.items.length > 0, "cross-worktree callers must not be empty");
  assert.ok(sc.callers.items.some(it => it.path === "extensions/pkg/index.ts"),
    `expected extensions/pkg/index.ts in callers, got: ${JSON.stringify(sc.callers.items)}`);

  // Docs must be repo-relative inside worktreeB, never bare basename "tool-operating-reference.md"
  assert.ok(sc.docs.items.some(it => it.path === "extensions/pkg/docs/tool-operating-reference.md"),
    `expected repo-relative doc path, got: ${JSON.stringify(sc.docs.items)}`);

  // Bridge across worktreeB endpoints from worktreeA cwd
  const bridge = await graphBridge(
    join(worktreeB, "extensions/pkg/index.ts"),
    join(worktreeB, "extensions/pkg/src/core/harness-result.ts"),
    { cwd: worktreeA },
  );
  assert.equal(bridge.ok, true);
  assert.ok(bridge.paths.length > 0, "cross-worktree bridge must find path");
  assert.ok(bridge.paths[0].nodes.every(n => n.path.includes("/")),
    `bridge nodes must be repo-relative: ${JSON.stringify(bridge.paths[0].nodes)}`);
});

// ---------------------------------------------------------------------------
// 2. Rescue & Upgrade diff (live zero-disk impact + DIFF_OUTPUT_SCHEMA fields)
// ---------------------------------------------------------------------------
test("diff impact/review returns live zero-disk impact on unindexed git repo and populates files/symbols/impact", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter5-diff-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  initRepo(root);

  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  await mkdir(join(root, "docs/decisions"), { recursive: true });

  await writeFile(join(root, "src/pricing.ts"), "export function computePrice(n: number) {\n  return n * 10;\n}\n");
  await writeFile(join(root, "src/checkout.ts"), 'import { computePrice } from "./pricing.ts";\nexport function total(n: number) { return computePrice(n); }\n');
  await writeFile(join(root, "tests/pricing.test.ts"), 'import { computePrice } from "../src/pricing.ts";\nconsole.log(computePrice(2));\n');
  await writeFile(join(root, "docs/decisions/pricing-adr.md"), "---\ntitle: Pricing ADR\ncode:\n  - src/pricing.ts\n---\n# Pricing\nUses `computePrice`.\n");

  git(root, "add", ".");
  git(root, "commit", "-m", "initial commit");

  // Modify src/pricing.ts in working tree (no SQLite index exists!)
  await writeFile(join(root, "src/pricing.ts"), "export function computePrice(n: number) {\n  return n * 12;\n}\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");

  // Impact view: live zero-disk impact + typed structuredContent.impact & files
  const impactRes = await diffTool.execute("test-diff-impact", { root, view: "impact" }, undefined, undefined, { cwd: root });
  const impactText = impactRes.content[0].text;
  assert.match(impactText, /Live zero-disk impact \(AST \+ import\/doc\/FFI graph; bounded\):/);
  assert.match(impactText, /src\/checkout\.ts/);
  assert.match(impactText, /tests\/pricing\.test\.ts/);
  assert.match(impactText, /docs\/decisions\/pricing-adr\.md/);
  assert.ok(impactRes.structuredContent.impact, "impact structuredContent must include impact object");
  assert.ok(impactRes.structuredContent.impact.importers.includes("src/checkout.ts"));
  assert.ok(impactRes.structuredContent.impact.tests.includes("tests/pricing.test.ts"));
  assert.ok(impactRes.structuredContent.impact.docs.includes("docs/decisions/pricing-adr.md"));
  assert.ok(Array.isArray(impactRes.structuredContent.files));
  assert.equal(impactRes.structuredContent.files[0].path, "src/pricing.ts");

  // Review view: paired changes + live zero-disk impact + typed structuredContent
  const reviewRes = await diffTool.execute("test-diff-review", { root, view: "review" }, undefined, undefined, { cwd: root });
  const reviewText = reviewRes.content[0].text;
  assert.match(reviewText, /Diff review/);
  assert.match(reviewText, /Live zero-disk impact \(AST \+ import\/doc\/FFI graph; bounded\):/);
  assert.ok(reviewRes.structuredContent.impact.importers.includes("src/checkout.ts"));
  assert.ok(Array.isArray(reviewRes.structuredContent.files));

  // Summary view: numeric added/deleted in structuredContent.files
  const summaryRes = await diffTool.execute("test-diff-summary", { root, view: "summary" }, undefined, undefined, { cwd: root });
  assert.ok(Array.isArray(summaryRes.structuredContent.files));
  const pricingFile = summaryRes.structuredContent.files.find(f => f.path === "src/pricing.ts");
  assert.ok(pricingFile);
  assert.equal(pricingFile.added, 1);
  assert.equal(pricingFile.deleted, 1);

  // Verify DIFF_OUTPUT_SCHEMA & LS_OUTPUT_SCHEMA stay flat/lean
  assert.equal(DIFF_OUTPUT_SCHEMA.additionalProperties, false);
  assert.equal(DIFF_OUTPUT_SCHEMA.properties.impact.additionalProperties, false);
  assert.equal(LS_OUTPUT_SCHEMA.properties.items.items.properties.purpose.type, "string");
});

// ---------------------------------------------------------------------------
// 3. Smart domain & jeito YAML frontmatter + ls room-level doc preview
// ---------------------------------------------------------------------------
test("Smart YAML frontmatter preserves oversized operational LENS.md governance, suppresses noise-only YAML, and surfaces ls previews", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter5-yaml-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));

  const lensYaml = [
    "---",
    "purpose: Brand voice, visual identity, and editorial guardrails for Acme marketing.",
    "read: whole",
    "use_when:",
    "  - Drafting landing page copy, ads, or social announcements",
    "  - Reviewing brand terminology, tone, or partner co-branding",
    "belongs_elsewhere:",
    "  pricing: marketing/pricing/PRICING.md",
    "  product_roadmap: docs/product/ROADMAP.md",
    "  legal_disclaimers: docs/legal/TERMS.md",
    "  press_kit: marketing/press/KIT.md",
    "changing_this_file:",
    "  needs_owner:",
    "    - Core positioning shifts or tagline changes",
    "    - Visual palette or logo usage rule revisions",
    "  safe:",
    "    - Adding approved example phrasing",
    "honest_state:",
    "  settled:",
    "    - Primary Spanish/English bilingual positioning",
    "  in_progress:",
    "    - Tone guidelines for B2B partner outreach emails",
    "    - Landing page headline hierarchy experiment",
    "  untested:",
    "    - Tone adaptation for TikTok short-form scripts",
    `notes: "${"Operational background context. ".repeat(35)}"`,
    "---",
    "# Brand Lens",
    "",
    "## Tone",
    "Write clearly, directly, and without travel clichés.",
    "",
    "## Visuals",
    "Use high-contrast photography.",
    "",
  ].join("\n");
  assert.ok(Buffer.byteLength(lensYaml.split("# Brand Lens")[0], "utf8") > 1200, "LENS.md YAML must exceed 1,200B budget");
  await writeFile(join(root, "LENS.md"), lensYaml);

  // Noise-only YAML (only dates/tags/author/audience)
  await writeFile(
    join(root, "noise-only.md"),
    [
      "---",
      "created: 2026-01-01",
      "updated: 2026-10-01",
      "tags: [misc, notes]",
      "author: someone",
      "audience: internal",
      "---",
      "# Notes",
      "",
      "## Details",
      "Just body content.",
      "",
    ].join("\n"),
  );

  await writeFile(
    join(root, "legacy-billing.md"),
    "---\nstatus: historical\nowns: Superseded v1 billing rules\n---\n# Legacy Billing\nOld rules.\n",
  );
  await writeFile(join(root, "plain.md"), "# Plain Doc\nNo frontmatter here.\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tool("read");
  const lsTool = pi.tool("ls");

  // 1. Partial section read on >1,200B LENS.md preserves crisp <=600-char operational governance summary
  const firstRead = await readTool.execute("test-lens-1", { path: "LENS.md::brand-lens/tone#2" }, undefined, undefined, { cwd: root });
  const firstText = firstRead.content[0].text;
  const summaryLine = firstText.split("\n").find(l => l.startsWith("[frontmatter summary] "));
  assert.ok(summaryLine, `expected synthesized [frontmatter summary], got:\n${firstText}`);
  assert.ok(summaryLine.length <= 600, `summary must be <=600 chars, got ${summaryLine.length}: ${summaryLine}`);
  assert.match(summaryLine, /purpose: Brand voice/);
  assert.match(summaryLine, /read: whole \(WARNING: partial slice read/);
  assert.match(summaryLine, /belongs_elsewhere:/);
  assert.match(summaryLine, /needs_owner:/);
  assert.match(summaryLine, /honest_state:.*Tone/);
  assert.doesNotMatch(firstText, /Operational background context/);

  // 2. Second section read of LENS.md does NOT re-inject frontmatter (once per session)
  const secondRead = await readTool.execute("test-lens-2", { path: "LENS.md::brand-lens/visuals#2" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(secondRead.content[0].text, /\[frontmatter summary\]/);

  // 3. Noise-only YAML is NOT injected
  const noiseRead = await readTool.execute("test-noise-1", { path: "noise-only.md::notes/details#2" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(noiseRead.content[0].text, /created:|updated:|tags:|author:|audience:/);
  assert.match(noiseRead.content[0].text, /## Details/);

  // 4. ls room-level Markdown operational previews
  const lsRes = await lsTool.execute("test-ls-preview", { path: ".", view: "list" }, undefined, undefined, { cwd: root });
  const lsText = lsRes.content[0].text;
  assert.match(lsText, /LENS\.md.*— \[read: whole\] Brand voice/);
  assert.match(lsText, /legacy-billing\.md.*— \[historical\] Superseded v1 billing rules/);
  assert.doesNotMatch(lsText, /noise-only\.md.*—/);
  assert.doesNotMatch(lsText, /plain\.md.*—/);
  const lensItem = lsRes.structuredContent.items.find(i => i.path === "LENS.md");
  const legacyItem = lsRes.structuredContent.items.find(i => i.path === "legacy-billing.md");
  const noiseItem = lsRes.structuredContent.items.find(i => i.path === "noise-only.md");
  assert.ok(lensItem?.purpose?.includes("Brand voice"));
  assert.ok(legacyItem?.purpose?.includes("[historical]"));
  assert.equal(noiseItem?.purpose, undefined);
});

// ---------------------------------------------------------------------------
// 4. Typed read-only git.* inside codemode
// ---------------------------------------------------------------------------
test("git.{status,log,show,blame} inside codemode return clean typed objects and enforce read-only guardrails", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "v5-iter5-git-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  initRepo(root);

  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/calc.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "feat: add calc");

  await writeFile(join(root, "src/calc.ts"), "export function add(a: number, b: number) {\n  return a + b;\n}\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n");
  git(root, "add", "src/calc.ts");
  git(root, "commit", "-m", "feat: add mul");

  // Create staged, modified, and untracked changes
  await writeFile(join(root, "src/staged.ts"), "export const s = 1;\n");
  git(root, "add", "src/staged.ts");
  await writeFile(join(root, "src/calc.ts"), "export function add(a: number, b: number) {\n  return a + b + 0;\n}\nexport function mul(a: number, b: number) {\n  return a * b;\n}\n");
  await writeFile(join(root, "src/untracked.ts"), "export const u = 2;\n");

  registerShellBridgeOps();
  const bridge = getCodemodeBridge();
  const toolsObj = {
    __jeito_rt: async ({ op, args }) => bridge.get(op)(args, { cwd: root }),
  };

  const out = await runPreludeScript(
    `const st = await git.status();
     const lg = await git.log({ limit: 5 });
     const sh = await git.show("HEAD", { patch: true });
     const bl = await git.blame("src/calc.ts", 1, 6);
     return { st, lg, sh, bl };`,
    toolsObj,
  );

  // git.status
  assert.equal(out.st.branch, "main");
  assert.match(out.st.head, /^[0-9a-f]{7,}$/);
  assert.equal(out.st.clean, false);
  assert.ok(out.st.staged.includes("src/staged.ts") && out.st.stagedEntries.some(x => x.path === "src/staged.ts" && x.status === "A"));
  assert.ok(out.st.modified.includes("src/calc.ts") && out.st.modifiedEntries.some(x => x.path === "src/calc.ts" && x.status === "M"));
  assert.ok(out.st.untracked.includes("src/untracked.ts"));

  // git.log
  assert.equal(out.lg.commits.length, 2);
  assert.equal(out.lg.commits[0].subject, "feat: add mul");
  assert.equal(out.lg.commits[0].author, "Iter5 Tester");
  assert.ok(out.lg.commits[0].files.includes("src/calc.ts"));
  assert.equal(out.lg.commits[1].subject, "feat: add calc");

  // git.show
  assert.equal(out.sh.sha, out.lg.commits[0].sha);
  assert.equal(out.sh.author, "Iter5 Tester");
  assert.match(out.sh.message, /feat: add mul/);
  assert.ok(out.sh.files.some(f => f.path === "src/calc.ts" && f.added === 3 && f.deleted === 0));
  assert.match(out.sh.patch, /export function mul/);

  // git.blame
  assert.ok(out.bl.lines.length >= 2);
  assert.equal(out.bl.lines[0].startLine, 1);
  assert.ok(out.bl.lines.some(l => l.summary === "feat: add calc"));
  assert.ok(out.bl.lines.some(l => l.summary === "feat: add mul"));

  // Guardrails: reject flag injection & non-read-only actions
  const badRev = await bridge.get("git_query")({ action: "show", rev: "--exec=id" }, { cwd: root });
  assert.equal(badRev.ok, false);
  const badAction = await bridge.get("git_query")({ action: "push" }, { cwd: root });
  assert.equal(badAction.ok, false);

  // reachesTools & textbook checks
  const adapter = createCodemodeAdapter({
    name: "codemode",
    description: "Run JS",
    parameters: { type: "object", properties: { code: { type: "string" } } },
    execute: async () => ({ content: [] }),
    reachesTools: () => [],
  }, {});
  assert.ok(adapter.reachesTools({ code: "return await git.log({ limit: 3 });" }).includes("__jeito_rt"));
  assert.match(CARDS_HEADER, /`git`/);
  assert.match(CARDS_TEXTBOOK, /git\.(?:status|\{status,)/);
});
