import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodeGeneric } from "@blackwell-systems/gcf";

import {
  isSingleColonSymbolAlias,
  minSplitIdxForPath,
  normalizeBashArgs,
  normalizeCodemodeArgs,
  normalizeContext7Args,
  normalizeDiffArgs,
  normalizeDocsSearchArgs,
  normalizeEditArgs,
  normalizeFindArgs,
  normalizeGrepArgs,
  normalizeJobsArgs,
  normalizeLspValidateArgs,
  normalizeLsArgs,
  normalizeReadArgs,
  normalizeRefsArgs,
  normalizeWebAnswerArgs,
  normalizeWebFetchArgs,
  normalizeWebLookupArgs,
  normalizeWebSearchArgs,
  normalizeWriteArgs,
} from "../shared/intent-normalizer.ts";
import { registerLspValidateTool } from "../extensions/codeweave-pi/src/tools/lsp-validate.ts";
import { registerRefsTool } from "../extensions/codeweave-pi/src/tools/refs.ts";
import { AdapterRegistry } from "../extensions/websift/src/registry.ts";
import { registerContext7 } from "../extensions/websift/src/tools/context7-tool.ts";
import { registerWebAnswer } from "../extensions/websift/src/tools/web-answer.ts";
import { registerWebFetch } from "../extensions/websift/src/tools/web-fetch.ts";
import { registerWebLookup } from "../extensions/websift/src/tools/web-lookup.ts";
import { registerWebSearch } from "../extensions/websift/src/tools/web-search.ts";
import tooltapExtension from "../extensions/tooltap/extensions/index.ts";

test("shared/intent-normalizer.ts and extensions/websift/src/core/intent-normalizer.ts are byte-identical", () => {
  const sharedBytes = readFileSync(new URL("../shared/intent-normalizer.ts", import.meta.url));
  const websiftBytes = readFileSync(new URL("../extensions/websift/src/core/intent-normalizer.ts", import.meta.url));
  assert.equal(sharedBytes.equals(websiftBytes), true, "websift intent-normalizer copy must match shared/intent-normalizer.ts byte-for-byte");
});

test("normalizeWebSearchArgs: unambiguous aliases, nullish stripping, scalar->array, and fail-closed on multi-query/unknown/conflict", () => {
  assert.deepEqual(
    normalizeWebSearchArgs({
      q: "rust async traits",
      limit: 50,
      site: "doc.rust-lang.org",
      exclude: "medium.com",
      recency: "month",
      type: "keyword",
      since: "2026-01-01",
      until: "2026-06-01",
      unusedNull: null,
      unusedUndef: undefined,
    }),
    {
      query: "rust async traits",
      count: 20,
      includeDomains: ["doc.rust-lang.org"],
      excludeDomains: ["medium.com"],
      freshness: "month",
      searchType: "keyword",
      fromDate: "2026-01-01",
      toDate: "2026-06-01",
      lane: "semantic",
    },
  );

  // Additional query/count/domain/handle aliases
  assert.deepEqual(normalizeWebSearchArgs({ pattern: "foo", topK: 0 }), { query: "foo", count: 1 });
  assert.deepEqual(normalizeWebSearchArgs({ question: "why?", maxResults: 7, timeRange: "week" }), { query: "why?", count: 7, freshness: "week" });
  assert.deepEqual(normalizeWebSearchArgs({ queries: ["single query"], numResults: 5 }), { query: "single query", count: 5 });
  assert.deepEqual(normalizeWebSearchArgs({ query: "pi", n: 3, domains: "github.com" }), { query: "pi", count: 3, includeDomains: ["github.com"], lane: "semantic" });
  assert.deepEqual(normalizeWebSearchArgs({ query: "launch", handles: "rauchg", excludeHandles: "bot" }), {
    query: "launch",
    handles: ["rauchg"],
    excludeHandles: ["bot"],
    lane: "x",
  });

  // Multi-item queries[] is supported natively for concurrent batched web_search (v8.5)
  assert.deepEqual(normalizeWebSearchArgs({ queries: ["q1", "q2"] }), { queries: ["q1", "q2"] });

  // Forgiving intake: unknown extra keys are stripped with a non-enumerable warning instead of crashing.
  const strippedWs = normalizeWebSearchArgs({ query: "rust", bogusFilter: "keep-me" });
  assert.deepEqual(strippedWs, { query: "rust" });
  assert.ok(strippedWs[Symbol.for("jeito.normalizerWarnings.v1")]?.some(w => /bogusFilter/.test(w)));

  // Fail closed on conflicting values
  assert.throws(
    () => normalizeWebSearchArgs({ query: "alpha", q: "beta" }),
    /conflicting 'q'/,
  );
  assert.throws(
    () => normalizeWebSearchArgs({ query: "alpha", count: 5, limit: 10 }),
    /conflicting 'limit'/,
  );
  assert.throws(
    () => normalizeWebSearchArgs({ query: "alpha", includeDomains: ["a.com"], site: "b.com" }),
    /conflicting 'site'/,
  );
});

