// The full QMD docs suite builds an isolated runtime in before(); this registered
// boundary test uses a QMD reply double so it can run without a build or models.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

let docsRoot, answer, calls = 0;
mock.module(new URL("../src/core/qmd-docs-search.ts", import.meta.url).href, { exports: {
  resolveAutoDocsContext: async () => ({ status: "ready", docsRoot, options: { root: docsRoot } }),
  resolveProjectDocsContext: async () => ({ status: "ready", docsRoot, options: { root: docsRoot } }),
  searchDocsWithQmd: async () => { calls++; if (answer instanceof Error) throw answer; return answer; },
} });
const { registerDocsSearchTool } = await import("../src/tools/docs-search.ts");
const { createMarkdownFrontmatterExposureState } = await import("../src/core/markdown-frontmatter.ts");
const { referenceTokenCount } = await import("../src/core/harness-result.ts");

const result = (rows, overrides = {}) => ({
  status: "ready", semantic: { status: "ready" }, generation: "test-generation", privacy: "local_index",
  candidate_window: { returned: rows.length, limit: 40 }, results: rows,
  answerability: { answer_bearing_count: rows.length, weak_lead_count: 0 }, ...overrides,
});
const row = (path, index, snippet = "Relevant current source evidence.") => ({
  doc_path: path, section_id: `${path}:guide/topic-${index}#2`, start_line: 3, end_line: 5,
  project_navigation: { qmd: { read_selector: `${path}:guide/topic-${index}#2`, rank: index,
    snippet, qmd_score: 0.8, native_score: 0.8, final_score: 0.8,
    title_prior: 0, authority_prior: 0, answerability: { status: "answer_bearing" } } },
});
async function fixture(t) {
  docsRoot = await mkdtemp(join(tmpdir(), "docs-reply-guard-"));
  await mkdir(join(docsRoot, ".git"));
  await mkdir(join(docsRoot, "docs"));
  t.after(() => rm(docsRoot, { recursive: true, force: true }));
  const exposure = createMarkdownFrontmatterExposureState();
  let tool;
  registerDocsSearchTool({ registerTool(value) { tool = value; } }, exposure);
  return { tool, exposure };
}
function bounded(reply) { assert.ok(referenceTokenCount(reply.content.map(part => part.text).join("\n")) <= 4000); }

