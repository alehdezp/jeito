import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import { snapshots } from "../src/core/snapshot-store.ts";
import { resolveProjectDocsContext, searchDocsWithQmd, syncQmdDocs } from "../src/core/qmd-docs-search.ts";
import { createMarkdownFrontmatterExposureState } from "../src/core/markdown-frontmatter.ts";
import { attachFirstMarkdownFrontmatter, registerDocsSearchTool } from "../src/tools/docs-search.ts";
import { registerReadTool } from "../src/tools/read.ts";

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function docsCensusProjection(files) {
  const reads = [];
  const censusRoots = [];
  const callNative = async ({ root: nativeRoot, operation, args }) => {
    if (operation === "pi_nav_files") {
      censusRoots.push(nativeRoot);
      const excluded = Array.isArray(args?.corpusPolicy?.excludedPrefixes) ? args.corpusPolicy.excludedPrefixes : [];
      const admitted = files.filter(file => !excluded.some(prefix => file === prefix || file.startsWith(`${prefix}/`)));
      return { structured: { data: { corpusPolicyVersion: 1, root: nativeRoot, files: admitted, directories: [] }, completeness: { complete: true } } };
    }
    assert.equal(operation, "pi_nav_read");
    assert.equal(args.markdownStructure, true);
    assert.equal(args.includeSections, true);
    assert.ok(args.capturedSource && typeof args.capturedSource.text === "string", "projection must use admitted supplied source");
    const text = args.capturedSource.text;
    reads.push({ path: String(args.path), text });
    const heading = text.match(/^(#{1,6})\s+(.+)$/m);
    const sections = heading ? [{
      selector: `${slug(heading[2])}#${heading[1].length}`,
      title: heading[2],
      level: heading[1].length,
      parent: null,
      children: [],
      headingStartByte: Buffer.byteLength(text.slice(0, heading.index)),
      headingEndByte: Buffer.byteLength(text.slice(0, heading.index + heading[0].length)),
      headingStartLine: 1,
      headingEndLine: 1,
      ownEndByte: Buffer.byteLength(text),
      ownEndLine: text.trimEnd().split("\n").length,
      subtreeEndByte: Buffer.byteLength(text),
      subtreeEndLine: text.trimEnd().split("\n").length,
    }] : [];
    return {
      structured: {
        data: {
          basis: "supplied",
          path: args.path,
          suppliedSourceHash: digest(text),
          files: [{ path: args.path, totalLines: text.split("\n").length, codeBlockCount: 0, owner: null, sections }],
        },
      },
    };
  };
  return Object.assign(callNative, { reads, censusRoots });
}

function fakeLocalLlm(overrides = {}) {
  return {
    embedModelName: "local-test-embed",
    rerankModelName: "local-test-rerank",
    async embed(text) {
      return {
        embedding: /zqxwv|rescue/i.test(text) ? [0, 0, 1] : /current|safe|renamed/i.test(text) ? [1, 0, 0] : [0, 1, 0],
        model: this.embedModelName,
      };
    },
    async embedBatch(texts) {
      return Promise.all(texts.map(t => this.embed(t)));
    },
    async rerank(query, documents) {
      return {
        model: this.rerankModelName,
        results: documents.map((document, index) => ({
          file: document.file,
          index,
          score: /rescue/i.test(query)
            ? 0.85
            : /zqxwv/i.test(query)
              ? 0.79
              : /orbital/i.test(query)
                ? 0.2
                : /current|safe|renamed/i.test(document.text)
                  ? 0.95
                  : 0.7,
        })),
      };
    },
    async dispose() {},
    ...overrides,
  };
}

test("docs frontmatter expansion does not depend on ranking score", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-frontmatter-score-independent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "guide.md"), "---\ntitle: Guide\ndescription: Returned metadata.\n---\n# Guide\n");
  const state = createMarkdownFrontmatterExposureState();
  const items = [{ path: "docs/guide.md", finalScore: -100, contentHash: "" }];
  const attached = await attachFirstMarkdownFrontmatter(items, root, root, state);
  assert.equal(attached.shown, 1);
  assert.equal(attached.deferred, 0);
  assert.match(items[0].frontmatter.text, /2:title: Guide/);
});