test("normalizeWebFetchArgs: aliases, timeout ms/s conversion, refresh->download, and fail-closed on unknown/conflict", () => {
  assert.deepEqual(
    normalizeWebFetchArgs({
      url: "https://example.com/docs",
      query: "token rotation",
      prompt: "Explain refresh flow",
      refresh: true,
      timeout: 5000,
      nullExtra: null,
    }),
    {
      urls: "https://example.com/docs",
      focus: "token rotation",
      objective: "Explain refresh flow",
      mode: "download",
      wait: 5,
    },
  );

  assert.deepEqual(normalizeWebFetchArgs({ href: "https://a.com", terms: "oauth", mode: "site", timeout: 15 }), {
    urls: "https://a.com",
    query_terms: "oauth",
    mode: "map",
    wait: 15,
  });
  assert.deepEqual(normalizeWebFetchArgs({ links: ["https://a.com", "https://b.com"], mode: "refresh", timeout: 90_000 }), {
    urls: ["https://a.com", "https://b.com"],
    mode: "download",
    wait: 60,
  });
  assert.deepEqual(normalizeWebFetchArgs({ link: "https://a.com", q: "rates", question: "Summarize" }), {
    urls: "https://a.com",
    focus: "rates",
    objective: "Summarize",
  });
  // query matching existing query_terms drops cleanly
  assert.deepEqual(normalizeWebFetchArgs({ urls: "https://a.com", query_terms: "oauth", query: "oauth" }), {
    urls: "https://a.com",
    query_terms: "oauth",
  });

  // Forgiving intake: unknown extra keys are stripped with a non-enumerable warning instead of crashing.
  const strippedWf = normalizeWebFetchArgs({ urls: "https://a.com", maxDepth: 3 });
  assert.deepEqual(strippedWf, { urls: "https://a.com" });
  assert.ok(strippedWf[Symbol.for("jeito.normalizerWarnings.v1")]?.some(w => /maxDepth/.test(w)));

  // Fail closed on conflicts
  assert.throws(
    () => normalizeWebFetchArgs({ urls: "https://a.com", query: "foo", focus: "bar" }),
    /conflicting 'query'\/'q'/,
  );
  assert.throws(
    () => normalizeWebFetchArgs({ urls: "https://a.com", mode: "map", refresh: true }),
    /conflicting 'refresh: true'/,
  );
});

test("normalizeDocsSearchArgs: preserves multi-item queries[], aliases, and statSync path<->scope auto-swap", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-docs-norm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "docs", "spec.md"), "# Spec\n");

  // Single-item queries -> query; multi-item queries -> KEPT INTACT as string[]
  assert.deepEqual(normalizeDocsSearchArgs({ queries: ["single topic"] }), { query: "single topic" });
  assert.deepEqual(normalizeDocsSearchArgs({ queries: ["auth policy", "token rotation"] }), {
    queries: ["auth policy", "token rotation"],
  });
  assert.throws(
    () => normalizeDocsSearchArgs({ query: "a", queries: ["b", "c"] }),
    /cannot supply both 'query' and multi-item 'queries'/,
  );

  // Aliases
  assert.deepEqual(
    normalizeDocsSearchArgs({
      pattern: "gateway",
      file_path: "nonexistent.md",
      folder: "nonexistent-dir",
      root: dir,
      topK: 12,
      includeWeb: false,
    }),
    {
      query: "gateway",
      path: "nonexistent.md",
      scope: "nonexistent-dir",
      cwd: dir,
      limit: 12,
      includeWebCache: false,
    },
  );

  // Safe statSync auto-swap: path is existing dir -> scope; scope is existing .md file -> path
  assert.deepEqual(
    normalizeDocsSearchArgs({ q: "spec", path: "docs", cwd: dir }),
    { query: "spec", scope: "docs", cwd: dir },
  );
  assert.deepEqual(
    normalizeDocsSearchArgs({ search: "spec", scope: "docs/spec.md", workdir: dir }),
    { query: "spec", path: "docs/spec.md", cwd: dir },
  );
  // Two-sided swap
  assert.deepEqual(
    normalizeDocsSearchArgs({ question: "spec", path: "docs", scope: "docs/spec.md", cwd: dir }),
    { query: "spec", scope: "docs", path: "docs/spec.md", cwd: dir },
  );
});