test("ordinary registered page retains ranked membership, semantic diagnostics, selector and frontmatter credit", async t => {
  const { tool, exposure } = await fixture(t);
  await writeFile(join(docsRoot, "docs", "guide.md"), "---\ntitle: Guide\n---\n# Guide\n\n## Topic\nEvidence.\n");
  answer = result([row("docs/guide.md", 1), row("docs/guide.md", 2), row("docs/guide.md", 3)]);
  const before = calls;
  const reply = await tool.execute("ordinary", { query: "topic", page: 2, limit: 2 }, undefined, undefined, { cwd: docsRoot });
  assert.equal(calls, before + 1, "no retrieval rerun to fit");
  bounded(reply);
  assert.equal(reply.details.envelope.status, "success");
  assert.deepEqual(reply.details.presentation.items.map(item => item.rank), [3]);
  assert.equal(reply.details.presentation.pageWindows[0].omitted_before, 2);
  assert.equal(reply.details.presentation.semantic.status, "ready");
  assert.match(reply.content[0].text, /privacy=local_index|Search mode: hybrid/);
  assert.match(reply.content[0].text, /docs\/guide\.md::guide\/topic-3#2/);
  assert.match(reply.content[0].text, /2:title: Guide/);
  assert.equal(exposure.seenPaths.size, 1);
});

test("large page fits without moving rows or crediting frontmatter withheld by budget", async t => {
  const { tool, exposure } = await fixture(t);
  const rows = [];
  for (let n = 1; n <= 20; n++) {
    const path = `docs/guide-${n}.md`;
    const metadata = `---\ntitle: Metadata ${n}\ndescription: ${createHash("sha512").update(String(n)).digest("hex").repeat(7)}\n---\n# Guide\n`;
    await writeFile(join(docsRoot, path), metadata);
    rows.push(row(path, n, `Answer ${n}: ${createHash("sha512").update(`snippet-${n}`).digest("hex").repeat(13)}`));
  }
  answer = result(rows);
  const before = calls;
  const reply = await tool.execute("pressure", { query: "guide", page: 2, limit: 10 }, undefined, undefined, { cwd: docsRoot });
  assert.equal(calls, before + 1);
  bounded(reply);
  assert.equal(reply.details.envelope.status, "success");
  assert.deepEqual(reply.details.presentation.items.map(item => item.rank), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  assert.deepEqual(reply.details.presentation.pageWindows.map(w => [w.page, w.page_size, w.omitted_before, w.omitted_after]), [[2, 10, 10, 0]]);
  for (const item of reply.details.presentation.items) assert.ok(reply.content[0].text.includes(item.readSelector));
  assert.match(reply.content[0].text, /Search mode: hybrid|Generation: test-generation/);
  const snippetsWithheld = reply.details.presentation.items.filter(item => !item.snippet).length;
  assert.ok(snippetsWithheld > 0, "pressure must actually remove optional snippets");
  assert.match(reply.content[0].text, new RegExp(`Snippets: omitted for reply budget=${snippetsWithheld} \\(read selectors retained\\)`));
  assert.equal(reply.details.presentation.items.length, 10, "snippet omission cannot remove a numbered-page member");
  const omitted = reply.details.presentation.items.filter(item => item.frontmatter?.status === "omitted");
  assert.ok(omitted.length > 0, "pressure must actually remove frontmatter");
  assert.equal(exposure.seenPaths.size, reply.details.presentation.items.filter(item => item.frontmatter?.text).length);
  const first = omitted[0];
  const retry = await tool.execute("retry", { query: "guide", path: first.path, page: 1, limit: 1 }, undefined, undefined, { cwd: docsRoot });
  bounded(retry);
  assert.match(retry.content[0].text, new RegExp(`title: Metadata ${first.rank}`));
  assert.ok(exposure.seenPaths.size > 0);
});

test("repeated sections from one file do not credit the first section's withheld metadata", async t => {
  const { tool, exposure } = await fixture(t);
  await writeFile(join(docsRoot, "docs", "repeated.md"), `---\ntitle: Repeat owner\ndescription: ${"context ".repeat(110)}\n---\n# Repeat\n`);
  const rows = [1, 2].map(n => row("docs/repeated.md", n, createHash("sha512").update(String(n)).digest("hex").repeat(35)));
  answer = result(rows);
  const reply = await tool.execute("repeated", { query: "repeat", limit: 2 }, undefined, undefined, { cwd: docsRoot });
  bounded(reply);
  assert.equal(reply.details.envelope.status, "success");
  assert.equal(reply.details.presentation.items[0].frontmatter.status, "omitted");
  assert.equal(exposure.seenPaths.size, 0);
  const retry = await tool.execute("repeated-again", { query: "repeat", limit: 1 }, undefined, undefined, { cwd: docsRoot });
  assert.match(retry.content[0].text, /title: Repeat owner/);
  assert.equal(exposure.seenPaths.size, 1);
});

test("indivisible page is honest and cannot advance or credit withheld source", async t => {
  const { tool, exposure } = await fixture(t);
  await writeFile(join(docsRoot, "docs", "giant.md"), "---\ntitle: Never credited\n---\n# Giant\n");
  const giant = row("docs/giant.md", 1);
  giant.project_navigation.qmd.read_selector = `docs/giant.md:${createHash("sha512").update("selector").digest("hex").repeat(180)}#2`;
  answer = result([giant, row("docs/giant.md", 2)]);
  const reply = await tool.execute("giant", { query: "giant", page: 1, limit: 2 }, undefined, undefined, { cwd: docsRoot });
  bounded(reply);
  assert.equal(reply.details.envelope.status, "warning");
  assert.equal(reply.details.presentation.status, "incomplete");
  assert.equal(reply.details.presentation.items, undefined, "no structured preview may mislabel withheld rows as zero search hits");
  assert.ok(!reply.details.presentation.pageWindows[0].next_page);
  assert.equal(reply.details.presentation.pageWindows[0].returned_count, 0);
  assert.ok(!reply.content[0].text.includes(giant.project_navigation.qmd.read_selector));
  assert.match(reply.content[0].text, /page 1|page:1/);
  assert.match(reply.content[0].text, /Search mode: hybrid · generation=test-generation · privacy=local_index/);
  assert.equal(exposure.seenPaths.size, 0);
});

test("large validation, unavailable and provider-error notices stay bounded", async t => {
  const { tool } = await fixture(t);
  const invalid = await tool.execute("invalid", { query: "x", unexpected: "a".repeat(100_000) }, undefined, undefined, { cwd: docsRoot });
  bounded(invalid);
  assert.equal(invalid.details.envelope.status, "error");
  const updates = [];
  answer = result([], { status: "unavailable", reason: "r".repeat(100_000) });
  const unavailable = await tool.execute("unavailable", { query: "z".repeat(30_000) }, undefined, update => updates.push(update), { cwd: docsRoot });
  updates.forEach(bounded);
  bounded(unavailable);
  assert.notEqual(unavailable.details.envelope.status, "success");
  answer = new Error("e".repeat(100_000));
  const failed = await tool.execute("error", { query: "ordinary" }, undefined, undefined, { cwd: docsRoot });
  bounded(failed);
  assert.equal(failed.details.envelope.status, "error");
  assert.match(failed.content[0].text, /ERROR: document search failed/);
});