test("docs_search injects hidden README metadata with current source coordinates", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-hidden-readme-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = "README.md";
  await writeFile(join(root, path), "<!--\n---\ntitle: Hidden README\ndescription: Owner context.\n---\n-->\n\n# Project\n");
  const items = [{ path, finalScore: 1, contentHash: "" }];
  const attached = await attachFirstMarkdownFrontmatter(items, root, root, createMarkdownFrontmatterExposureState());
  assert.equal(attached.shown, 1);
  assert.deepEqual(items[0].frontmatter.lines, [1, 2, 3, 4, 5, 6]);
  assert.match(items[0].frontmatter.text, /3:title: Hidden README/);
  assert.match(items[0].frontmatter.text, /6:-->/);
});

test("pi-nav sections are indexed in node:sqlite and stale selectors reconcile incrementally", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-engine-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const currentPath = "docs/harness-doctrine.md";
  const planPath = "docs/plan/implementation.md";
  await mkdir(join(root, "docs", "plan"), { recursive: true });
  await writeFile(join(root, currentPath), "## Current authority\n\nCurrent behavior and safe handoff.\n");
  await writeFile(join(root, planPath), "## Historical plan\n\nPlanned behavior and migration notes.\n");

  const callNative = docsCensusProjection([currentPath, planPath]);
  const llm = fakeLocalLlm();
  const options = { root, indexPath: join(root, "prepared-docs"), repo: "local/repo", semanticProvider: "local", llm, callNative };
  const synced = await syncQmdDocs(options);
  assert.equal(synced.status, "ready");
  assert.equal(synced.format_migrated, true);
  assert.equal(synced.sections, 2);
  assert.equal(synced.files, 2);

  const indexFile = join(options.indexPath, `${digest(options.repo).slice(0, 20)}.sqlite`);
  const beforeQuery = await stat(indexFile, { bigint: true });
  const searched = await searchDocsWithQmd("How does the current safe handoff work?", options);
  const afterQuery = await stat(indexFile, { bigint: true });
  assert.equal(afterQuery.mtimeNs, beforeQuery.mtimeNs, "read-only search must not mutate DB");
  assert.equal(searched.status, "ready");
  assert.equal(searched.results[0].section_id, `${currentPath}:current-authority#2`);
  assert.equal(searched.results[0].project_navigation.docs_authority_role, "current_authority");
  assert.match(searched.results[0].project_navigation.qmd.snippet, /safe handoff/);
  assert.equal(searched.results[0].project_navigation.qmd.read_selector, `${currentPath}:current-authority#2`);

  const exactTitle = await searchDocsWithQmd("Current authority", options);
  assert.equal(exactTitle.results[0].section_id, `${currentPath}:current-authority#2`);
  assert.equal(exactTitle.results[0].project_navigation.qmd.title_prior, 0.55);

  const exactPlanTitle = await searchDocsWithQmd("Historical plan", options);
  assert.equal(exactPlanTitle.results[0].section_id, `${planPath}:historical-plan#2`);
  assert.equal(exactPlanTitle.results[0].project_navigation.qmd.title_prior, 0.55);
  assert.equal(exactPlanTitle.results[0].project_navigation.qmd.authority_prior, 0);

  const noAnswer = await searchDocsWithQmd("orbital banana quantum warranty", options);
  assert.ok(noAnswer.results.length > 0);
  assert.ok(noAnswer.results.every(result => result.project_navigation.qmd.answerability.status === "weak_lead"));
  assert.equal(noAnswer.answerability.status, "weak_leads_only");

  const weakVector = await searchDocsWithQmd("zqxwv flurbnaught qqq", options);
  assert.ok(weakVector.results.length > 0);
  assert.ok(weakVector.results.every(result => result.project_navigation.qmd.answerability.status === "weak_lead"));
  assert.ok(weakVector.answerability.weak_vector_weak >= 1);

  const strongRerankRescue = await searchDocsWithQmd("semantic rescue phrase", options);
  assert.ok(strongRerankRescue.results.length > 0);
  assert.equal(strongRerankRescue.results[0].project_navigation.qmd.answerability.status, "answer_bearing");

  const degradedQuery = await searchDocsWithQmd("current safe handoff", {
    ...options,
    llm: fakeLocalLlm({
      async embedBatch() { throw new Error("provider unavailable"); },
    }),
  });
  assert.equal(degradedQuery.status, "lexical_ready");
  assert.equal(degradedQuery.semantic.status, "degraded");
  assert.match(degradedQuery.semantic.reason, /provider_query_failed/);
  assert.equal(degradedQuery.results[0].section_id, `${currentPath}:current-authority#2`);

  await writeFile(join(root, currentPath), "## Renamed authority\n\nCurrent behavior and safe handoff.\n");
  const stale = await searchDocsWithQmd("current safe handoff", options);
  assert.equal(stale.results.some(result => result.doc_path === currentPath), false, "a stale selector must not survive live pi-nav resolution");

  const incremental = await syncQmdDocs({ ...options, paths: [currentPath] });
  assert.equal(incremental.files, 2);
  assert.ok(Number(incremental.changed) >= 1);
  assert.ok(Number(incremental.removed) >= 1);
  assert.ok(Number(incremental.cleanup?.orphanedVectors) >= 1);
  const repaired = await searchDocsWithQmd("renamed safe handoff", options);
  assert.equal(repaired.results[0].section_id, `${currentPath}:renamed-authority#2`);
  assert.equal(repaired.results.some(result => result.section_id === `${currentPath}:current-authority#2`), false);

  const warm = await syncQmdDocs({ ...options, paths: [currentPath] });
  assert.equal(warm.unchanged, 1);
  assert.equal(warm.format_migrated, false);
  assert.equal(basename(currentPath), "harness-doctrine.md");
});