test("normalizeReadArgs: array/scalar path<->paths, cwd aliases, Windows drive shield, and strict single-colon symbol alias", () => {
  assert.equal(minSplitIdxForPath("C:\\Users\\me\\file.ts"), 2);
  assert.equal(minSplitIdxForPath("src/file.ts"), 1);

  assert.equal(isSingleColonSymbolAlias("src/foo.ts:myFunc"), true);
  assert.equal(isSingleColonSymbolAlias("C:\\Users\\me\\foo.ts:myFunc"), true);
  assert.equal(isSingleColonSymbolAlias("C:\\Users\\me\\foo.ts"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:full"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:raw"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:myFunc:raw"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:myFunc:full"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:full:raw"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:10..20"), false);
  assert.equal(isSingleColonSymbolAlias("src/foo.ts:L10"), false);

  assert.deepEqual(normalizeReadArgs({ path: ["src/a.ts", "src/b.ts:run"] }), { paths: ["src/a.ts", "src/b.ts::run"] });
  assert.deepEqual(normalizeReadArgs({ paths: "src/a.ts:run", root: "/tmp/wt" }), { path: "src/a.ts::run", cwd: "/tmp/wt" });
  assert.deepEqual(normalizeReadArgs({ path: "C:\\Users\\me\\foo.ts", offset: 1, limit: 20 }), {
    path: "C:\\Users\\me\\foo.ts:1+20",
  });
  assert.deepEqual(normalizeReadArgs({ path: "C:\\Users\\me\\foo.ts:myFunc", workdir: "/tmp" }), {
    path: "C:\\Users\\me\\foo.ts::myFunc",
    cwd: "/tmp",
  });
  assert.deepEqual(normalizeReadArgs({ path: "src/a.ts:full" }), { path: "src/a.ts:full" });
  assert.deepEqual(normalizeReadArgs({ path: "src/a.ts:raw" }), { path: "src/a.ts:raw" });
  assert.deepEqual(normalizeReadArgs({ path: "src/a.ts:myFunc:raw" }), { path: "src/a.ts:myFunc:raw" });
});

test("normalizeGrepArgs: aliases, contradiction fail-closed, and wildcard splitting on paths", () => {
  assert.deepEqual(
    normalizeGrepArgs({
      q: "createServer",
      file: "src/**/*.ts",
      root: "/tmp/wt",
      C: 15,
      fixedStrings: true,
    }),
    {
      pattern: "createServer",
      paths: "src",
      glob: "**/*.ts",
      cwd: "/tmp/wt",
      contextLines: 10,
      syntax: "literal",
    },
  );
  assert.deepEqual(normalizeGrepArgs({ query: "foo", scope: "**/*.tsx", regex: true, context: 2 }), {
    pattern: "foo",
    glob: "**/*.tsx",
    syntax: "regex",
    contextLines: 2,
  });
  assert.deepEqual(normalizeGrepArgs({ pattern: "foo", include: "*.ts", dir: "lib" }), {
    pattern: "foo",
    glob: "*.ts",
    paths: "lib",
  });

  // Contradictions fail closed
  assert.throws(() => normalizeGrepArgs({ pattern: "a", query: "b" }), /conflicting 'query'/);
  assert.throws(() => normalizeGrepArgs({ pattern: "a", literal: true, syntax: "regex" }), /contradictory syntax/);
  assert.throws(() => normalizeGrepArgs({ pattern: "a", literal: true, regex: true }), /contradictory/);
  assert.throws(() => normalizeGrepArgs({ pattern: "a", ignoreCase: true, case: "sensitive" }), /contradictory ignoreCase/);
});

