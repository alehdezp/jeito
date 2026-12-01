import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import jeitoCodeweavePiExtension from "../index.ts";
import { DOCS_ENGINE_FORMAT, extractBestSnippet } from "../src/core/docs-engine.ts";
import { clearDocsSearchCaches } from "../src/core/qmd-docs-search.ts";
import { resetGitHeadGuard, resolveGitHeadSha } from "../src/core/git-head-guard.ts";

function makePi() {
  const tools = new Map();
  const events = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, { ...tool, sourceInfo: { source: "stage8b-test" } }); },
    on(name, handler) { events.set(name, handler); },
    getActiveTools() { return []; },
    getAllTools() { return [...tools.values()]; },
    setActiveTools() {},
    tool(name) {
      const tool = tools.get(name);
      assert.ok(tool, `missing tool ${name}`);
      return tool;
    },
    event(name) { return events.get(name); },
  };
}

function git(cwd, ...args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed in ${cwd}: ${res.stderr}`);
  return res.stdout.trim();
}

async function withEnv(overrides, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("Stage 8B.1: docs_search admits .mdx/.txt, emits 3-4 line inline excerpts + snippet in structuredContent, and advertises :: selector", async (t) => {
  clearDocsSearchCaches();
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8b-docs-")));
  const stateHome = await realpath(await mkdtemp(join(tmpdir(), "stage8b-docs-state-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(stateHome, { recursive: true, force: true }));

  assert.equal(DOCS_ENGINE_FORMAT, "pi-docs-sections-v5");

  await mkdir(join(root, ".git"));
  await mkdir(join(root, "strategy"), { recursive: true });
  await mkdir(join(root, "transcripts"), { recursive: true });

  await writeFile(join(root, "strategy", "pricing.mdx"), [
    "---",
    "title: Enterprise Pricing Playbook",
    "description: Annual seat tiers and overage policy.",
    "---",
    "# Pricing Strategy",
    "",
    "## Volume Discounts",
    "",
    "Enterprise customers committing to 250 seats unlock tiered discounting.",
    "Annual billing reduces churn by 18 percent across mid-market cohorts.",
    "Quarterly true-ups apply only when active seats exceed 110 percent of baseline.",
    "Legal review is required before granting custom SLA uptime credits.",
    "",
  ].join("\n"));

  // Build a ~100-line multi-paragraph plain-text call transcript
  const transcriptLines = [];
  for (let p = 1; p <= 12; p++) {
    transcriptLines.push(`Speaker A (00:${String(p).padStart(2, "0")}:00): Routine onboarding status check paragraph ${p}.`);
    transcriptLines.push(`Speaker B (00:${String(p).padStart(2, "0")}:15): Confirming workspace provisioning and standard SSO steps.`);
    if (p === 8) {
      transcriptLines.push("Customer VP (00:08:30): Our biggest blocker is deterministic invoice reconciliation across multi-currency subsidiaries.");
      transcriptLines.push("Account Lead (00:08:45): We support automated ledger sync with immutable audit hashes for every subsidiary.");
      transcriptLines.push("Customer VP (00:09:00): That satisfies our CFO audit trail requirement immediately.");
    }
    for (let k = 0; k < 5; k++) {
      transcriptLines.push(`Notes line ${p}.${k}: general discussion item without special keywords.`);
    }
    transcriptLines.push("");
  }
  await writeFile(join(root, "transcripts", "acme-call.txt"), transcriptLines.join("\n"));

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const docsTool = pi.tool("docs_search");
  const readTool = pi.tool("read");

  // Description + promptGuidelines must fix : -> :: and advertise .mdx/.txt + inline excerpts
  assert.match(docsTool.description, /docs\/harness-doctrine\.md::navigation-harness-doctrine\/evidence-capabilities-not-routes#2/);
  assert.match(docsTool.promptGuidelines.join("\n"), /docs\/harness-doctrine\.md::navigation-harness-doctrine\/evidence-capabilities-not-routes#2/);
  assert.match(docsTool.description, /\.md\/\.mdx/);
  assert.match(docsTool.description, /\.txt/);
  assert.match(docsTool.description, /3–4 line inline excerpts/);

  // Unit check: extractBestSnippet produces 3-4 contiguous lines centered on best match
  const multiSnippet = extractBestSnippet(
    "Line one intro.\nLine two context before match.\nLine three mentions deterministic ledger reconciliation.\nLine four explains immutable audit hashes.\nLine five closes the paragraph.\nLine six later.",
    "deterministic ledger reconciliation",
  );
  const snippetLines = multiSnippet.split("\n");
  assert.ok(snippetLines.length >= 3 && snippetLines.length <= 4, `expected 3-4 snippet lines, got ${snippetLines.length}: ${multiSnippet}`);
  assert.match(multiSnippet, /deterministic ledger reconciliation/);

  await withEnv({ PI_NAV_STATE_HOME: stateHome, PI_OFFLINE: "1", OPENROUTER_API_KEY: "", PI_NAV_NO_AUTO_SETUP: undefined }, async () => {
    // 1. Search plain-text transcript (.txt)
    const txtRes = await docsTool.execute("txt-search", { query: "deterministic invoice reconciliation multi-currency subsidiaries", limit: 5 }, undefined, undefined, { cwd: root });
    const txtOut = txtRes.content[0].text;
    assert.equal(txtRes.structuredContent.ok, true);
    assert.equal(txtRes.structuredContent.status, "success");
    const txtHit = txtRes.structuredContent.hits.find(h => h.path === "transcripts/acme-call.txt");
    assert.ok(txtHit, `expected .txt hit, got: ${txtOut}`);
    assert.match(txtHit.selector, /^transcripts\/acme-call\.txt:\d+\.\.\d+$/);
    const [, sStr, eStr] = /^transcripts\/acme-call\.txt:(\d+)\.\.(\d+)$/.exec(txtHit.selector);
    const span = Number(eStr) - Number(sStr) + 1;
    assert.ok(span <= 60, `expected paragraph-chunked .txt section <= 60 lines, got ${span} (${txtHit.selector})`);
    assert.ok(txtHit.snippet && txtHit.snippet.includes("invoice reconciliation"), `expected inline snippet on hit: ${JSON.stringify(txtHit)}`);
    assert.match(txtOut, /   │ .*invoice reconciliation/);

    // Verbatim read_selector from .txt hit must work in read()
    const readTxt = await readTool.execute("read-txt", { path: txtHit.selector }, undefined, undefined, { cwd: root });
    assert.equal(readTxt.structuredContent.ok, true);
    assert.match(readTxt.content[0].text, /deterministic invoice reconciliation/);

    // 2. Search .mdx file with frontmatter + heading section
    const mdxRes = await docsTool.execute("mdx-search", { query: "tiered discounting annual billing 250 seats", limit: 5 }, undefined, undefined, { cwd: root });
    const mdxOut = mdxRes.content[0].text;
    assert.equal(mdxRes.structuredContent.ok, true);
    const mdxHit = mdxRes.structuredContent.hits.find(h => h.path === "strategy/pricing.mdx");
    assert.ok(mdxHit, `expected .mdx hit, got: ${mdxOut}`);
    assert.equal(mdxHit.selector, "strategy/pricing.mdx::pricing-strategy/volume-discounts#2");
    assert.ok(mdxHit.snippet && mdxHit.snippet.split("\n").length >= 3, `expected 3-4 line snippet for .mdx, got: ${JSON.stringify(mdxHit.snippet)}`);
    assert.match(mdxOut, /title: Enterprise Pricing Playbook/, "attachFirstMarkdownFrontmatter should work on .mdx files");
    assert.match(mdxOut, /   │ .*tiered discounting/);

    // Verbatim read_selector from .mdx hit must resolve cleanly in read()
    const readMdx = await readTool.execute("read-mdx", { path: mdxHit.selector }, undefined, undefined, { cwd: root });
    assert.equal(readMdx.structuredContent.ok, true);
    assert.match(readMdx.content[0].text, /## Volume Discounts/);
    assert.match(readMdx.content[0].text, /Quarterly true-ups/);
  });
});

test("Stage 8B.2: diff surfaces untracked files in summary, patch, and review with bounded previews and opt-out", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8b-diff-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await writeFile(join(root, "base.ts"), "export const base = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");

  // Create ONLY untracked files (text, long text >80 lines, binary)
  await mkdir(join(root, "notes"), { recursive: true });
  await writeFile(join(root, "notes", "new-idea.ts"), "export function idea() {\n  return 'fresh';\n}\n");
  await writeFile(join(root, "notes", "long.txt"), Array.from({ length: 100 }, (_, i) => `row-${i + 1}`).join("\n") + "\n");
  await writeFile(join(root, "notes", "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const diffTool = pi.tool("diff");

  // 1. summary view (default includeUntracked = true)
  const summary = await diffTool.execute("diff-sum", { root, view: "summary" }, undefined, undefined, { cwd: root });
  const sumText = summary.content[0].text;
  assert.equal(summary.structuredContent.ok, true);
  assert.match(sumText, /- \? notes\/new-idea\.ts \(3L\)/);
  assert.match(sumText, /- \? notes\/long\.txt \(100L\)/);
  assert.match(sumText, /- \? notes\/blob\.bin \(binary\)/);
  assert.doesNotMatch(sumText, /No tracked changed files detected\./);
  assert.deepEqual(summary.structuredContent.untrackedFiles, ["notes/blob.bin", "notes/long.txt", "notes/new-idea.ts"]);

  // 2. patch view: bounded previews (first 80 lines, skips binary text)
  const patch = await diffTool.execute("diff-patch", { root, view: "patch" }, undefined, undefined, { cwd: root });
  const patchText = patch.content[0].text;
  assert.equal(patch.structuredContent.ok, true);
  assert.match(patchText, /\+\+\+ b\/notes\/new-idea\.ts \(untracked, 3L\)/);
  assert.match(patchText, /\+export function idea\(\)/);
  assert.match(patchText, /\+\+\+ b\/notes\/long\.txt \(untracked, 100L\)/);
  assert.match(patchText, /\+row-80/);
  assert.doesNotMatch(patchText, /\+row-81/);
  assert.match(patchText, /\.\.\. \(20 more line\(s\) omitted\)/);
  assert.doesNotMatch(patchText, /\+\+\+ b\/notes\/blob\.bin/);
  assert.deepEqual(patch.structuredContent.untrackedFiles, ["notes/blob.bin", "notes/long.txt", "notes/new-idea.ts"]);

  // 3. review view: includes untracked previews when no tracked edits exist
  const review = await diffTool.execute("diff-review", { root, view: "review" }, undefined, undefined, { cwd: root });
  const reviewText = review.content[0].text;
  assert.equal(review.structuredContent.ok, true);
  assert.match(reviewText, /\+\+\+ b\/notes\/new-idea\.ts \(untracked, 3L\)/);
  assert.deepEqual(review.structuredContent.untrackedFiles, ["notes/blob.bin", "notes/long.txt", "notes/new-idea.ts"]);

  // 4. includeUntracked: false opts out cleanly
  const excluded = await diffTool.execute("diff-optout", { root, view: "summary", includeUntracked: false }, undefined, undefined, { cwd: root });
  assert.match(excluded.content[0].text, /Untracked files excluded \(3\)/);
  assert.match(excluded.content[0].text, /No tracked changed files detected\./);
  assert.equal(excluded.structuredContent.untrackedFiles, undefined);
});

test("Stage 8B.3: grep schema declutters query, read documents Codemode contract, and structured outputs expose ok boolean", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8b-schema-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "sample.ts"), "export const answer = 42;\n");

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);

  // grep schema removes deprecated query, but prepareArguments normalizes it cleanly
  const grepTool = pi.tool("grep");
  assert.equal(Object.hasOwn(grepTool.parameters.properties, "query"), false);
  const normalized = grepTool.prepareArguments({ query: "answer" });
  assert.equal(normalized.pattern, "answer");
  assert.equal(normalized.query, undefined);

  // read description documents automatic [Connected] symbol footer + multi-selector :: syntax and outputSchema exposes raw/rawText/full
  const readTool = pi.tool("read");
  assert.match(readTool.description, /\[Connected\]/);
  assert.match(readTool.description, /::/);
  assert.ok(readTool.outputSchema?.properties?.rawText && readTool.outputSchema?.properties?.raw && readTool.outputSchema?.properties?.full);
  // ok boolean on success and error across tools
  const readOk = await readTool.execute("r1", { path: "sample.ts" }, undefined, undefined, { cwd: root });
  assert.equal(readOk.structuredContent.ok, true);
  const readErr = await readTool.execute("r2", { path: "" }, undefined, undefined, { cwd: root });
  assert.equal(readErr.structuredContent.ok, false);

  const lsOk = await pi.tool("ls").execute("l1", { path: "." }, undefined, undefined, { cwd: root });
  assert.equal(lsOk.structuredContent.ok, true);
  const findOk = await pi.tool("find").execute("f1", { pattern: "*.ts", scope: "." }, undefined, undefined, { cwd: root });
  assert.equal(findOk.structuredContent.ok, true);
  const grepOk = await grepTool.execute("g1", { pattern: "answer", output: "matches", paths: "sample.ts" }, undefined, undefined, { cwd: root });
  assert.equal(grepOk.structuredContent.ok, true);
  const editErr = await pi.tool("edit").execute("e1", { input: "" }, undefined, undefined, { cwd: root });
  assert.equal(editErr.structuredContent.ok, false);
  const writeOk = await pi.tool("write").execute("w1", { path: "created.ts", content: "export const n = 1;\n" }, undefined, undefined, { cwd: root });
  assert.equal(writeOk.structuredContent.ok, true);
});

test("Stage 8B.4: SWE-Shift mid-session Git HEAD detector fires once per shift on read/grep/edit/diff without corrupting :raw reads", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "stage8b-git-shift-")));
  t.after(() => {
    resetGitHeadGuard(root);
    return rm(root, { recursive: true, force: true });
  });

  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  await writeFile(join(root, "app.ts"), "export const version = 1;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "commit-1");
  const sha1 = git(root, "rev-parse", "HEAD");
  assert.equal(resolveGitHeadSha(root), sha1);

  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const readTool = pi.tool("read");
  const diffTool = pi.tool("diff");
  const grepTool = pi.tool("grep");
  const editTool = pi.tool("edit");

  // First observation: establishes baseline sha1, emits zero notice
  const r1 = await readTool.execute("s1", { path: "app.ts" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(r1.content[0].text, /\[git-shift:/);

  // Second observation with unchanged HEAD: zero notice
  const d1 = await diffTool.execute("s2", { root, view: "summary" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(d1.content[0].text, /\[git-shift:/);

  // Move HEAD mid-session (new commit on new branch)
  git(root, "checkout", "-q", "-b", "feature-shift");
  await writeFile(join(root, "app.ts"), "export const version = 2;\n");
  git(root, "add", "app.ts");
  git(root, "commit", "-qm", "commit-2");
  const sha2 = git(root, "rev-parse", "HEAD");
  assert.notEqual(sha1, sha2);

  // :raw read must NOT inject git-shift text into raw file bytes, and must defer notice to next non-raw call
  const rawRead = await readTool.execute("s3-raw", { path: "app.ts:raw" }, undefined, undefined, { cwd: root });
  assert.equal(rawRead.content[0].text, "export const version = 2;\n");
  assert.doesNotMatch(rawRead.content[0].text, /\[git-shift:/);

  // Next non-raw read emits the exact 1-line shift notice once
  const r2 = await readTool.execute("s3", { path: "app.ts" }, undefined, undefined, { cwd: root });
  const expectedNotice1 = `[git-shift: HEAD moved ${sha1.slice(0, 8)} → ${sha2.slice(0, 8)}; re-verify earlier file/test assumptions]`;
  assert.ok(r2.content[0].text.includes(expectedNotice1), `expected notice ${expectedNotice1}, got:\n${r2.content[0].text}`);

  // Immediate subsequent call must NOT repeat the notice
  const g1 = await grepTool.execute("s4", { pattern: "version", output: "matches", paths: "app.ts" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(g1.content[0].text, /\[git-shift:/);

  // Move HEAD a second time and verify edit surfaces the new shift
  const currentHash = r2.structuredContent.hash;
  await writeFile(join(root, "extra.ts"), "export const extra = true;\n");
  git(root, "add", "extra.ts");
  git(root, "commit", "-qm", "commit-3");
  const sha3 = git(root, "rev-parse", "HEAD");

  const e1 = await editTool.execute("s5", { input: `[app.ts#${currentHash}]\nREPLACE 1:\n+export const version = 3;` }, undefined, undefined, { cwd: root });
  const expectedNotice2 = `[git-shift: HEAD moved ${sha2.slice(0, 8)} → ${sha3.slice(0, 8)}; re-verify earlier file/test assumptions]`;
  assert.ok(e1.content[0].text.includes(expectedNotice2), `expected notice ${expectedNotice2}, got:\n${e1.content[0].text}`);

  // Follow-up diff after edit: notice already consumed
  const d2 = await diffTool.execute("s6", { root, view: "summary" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(d2.content[0].text, /\[git-shift:/);
});