test("badge lines are skipped when rendering section snippets", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-badge-snippet-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "guide.md"), `# Guide\n\n## Portable local inference\n\n[![Build](https://badges.invalid/${"x".repeat(350)})](https://example.invalid/build)\nPortable local inference works without a global QMD install.\n`);
  const options = { root, indexPath: join(root, "prepared-docs"), repo: "local/local-models", semanticProvider: "local", llm: fakeLocalLlm() };
  const synced = await syncQmdDocs(options);
  assert.equal(synced.status, "ready");
  const searched = await searchDocsWithQmd("portable local inference", { ...options, llm: fakeLocalLlm() });
  assert.equal(searched.status, "ready");
  assert.equal(searched.results[0].project_navigation.qmd.read_selector, "docs/guide.md:guide/portable-local-inference#2");
  assert.match(searched.results[0].project_navigation.qmd.snippet, /^Portable local inference works without a global QMD install\./);
});

test("packaged pi-nav projects current Markdown into lexical node:sqlite FTS5 without a provider", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "guide.md"), "# Guide\n\n## Exact lifecycle\n\nDeterministic lifecycle answer.\n");
  const options = { root, indexPath: join(root, "unused"), repo: "local/native" };
  const synced = await syncQmdDocs(options);
  assert.equal(synced.status, "lexical_ready");
  assert.equal(synced.sections, 2);
  assert.equal(synced.semantic.status, "unavailable");
  const searched = await searchDocsWithQmd("deterministic lifecycle answer", options);
  assert.equal(searched.status, "lexical_ready");
  assert.equal(searched.results[0].project_navigation.qmd.read_selector, "docs/guide.md:guide/exact-lifecycle#2");
  assert.equal(searched.semantic.status, "unavailable");
});

test("hidden README metadata is searchable in its lexical preamble", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-hidden-preamble-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "README.md"), "<!--\n---\ntitle: Surprising orbital aperture\ndescription: A uniquely named project.\n---\n-->\n\n# Project\nOrdinary body.\n");
  const options = { root, indexPath: join(root, "index"), repo: "local/hidden" };
  const synced = await syncQmdDocs(options);
  assert.equal(synced.status, "lexical_ready");
  const searched = await searchDocsWithQmd("surprising orbital aperture", options);
  assert.ok(searched.results.some(result => result.doc_path === "README.md"));
});