test("normalizeRefsArgs, normalizeLspValidateArgs, normalizeContext7Args, normalizeWebAnswerArgs, normalizeWebLookupArgs", () => {
  assert.deepEqual(
    normalizeRefsArgs({ file: "src/a.ts", symbol: "fn", include: "callers", bridge: "src/b.ts", root: "/tmp", view: "shared-state" }),
    { target: "src/a.ts:fn", include: ["callers"], bridgeTo: "src/b.ts", cwd: "/tmp", view: "state" },
  );
  const strippedRefs = normalizeRefsArgs({ target: "a.ts", bogus: 1 });
  assert.deepEqual(strippedRefs, { target: "a.ts" });
  assert.ok(strippedRefs[Symbol.for("jeito.normalizerWarnings.v1")]?.some(w => /bogus/.test(w)));
  assert.deepEqual(normalizeRefsArgs({ target: ["a.ts", "b.ts"] }), { queries: ["a.ts", "b.ts"] });

  assert.deepEqual(
    normalizeLspValidateArgs({ file: "src/a.ts", warnings: true, workdir: "/tmp", maxFiles: 10 }),
    { paths: ["src/a.ts"], includeWarnings: true, cwd: "/tmp", limit: 10 },
  );
  assert.deepEqual(
    normalizeLspValidateArgs({ target: "src/b.ts", count: 5 }),
    { paths: ["src/b.ts"], limit: 5 },
  );
  const strippedLsp = normalizeLspValidateArgs({ paths: ["a.ts"], extra: true });
  assert.deepEqual(strippedLsp, { paths: ["a.ts"] });
  assert.ok(strippedLsp[Symbol.for("jeito.normalizerWarnings.v1")]?.some(w => /extra/.test(w)));

  assert.deepEqual(
    normalizeContext7Args({ pkg: "zod", question: "email validation", ver: "3.23.0", subtopic: "strings" }),
    { library: "zod", query: "email validation", version: "3.23.0", topic: "strings" },
  );
  const strippedC7 = normalizeContext7Args({ library: "zod", source: "skillsmp" });
  assert.deepEqual(strippedC7, { library: "zod" });
  assert.ok(strippedC7[Symbol.for("jeito.normalizerWarnings.v1")]?.some(w => /source/.test(w)));

  assert.deepEqual(normalizeWebAnswerArgs({ query: "What is GCF?" }), { question: "What is GCF?" });
  assert.throws(() => normalizeWebAnswerArgs({ question: "a", q: "b" }), /conflicting 'q'/);

  assert.deepEqual(normalizeWebLookupArgs({ catalog: "pi_packages", q: "session", count: 5, sort: "recent" }), {
    source: "pi-packages",
    query: "session",
    limit: 5,
    sortBy: "recent",
  });
  assert.throws(
    () => normalizeWebLookupArgs({ source: "npm", query: "zod" }),
    /context7.*web_search/i,
  );
});

test("find, ls, diff, edit, write, bash normalizers enforce limit->maxEntries, scope-vs-cwd, and overwrite safety", () => {
  // find/ls/diff forgive limit softly into maxEntries (marking output partial downstream)
  assert.deepEqual(normalizeFindArgs({ pattern: "*.ts", limit: 10 }), { pattern: "*.ts", maxEntries: 10 });
  assert.deepEqual(normalizeLsArgs({ path: "src", limit: 10 }), { path: "src", maxEntries: 10 });
  assert.deepEqual(normalizeDiffArgs({ view: "summary", limit: 10 }), { view: "summary", maxEntries: 10 });

  // diff: cwd/workdir/root -> cwd, NEVER scope -> cwd; path/file -> scope when a/b absent
  assert.deepEqual(
    normalizeDiffArgs({ cwd: "/repo", path: "src/a.ts", ref: "HEAD~1", view: "seam", untracked: false }),
    { cwd: "/repo", scope: "src/a.ts", source: "HEAD~1", view: "seams", includeUntracked: false },
  );
  assert.deepEqual(normalizeDiffArgs({ scope: "src/a.ts", view: "behavioral" }), {
    scope: "src/a.ts",
    view: "behavior",
  });
  assert.equal(normalizeDiffArgs({ scope: "src/a.ts" }).root, undefined);

  // edit: patch/program/code -> input, root/workdir -> cwd, test/testCmd -> verify
  assert.deepEqual(
    normalizeEditArgs({ patch: "[a.ts#11112222]\nDELETE 1", workdir: "/wt", testCmd: "npm test" }),
    { input: "[a.ts#11112222]\nDELETE 1", cwd: "/wt", verify: "npm test" },
  );
  assert.deepEqual(
    normalizeEditArgs({
      edits: [{ file: "a.ts", hash: "11112222", delete: [1] }],
      root: "/wt",
      test: "node --test",
      shadow: true,
    }),
    { input: "[a.ts#11112222]\nDELETE 1", cwd: "/wt", verify: "node --test", shadow: true },
  );

  // write: aliases + NEVER default overwrite:true or alias force/replace
  const w = normalizeWriteArgs({ target: "a.ts", body: "hi", workdir: "/wt", fromFrames: "last:bash" });
  assert.deepEqual(w, { path: "a.ts", content: "hi", cwd: "/wt", fromFrame: "last:bash" });
  assert.equal(w.overwrite, undefined);
  assert.throws(() => normalizeWriteArgs({ path: "a.ts", content: "hi", force: true }), /overwrite: true/);
  assert.throws(() => normalizeWriteArgs({ path: "a.ts", content: "hi", replace: true }), /overwrite: true/);

  assert.deepEqual(normalizeBashArgs({ cmd: "echo ok", workdir: "/wt", timeout: 4000 }), {
    command: "echo ok",
    cwd: "/wt",
    wait: 4,
  });
});

test("websift tools wire upgraded prepareArguments, verbatim web_fetch read selectors, multi-URL Cache: paths, and copy-pasteable context7 candidates", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "jeito-websift-ergo-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const tools = new Map();
  const pi = { registerTool(def) { tools.set(def.name, def); }, appendEntry() {}, on() {} };

  const webclaw = {
    capability: { id: "webclaw", operations: ["fetch"], credentials: [], strengths: ["fetch"], returns: ["content"], timeoutMs: 1000, concurrency: 2, fallbackEligible: false, provenance: "test" },
    async fetch(intent) {
      if (intent.url.includes("match")) {
        return [{
          url: intent.url,
          title: "Auth Guide",
          content: "# Auth Guide\n\n## Intro\nGeneral overview text.\n\n## Token Rotation\nTokens rotate every 900 seconds using refresh secrets.\n",
          contentType: "text/markdown",
        }];
      }
      return [{
        url: intent.url,
        title: "Unrelated Page",
        content: "# Unrelated Page\n\n## Gardening\nWater tomatoes in the morning.\n",
        contentType: "text/markdown",
      }];
    },
  };
  const ctx7Adapter = {
    capability: { id: "context7", operations: ["lookup"], credentials: [], strengths: ["docs"], returns: ["content"], timeoutMs: 1000, concurrency: 1, fallbackEligible: false, provenance: "test" },
    async lookup(intent) {
      if (intent.version === "9.9.9") {
        return [{ title: "Next.js", metadata: { id: "/vercel/next.js", versions: ["v15.1.8", "v14.3.0"], needsResolution: true, versionNotFound: "9.9.9" } }];
      }
      return [
        { title: "Next.js", metadata: { id: "/vercel/next.js", versions: ["v15.1.8", "v14.3.0"], needsResolution: true } },
        { title: "NextAuth", metadata: { id: "/nextauthjs/next-auth", versions: ["v5.0.0"], needsResolution: true } },
      ];
    },
  };
  const registry = new AdapterRegistry([webclaw, ctx7Adapter]);
  registerWebSearch(pi, registry);
  registerWebFetch(pi, registry);
  registerContext7(pi, registry);
  registerWebAnswer(pi, registry);
  registerWebLookup(pi, registry);

  for (const name of ["web_search", "web_fetch", "context7", "web_answer", "web_lookup"]) {
    assert.equal(typeof tools.get(name)?.prepareArguments, "function", `${name} must expose prepareArguments`);
  }

  // Multi-URL web_fetch emits verbatim <cachePath>:<start>..<end> AND Cache: <path> even on no-match rows
  const fetchRes = await tools.get("web_fetch").execute(
    "f1",
    { links: ["https://example.com/match", "https://example.com/miss"], query: "token rotation" },
    undefined,
    undefined,
    { cwd },
  );
  const fetchText = fetchRes.content[0].text;
  assert.match(fetchText, /### Token Rotation \(score \d+\.\d+ · read lines (\d+)-(\d+)\) · [^\s]+:\1\.\.\2/);
  assert.match(fetchText, /Unrelated Page \(https:\/\/example\.com\/miss\) -> Cache: [^\s]+/);

  // context7 needsResolution & versionNotFound include copy-pasteable /owner/repo IDs & versions and decode as GCF
  const ambig = await tools.get("context7").execute("c1", { pkg: "next", q: "routing" });
  assert.match(ambig.content[0].text, /Candidate: \/vercel\/next\.js · versions: v15\.1\.8, v14\.3\.0/);
  assert.match(ambig.content[0].text, /Candidate: \/nextauthjs\/next-auth · versions: v5\.0\.0/);
  assert.equal(decodeGeneric(ambig.content[0].text).needsResolution, true);

  const verMiss = await tools.get("context7").execute("c2", { lib: "next", q: "routing", ver: "9.9.9" });
  assert.match(verMiss.content[0].text, /Candidate: \/vercel\/next\.js · versions: v15\.1\.8, v14\.3\.0/);
  assert.equal(decodeGeneric(verMiss.content[0].text).versionNotFound, true);

  // web_lookup source:'npm' returns invalid_input pointing to context7 / web_search
  const npmRes = await tools.get("web_lookup").execute("l1", { source: "npm", query: "zod" });
  assert.equal(npmRes.isError, true);
  assert.equal(npmRes.details.failureClass, "invalid_input");
  assert.match(npmRes.content[0].text, /context7.*web_search/i);
});