test("public docs_search exposes progress, ranking evidence, filters, paging, and current selector handoffs", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-public-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "guide.md"), "---\ntitle: Guide metadata\ndescription: Shared context for this file.\ntags: [guide]\ncode:\n  - target.ts::work\nrelated:\n  - docs/related.md::related/#1\n  - docs/missing.md\n---\n# Guide\n\n## Alpha\n\nShared paging marker alpha.\n\n## Beta\n\nShared paging marker beta.\n");
  await writeFile(join(root, "docs", "large.md"), `---\ntitle: Large guide\ndescription: Compact fallback.\nfiller: "${"x".repeat(9_000)}"\ncode: [missing.ts::hidden]\n---\n# Large\n\n## Target\nLarge marker answer.\n`);
  await writeFile(join(root, "docs", "other.md"), "# Other\n\n## Noise\n\nShared paging marker noise.\n");
  await writeFile(join(root, "target.ts"), "export function work() { return 1; }\n");
  await writeFile(join(root, "docs", "related.md"), "# Related\nCurrent relation.\n");
  const indexPath = join(root, ".pi", "navigation", "qmd");
  await syncQmdDocs({ root, indexPath, repo: "local/public" });
  await writeFile(join(root, ".pi-navigation.json"), `${JSON.stringify({ docs: { enabled: true, backend: "qmd", repo: "local/public", root: ".", indexPath: ".pi/navigation/qmd" } }, null, 2)}\n`);
  const tools = new Map();
  const frontmatterExposureState = createMarkdownFrontmatterExposureState();
  const api = { registerTool(value) { tools.set(value.name, value); } };
  registerDocsSearchTool(api, frontmatterExposureState);
  registerReadTool(api, frontmatterExposureState);
  const tool = tools.get("docs_search");
  const readTool = tools.get("read");
  const updates = [];
  const first = await tool.execute("docs-public", { query: "shared paging marker", path: "docs/guide.md", glob: "docs/**/*.md", page: 1, limit: 1 }, undefined, update => updates.push(update), { cwd: root });
  assert.equal(updates[0].details.presentation.phase, "searching");
  assert.equal(first.details.presentation.items.length, 1);
  assert.equal(first.details.presentation.items[0].path, "docs/guide.md");
  assert.equal(first.details.presentation.pageWindows[0].complete, false);
  assert.equal(first.details.presentation.pageWindows[0].next_page, 2);
  assert.match(first.content[0].text, /Docs search: "shared paging marker" · lexical · 1\/3 · page 1\/3/);
  assert.match(first.content[0].text, /Relationship selectors: valid=2 · invalid=1 · ambiguous=0 · unverified=0/);
  const frontmatterTag = /\[docs\/guide\.md#([0-9A-F]{8})\]/.exec(first.content[0].text)?.[1];
  assert.ok(frontmatterTag);
  const frontmatterSnapshot = snapshots.byTag(canonicalExistingPath(join(root, "docs", "guide.md")), frontmatterTag);
  assert.deepEqual([...frontmatterSnapshot.seenLines].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const second = await tool.execute("docs-public-2", { query: "shared paging marker", path: "docs/guide.md", page: 2, limit: 1 }, undefined, undefined, { cwd: root });
  assert.equal(second.details.presentation.items[0].rank, 2);
  assert.doesNotMatch(second.content[0].text, /title: Guide metadata/);
  const readAfterSearch = await readTool.execute("docs-public-read", { path: "docs/guide.md:guide/beta#2" }, undefined, undefined, { cwd: root });
  assert.doesNotMatch(readAfterSearch.content[0].text, /title: Guide metadata/);
  const large = await tool.execute("docs-public-large", { query: "large marker answer", path: "docs/large.md", limit: 1 }, undefined, undefined, { cwd: root });
  assert.match(large.content[0].text, /2:title: Large guide/);
  assert.doesNotMatch(large.content[0].text, /filler:/);
});

test("projection uses pi-nav byte offsets and emits clean Unicode section snippets", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-unicode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, "docs", "guide.md"), "# Préface 🚀\n\nUnicode introduction.\n\n## Query purity\n\nNavigation queries never mutate prepared indexes.\n");
  const options = { root, indexPath: join(root, "prepared-docs"), repo: "local/unicode" };
  await syncQmdDocs(options);
  const searched = await searchDocsWithQmd("Query purity", options);
  assert.equal(searched.results[0].project_navigation.qmd.read_selector, "docs/guide.md:préface/query-purity#2");
  assert.match(searched.results[0].project_navigation.qmd.snippet, /^Navigation queries never mutate prepared indexes\./);
  assert.doesNotMatch(searched.results[0].project_navigation.qmd.snippet, /introduction|\uFFFD/i);
});

test("discovery honors project visibility instead of indexing ignored repository copies", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-visibility-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".git"));
  await mkdir(join(root, "docs"));
  await mkdir(join(root, "ignored-copy"));
  await writeFile(join(root, ".gitignore"), "ignored-copy/\n");
  await writeFile(join(root, "docs", "guide.md"), "# Guide\n\nCurrent project guidance.\n");
  await writeFile(join(root, "ignored-copy", "noise.md"), "# Noise\n\nIgnored upstream changelog noise.\n");
  const options = { root, indexPath: join(root, "prepared-docs"), repo: "local/visibility" };
  const synced = await syncQmdDocs(options);
  assert.equal(synced.files, 1);
  const noise = await searchDocsWithQmd("ignored upstream changelog noise", options);
  assert.equal(noise.results.length, 0);
});

test("lexical FTS5 relaxes natural questions and ranks current authority above historical plans", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-ranking-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs", "plan"), { recursive: true });
  await writeFile(join(root, "AGENTS.md"), "# Project notes\n\n## Required architecture\n\nPi-nav owns live Markdown parsing and current section authority.\n");
  await writeFile(join(root, "docs", "harness-doctrine.md"), "# Doctrine\n\n## Query-time purity and lifecycle ownership\n\nNavigation queries consume prepared evidence. They never rebuild indexes while answering a query.\n");
  await writeFile(join(root, "docs", "plan", "implementation.md"), "# Historical plan\n\n## Parser migration\n\nA plan once discussed who owns live Markdown parsing and current section authority.\n");
  const options = { root, indexPath: join(root, "prepared-docs"), repo: "local/ranking" };
  await syncQmdDocs(options);
  const natural = await searchDocsWithQmd("Can navigation update an index while answering a query?", options);
  assert.equal(natural.results[0].project_navigation.qmd.read_selector, "docs/harness-doctrine.md:doctrine/query-time-purity-and-lifecycle-ownership#2");
  const ownership = await searchDocsWithQmd("who owns live Markdown parsing and current section authority?", options);
  assert.equal(ownership.results[0].doc_path, "AGENTS.md");
  assert.equal(ownership.results[0].authority_role, "current_authority");
  assert.ok(ownership.results[0].project_navigation.qmd.authority_prior > 0);
});

test("search never creates a missing index at query time", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const indexPath = join(root, "prepared-docs");
  const result = await searchDocsWithQmd("anything", { root, indexPath, repo: "local/missing" });
  assert.equal(result.status, "unavailable");
  assert.equal(result.semantic.status, "unavailable");
  assert.equal(result.reason, "qmd_section_index_missing");
  assert.equal(existsSync(indexPath), false);
});

test("resolveProjectDocsContext shares docs_search config/provider policy without opening the index", async t => {
  const root = await mkdtemp(join(tmpdir(), "docs-context-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const writeConfig = docs => writeFile(join(root, ".pi-navigation.json"), JSON.stringify({ docs }));
  await writeConfig({ enabled: false, backend: "qmd", repo: "local/x", root: ".", indexPath: ".pi/navigation/qmd" });
  assert.equal((await resolveProjectDocsContext(root, {})).reason, "docs_lane_disabled");
  await writeConfig({ enabled: true, backend: "other", repo: "local/x", root: ".", indexPath: ".pi/navigation/qmd" });
  assert.equal((await resolveProjectDocsContext(root, {})).reason, "obsolete_docs_backend");
  await writeConfig({ enabled: true, backend: "qmd", repo: "local/x", root: ".", indexPath: ".pi/navigation/qmd", queryCommand: "qmd" });
  assert.equal((await resolveProjectDocsContext(root, {})).reason, "obsolete_docs_query_configuration");
  await writeConfig({ enabled: true, backend: "qmd", root: ".", indexPath: ".pi/navigation/qmd" });
  assert.equal((await resolveProjectDocsContext(root, {})).reason, "qmd_repository_identity_missing");
  await writeConfig({ enabled: true, backend: "qmd", repo: "local/ctx", root: "docs-root", indexPath: ".pi/navigation/qmd" });
  const ready = await resolveProjectDocsContext(root, {});
  assert.equal(ready.status, "ready");
  assert.equal(ready.docsRoot, join(root, "docs-root"));
  assert.equal(ready.options.root, join(root, "docs-root"));
  assert.equal(ready.options.repo, "local/ctx");
  assert.equal(existsSync(join(root, ".pi", "navigation", "qmd")), false);
  await writeConfig({ enabled: true, backend: "qmd", repo: "ctx2", root: "." });
  const cacheDefault = await resolveProjectDocsContext(root, {});
  assert.equal(cacheDefault.options.repo, "local/ctx2");
  assert.match(cacheDefault.options.indexPath, /\/navigation\/projects\/[^/]+-[a-f0-9]{12}\/docs\.sqlite$/);
});