test("tooltap tools control prepareArguments normalizes name/tool->request and args/params->arguments, failing closed on contradiction", async () => {
  const registered = new Map();
  const handlers = new Map();
  const fakePi = {
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(def) { registered.set(def.name, def); },
    registerCommand() {},
    getAllTools() { return [...registered.values()]; },
    getActiveTools() { return [...registered.keys()]; },
    setActiveTools() {},
    appendEntry() {},
  };
  tooltapExtension(fakePi, {
    userConfigOverride: { defaults: { access: "on-demand" }, tools: {} },
    cwd: process.cwd(),
    projectTrusted: false,
  });
  for (const fn of handlers.get("session_start") ?? []) {
    await fn({}, { cwd: process.cwd(), hasUI: false, sessionManager: { getBranch: () => [] } });
  }

  const toolsControl = registered.get("tools");
  assert.ok(toolsControl, "tools control must be registered");
  assert.deepEqual(toolsControl.prepareArguments({ name: "context7", args: { library: "zod" } }), {
    request: "context7",
    arguments: { library: "zod" },
  });
  assert.deepEqual(toolsControl.prepareArguments({ tool: "web_search", params: { query: "pi" } }), {
    request: "web_search",
    arguments: { query: "pi" },
  });
  assert.throws(
    () => toolsControl.prepareArguments({ request: "context7", name: "web_search" }),
    /conflicting 'name'/,
  );
  assert.throws(
    () => toolsControl.prepareArguments({ request: "context7", arguments: { a: 1 }, args: { a: 2 } }),
    /conflicting 'args'/,
  );
});

test("refs & lsp_validate wire normalizeRefsArgs / normalizeLspValidateArgs in prepareArguments and execute, and shared exports bash/jobs/codemode normalizers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-refs-lsp-norm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "notes.txt"), "hello\n");

  const registered = new Map();
  const fakePi = { registerTool(def) { registered.set(def.name, def); } };
  registerRefsTool(fakePi);
  registerLspValidateTool(fakePi);

  const refsTool = registered.get("refs");
  const lspTool = registered.get("lsp_validate");
  assert.equal(typeof refsTool.prepareArguments, "function");
  assert.equal(typeof lspTool.prepareArguments, "function");

  assert.deepEqual(
    refsTool.prepareArguments({ path: "src/a.ts", symbol: "fn", include: "callers", root: dir, count: 8, expect: "0 callers" }),
    { target: "src/a.ts:fn", include: ["callers"], cwd: dir, limit: 8 },
  );
  assert.deepEqual(
    refsTool.prepareArguments({ from: "src/a.ts", to: "src/b.ts", workdir: dir }),
    { target: "src/a.ts", bridgeTo: "src/b.ts", cwd: dir },
  );
  assert.throws(() => refsTool.prepareArguments({ target: "src/a.ts", bridgeTo: "src/b.ts", to: "src/c.ts" }), /conflicting 'to'/);

  assert.deepEqual(
    lspTool.prepareArguments({ target: "notes.txt", warnings: true, workdir: dir, count: 5 }),
    { paths: ["notes.txt"], includeWarnings: true, cwd: dir, limit: 5 },
  );
  const lspRes = await lspTool.execute("lsp-alias", { target: "notes.txt", workdir: dir, count: 5 }, undefined, undefined, { cwd: dir });
  assert.equal(lspRes.details.files[0].status, "unsupported");

  // Unified shell/jobs/codemode normalizers exported from canonical shared/intent-normalizer.ts
  assert.deepEqual(normalizeJobsArgs({ jobId: "job-1", tail: 10, until: "READY" }), { id: "job-1", lines: 10, untilMatch: "READY" });
  assert.deepEqual(normalizeCodemodeArgs({ script: "return 1", runtime: "py", bg: true }), { code: "return 1", interpreter: "python3", background: true });
});
