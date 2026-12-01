import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { registerGrepTool, __grepInternals } from "../src/tools/grep.ts";
import { getEncoding } from "js-tiktoken";
import { snapshots, computeTag } from "../src/core/snapshot-store.ts";
import { validateToolArguments } from "@earendil-works/pi-ai";

import { prepareSourceAuthority } from "../src/core/source-authority.ts";
for (const { indexed, complete } of [{ indexed: false, complete: true }, { indexed: true, complete: true }, { indexed: true, complete: false }]) {
  test(`FILE ${indexed ? "indexed cross-file candidates" : "module sites"} are evidence with ${complete ? "complete" : "partial"} coverage and no code declaration`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-file-evidence-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".git"));
    const path = join(root, "side-effect.ts"), source = 'import "./setup";\n';
    writeFileSync(path, source);
    let tool;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      assert.equal(request.operation, "pi_nav_search");
      return { text: `FILE side-effect.ts\n${indexed ? "indexed dependency; destination candidate, binding unverified" : "import side-effect.ts:1"}\n1:${source.trimEnd()}`, sourceRoot: root,
        sourceSnapshots: [{ canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" }],
        structured: { schemaVersion: 1, operation: request.operation,
          data: { kind: "file", mode: "ranked", matches: [], fileFactsReturned: indexed ? 0 : 1, fileFactsRemaining: 0,
            indexedFileFactsReturned: indexed ? 1 : 0,
            sourceRows: [{ path: "side-effect.ts", line: 1, text: source.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] },
          completeness: { complete, returned: 0, total: 0 }, diagnostics: [] } };
    } });
    const result = await tool.execute("file-sites", { target: "side-effect.ts" }, undefined, undefined, { cwd: root });
    assert.match(result.content[0].text, /Ranked file inspection/);
    assert.match(result.content[0].text, indexed ? /0 module site\(s\).*1 indexed cross-file candidate/ : /1 module site/);
    if (indexed) assert.match(result.content[0].text, /binding unverified/);
    assert.match(result.content[0].text, /Live source authority/);
    assert.doesNotMatch(result.content[0].text, /zero visible ranked matches|Retry explicitly with visibility:'all'/);
    assert.doesNotMatch(result.details.envelope.summary, /zero matches|Exact search/);
    assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4000);
  });
}

test("oversized matches retain their audit contract and never issue an unscoped ranked retry", async () => {
  for (const params of [
    { pattern: "needle", paths: ["src/a.ts", "docs/policy.md"], output: "matches", syntax: "literal", visibility: "all" },
    { cursor: "grep-existing-page", contextLines: 0 },
  ]) {
    const calls = [];
    let tool;
    registerGrepTool({ registerTool: (t) => { tool = t; } }, {
      callNative: async (input) => {
        calls.push(input);
        throw new Error("[pi-nav:response_too_large] native text exceeded 131072 bytes; payload withheld");
      },
    });
    const result = await tool.execute("id", params, undefined, undefined, { cwd: "/tmp" });
    const text = result.content[0].text;
    assert.equal(calls.length, 1, "failure cannot silently change route or widen scope");
    assert.equal(calls[0].operation, "pi_nav_search");
    if (params.cursor) assert.equal(calls[0].args.cursor, params.cursor);
    else {
      assert.deepEqual(calls[0].args.paths, ["/tmp/src/a.ts", "/tmp/docs/policy.md"]);
      assert.equal(calls[0].args.output, "matches");
      assert.equal(calls[0].args.visibility, "all");
    }
    assert.match(text, params.cursor ? /ERROR: search continuation failed/ : /ERROR: exact search failed/);
    if (params.cursor) assert.match(text, /No continuation page was delivered/);
    else {
      assert.match(text, /Audit incomplete: no exact result page was delivered/);
      assert.match(text, /A ranked overview cannot replace exhaustive matches/);
    }
    assert.doesNotMatch(JSON.stringify(result), /matches_cap_fallback=|ranked overview follows/);
  }
});

test("non-cap errors keep the enriched error contract", async () => {
  for (const [params, label] of [
    [{ pattern: "x", output: "matches" }, "exact search"],
    [{ pattern: "x", output: "ranked" }, "ranked search"],
    [{ cursor: "grep-ranked-existing" }, "search continuation"],
  ]) {
    let tool;
    registerGrepTool({ registerTool: (t) => { tool = t; } }, {
      callNative: async () => { throw new Error("backend exploded"); },
    });
    const result = await tool.execute("id", params, undefined, undefined, { cwd: "/tmp" });
    assert.ok(result.content[0].text.startsWith(`ERROR: ${label} failed.`));
    assert.match(result.content[0].text, /backend exploded[\s\S]*No result page was delivered/);
    assert.doesNotMatch(result.content[0].text, /Recover: scope paths|navigation fallback was used|nothing ran/);
  }
});

test("Matches recovers unambiguous spelling but refuses conflicting intent and scope guessing", async () => {
  const calls = [];
  let tool;
  registerGrepTool({ registerTool: value => { tool = value; } }, { callNative: async input => {
    calls.push(input);
    return { text: "No matches.", structured: { schemaVersion: 1, operation: input.operation,
      data: { mode: "matches", coverage: { complete: true } },
      completeness: { returned: 0, total: 0, complete: true }, diagnostics: [] } };
  } });
  const run = params => tool.execute("compatibility-control", params, undefined, undefined, { cwd: "/tmp" });
  const recovered = await run({ query: "needle", syntax: " LITERAL ", output: " MATCHES ", paths: "/tmp/a.ts" });
  assert.notEqual(recovered.details?.envelope?.status, "error", recovered.content[0].text);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.pattern, "needle");
  assert.equal(calls[0].args.output, "matches");
  assert.equal(calls[0].args.syntax, "literal");
  assert.equal(calls[0].args.paths, "/tmp/a.ts", "the explicit scope must remain unchanged");
  for (const params of [
    { pattern: "needle", query: "other", output: "matches" },
    { cursor: "grep-retained", pattern: "needle" },
    { pattern: "needle", root: "/", output: "matches" },
  ]) {
    const refused = await run(params);
    assert.equal(refused.details?.envelope?.status, "error", refused.content[0].text);
    assert.doesNotMatch(refused.content[0].text, /incompatible_addon/);
    assert.equal(calls.filter(call => call.operation === "pi_nav_search").length, 1, "ambiguous intent and a private root override must not reach native search");
  }
  assert.deepEqual(calls.slice(1).map(call => call.operation), ["pi_nav_grep_cursor_owner"], "only retained metadata may be inspected for redundant cursor fields");
});

test("grep shares one cooperative deadline with source proof and rejects late results", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-deadline-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "a.ts");
  const source = "const needle = 1;\n";
  writeFileSync(path, source);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const [searchFinished, proofFinished, succeeds] of [[20_000, 24_000, true], [20_000, 26_000, false], [25_001, 26_000, false]]) {
    now = 0;
    const calls = [];
    let tool;
    registerGrepTool({ registerTool: value => { tool = value; } }, {
      callNative: async input => {
        calls.push(input);
        const proof = input.operation === "pi_nav_source_proof";
        now = proof ? proofFinished : searchFinished;
        return {
          text: proof ? "" : "1: const needle = 1;",
          structured: {
            schemaVersion: 1, operation: input.operation,
            data: { sourceRows: [{ path, line: 1, text: "const needle = 1;", visibility: "visible_complete", transformation: "verbatim" }], coverage: { complete: true } },
            completeness: { returned: 1, total: 1, complete: true }, diagnostics: [],
          },
          ...(proof ? { sourceSnapshots: [{ canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" }] } : {}),
        };
      },
    });
    const result = await tool.execute("id", { pattern: "needle", paths: path, syntax: "literal", output: "matches" }, undefined, undefined, { cwd: root });
    if (searchFinished < 25_000) {
      assert.equal(calls.length, 2);
      assert.equal(calls[1].operation, "pi_nav_source_proof");
      assert.equal(calls[1].timeoutMs, 5_000, "proof cannot reset the search's 25-second allowance");
    } else assert.equal(calls.length, 1, "late search results cannot start proof work");
    if (succeeds) assert.match(result.content[0].text, /Live source authority/);
    else {
      assert.match(result.content[0].text, /ERROR: exact search failed[\s\S]*grep request deadline exceeded/);
      assert.doesNotMatch(result.content[0].text, /Live source authority/);
    }
  }
});

test("ranked focus preserves the question and continuation renders the returned ranked page", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-focus-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "worker.ts");
  const source = "export function Flush() { return true; }\n";
  writeFileSync(target, source);
  const calls = [];
  const question = "sync failure retry callbacks";
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    return { text: "worker.ts\n1: export function Flush() { return true; }\nMore: cursor ranked-next", structured: {
      schemaVersion: 1, operation: "pi_nav_search", data: {
        mode: "ranked", kind: "fuzzy", query: question, scope: target, visibility: "project", cursor: "ranked-next",
        focus: { target: `${target}::Flush`, evidence: "callers", status: "exact" },
        sourceRows: [{ path: target, line: 1, text: source.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }],
      }, completeness: { complete: false, total: 2, returned: 1, reason: "budget" }, diagnostics: [],
    }, sourceSnapshots: [{ canonicalPath: target, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" }] };
  } });
  const focused = await tool.execute("focus", { pattern: question, paths: "worker.ts", output: "ranked", focus: { target: "worker.ts::Flush", evidence: "callers" } }, undefined, undefined, { cwd: root });
  assert.notEqual(focused.details.envelope.status, "error", focused.content[0].text);
  assert.equal(calls[0].args.query, question);
  assert.equal(calls[0].args.scope, target);
  assert.deepEqual(calls[0].args.focus, { target: `${target}::Flush`, evidence: ["callers"] });
  const next = await tool.execute("next", { cursor: "ranked-next" }, undefined, undefined, { cwd: root });
  assert.notEqual(next.details.envelope.status, "error", next.content[0].text);
  assert.deepEqual(calls.at(-1).args, { cursor: "ranked-next" });
  assert.match(next.content[0].text, /sync failure retry callbacks/);
  assert.match(next.content[0].text, /More: cursor ranked-next/);
  assert.match(next.content[0].text, /Live source authority/);
  assert.doesNotMatch(next.content[0].text, /No native rows were returned|No matches/);
  const beforeInvalid = calls.length;
  for (const params of [
    { pattern: question, focus: { target: "worker.ts::Flush", wrong: true } },
    { cursor: "ranked-next", focus: { target: "worker.ts::Flush" } },
  ]) {
    const rejected = await tool.execute("invalid", params, undefined, undefined, { cwd: root });
    assert.equal(rejected.details.envelope.status, "error");
  }
  assert.deepEqual(calls.slice(beforeInvalid).map(call => call.operation), ["pi_nav_grep_cursor_owner"], "invalid focus/continuation combinations may inspect metadata but never search");
});

test("ranked fitting counts the complete ordinary-text reply and grants only accepted source authority", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-fit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "work.ts");
  const rows = ['export function Withheld() { return "<|endoftext|>"; }', 'export function Accepted() { return "ok"; }'];
  const source = rows.join("\n") + "\n";
  writeFileSync(path, source);
  const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
  const ruler = getEncoding("o200k_base");
  const count = text => ruler.encode(text, [], []).length;
  // Native text fits alone; wrapper, proof footer and normalization take it over.
  let preview = `1:${rows[0]}\n` + "<|endoftext|> ".repeat(500);
  while (count(preview) < 3_980) preview += " pad";
  assert.ok(count(preview) <= 4_000);
  const origin = "grep-ranked-original-progress", next = "grep-ranked-accepted-progress";
  const preparationFailure = "Prepared connections unavailable: indexed policy or corpus listing changed; this result uses policy-admitted live navigation only.";
  const output = (text, line, cursor, handle, diagnostic) => ({ text: diagnostic ? `${text}\n${diagnostic}` : text, rankedRenderCursor: handle, sourceRoot: root, sourceSnapshots: [proof], structured: {
    schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "symbol", query: "Accepted", scope: root,
      ...(cursor ? { cursor } : {}), sourceRows: [{ path, line, text: rows[line - 1], visibility: "visible_complete", transformation: "verbatim" }] },
    completeness: { complete: !cursor, returned: 1, total: cursor ? 2 : 1 }, diagnostics: diagnostic ? [diagnostic] : [],
  } });
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    assert.equal(request.operation, "pi_nav_search", "supplied proof avoids any source rediscovery");
    if (request.args.renderRanked) {
      assert.equal(request.args.renderRanked, origin, "never refit the rejected preview's next cursor");
      assert.ok(request.args.rankedRenderAllowance < 4_000);
      assert.equal(snapshots.head(path), undefined, "oversized preview is not edit authority");
      return output(`2:${rows[1]}\nMore: cursor ${next}`, 2, next, origin, "Prepared connections unavailable in this retained live capture; no new search or enrichment was run.");
    }
    if (request.args.cursor) {
      assert.equal(request.args.cursor, next);
      return output(`1:${rows[0]}`, 1, undefined, next);
    }
    assert.equal(request.args.retainRankedRender, true);
    return output(preview + "\nMore: cursor grep-ranked-rejected-progress", 1, "grep-ranked-rejected-progress", origin, preparationFailure);
  } });
  const first = await tool.execute("first", { pattern: "Accepted", output: "RANKED" }, undefined, undefined, { cwd: root });
  assert.notEqual(first.details.envelope.status, "error", first.content[0].text);
  assert.equal(calls.length, 2);
  assert.ok(count(first.content[0].text) <= 4_000);
  assert.match(first.content[0].text, /Live source authority[\s\S]*Call normalization/);
  assert.ok(first.content[0].text.includes(preparationFailure), "render-only fitting must retain the actual preparation refusal");
  assert.ok(first.details.native.diagnostics.includes(preparationFailure));
  assert.doesNotMatch(first.content[0].text, /Prepared connections unavailable in this retained live capture/);
  assert.deepEqual([...snapshots.head(path).seenLines], [2]);
  assert.equal(first.details.native.data.cursor, next);
  assert.doesNotMatch(JSON.stringify(first), /rankedRender|grep-ranked-original-progress|grep-ranked-rejected-progress/);
  const page = await tool.execute("page", { cursor: next }, undefined, undefined, { cwd: root });
  const replay = await tool.execute("replay", { cursor: next }, undefined, undefined, { cwd: root });
  assert.equal(page.content[0].text, replay.content[0].text);
  assert.ok(count(page.content[0].text) <= 4_000);
  assert.deepEqual([...snapshots.head(path).seenLines].sort(), [1, 2], "withheld rows can arrive on a later accepted page");
});

test("ranked empty budget refit preserves certified saved live output without new collection", async t => {
  for (const mode of ["empty-refit", "exhaustion"]) await t.test(mode, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-empty-refit-live-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "work.ts");
    const rows = ["export function Withheld() { return 1; }", "export function Live() { return 2; }"];
    const source = rows.join("\n") + "\n"; writeFileSync(path, source);
    const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
    const page = (line, text) => ({ text, sourceRoot: root, sourceSnapshots: [proof], structured: {
      schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "fuzzy", query: "Live", scope: root,
        sourceRows: [{ path, line, text: rows[line - 1], visibility: "visible_complete", transformation: "verbatim" }] },
      completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [],
    } });
    const origin = "grep-ranked-empty-refit-origin";
    const live = page(2, `2:${rows[1]}`);
    const initial = page(1, `1:${rows[0]}\n${"pressure ".repeat(4050)}\nMore: cursor grep-ranked-withheld-next`);
    initial.rankedRenderCursor = origin;
    initial.structured.data.cursor = "grep-ranked-withheld-next";
    initial.structured.data.analysis = { status: "ok", generation: 1 };
    initial.structured.completeness.complete = false;
    Object.defineProperty(initial, "liveFallback", { value: live });
    const calls = [];
    let tool;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      calls.push(request);
      assert.equal(request.operation, "pi_nav_search", "supplied snapshots certify the saved source without fetching or recollection");
      if (!request.args.renderRanked) {
        assert.equal(calls.length, 1, "the original capture is collected only once");
        return initial;
      }
      assert.equal(request.args.renderRanked, origin, "refit must preserve the rejected page's private origin");
      assert.ok(request.args.rankedRenderAllowance < 4000, "refusal is local to the reduced private allowance");
      assert.equal(snapshots.head(path), undefined, "withheld preview earns no authority");
      if (mode === "exhaustion") return initial;
      return { text: "Required source does not fit this private allowance; no progress credited.", sourceRoot: root,
        rankedRenderCursor: origin, rankedRenderUnavailable: "no coherent unit fits this projection", sourceSnapshots: [],
        structured: { schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "fuzzy", matches: [], sourceRows: [] },
          completeness: { complete: false, reason: "budget", returned: 0, total: 1 }, diagnostics: [] } };
    } });
    const result = await tool.execute("empty-refit", { pattern: "Live" }, undefined, undefined, { cwd: root });
    assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
    assert.match(result.content[0].text, /export function Live[\s\S]*Live source authority/);
    assert.match(result.content[0].text, /Prepared connections unavailable:[^\n]*(?:fitting|allowance|budget)[^\n]*saved live navigation/);
    assert.doesNotMatch(result.content[0].text, /export function Withheld|More: cursor|normal.*(?:cannot|impossible)/);
    assert.doesNotMatch(JSON.stringify(result), /grep-ranked-withheld-next|grep-ranked-empty-refit-origin|rankedRender|liveFallback/);
    assert.equal(result.details.native.data.analysis, undefined);
    assert.equal(result.details.native.data.cursor, undefined);
    assert.deepEqual([...snapshots.head(path).seenLines], [2]);
    assert.equal(calls.length, 2, "saved-live delivery needs neither fresh search nor enrichment");
    assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4000);
  });
});

test("ranked saved-live disposition preserves delivered evidence and cannot override safety refusals", async t => {
  for (const mode of ["zero", "source-free", "context-limit", "docs-only", "changed-origin", "policy-refusal", "saved-live-admission"]) await t.test(mode, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-live-disposition-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, mode === "docs-only" ? "notes.md" : "work.ts");
    const source = mode === "docs-only" ? "# Independently useful documentation\n" : "export function Live() {}\n";
    writeFileSync(path, source);
    const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
    const live = { text: `1:${source.trimEnd()}`, sourceRoot: root, sourceSnapshots: [proof], structured: {
      schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "fuzzy", sourceRows: [
        { path, line: 1, text: source.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }],
      }, completeness: { complete: true, returned: 1 }, diagnostics: [],
    } };
    const delivered = ["zero", "source-free", "context-limit", "docs-only"].includes(mode);
    const origin = "grep-ranked-disposition-origin";
    const initial = { text: delivered ? mode === "zero" ? "No ranked matches." : mode === "source-free"
      ? "Qualified indexed caller candidate; binding unverified." : mode === "context-limit"
        ? "Qualified callee candidate work.ts:1; binding unverified. Requested context remains incomplete; read work.ts:1-1."
        : live.text : "pressure ".repeat(4050),
      sourceRoot: root, sourceSnapshots: [proof], rankedRenderCursor: origin,
      structured: { schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "fuzzy",
        sourceRows: mode === "docs-only" ? live.structured.data.sourceRows : [],
        matches: mode === "source-free" ? [{ role: "caller", symbol: "Connected", binding: "unverified" }] : [],
      }, completeness: { complete: mode === "zero", reason: mode === "context-limit" ? "budget" : undefined,
        returned: 0, total: mode === "zero" ? 0 : 1 }, diagnostics: [] },
    };
    Object.defineProperty(initial, "liveFallback", { value: live });
    if (mode === "saved-live-admission") Object.defineProperty(live, "corpusAdmission", {
      value: { root, files: ["work.ts"], policyDigest: "revoked-policy", version: 1 },
    });
    const calls = [];
    let tool;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      calls.push(request);
      if (request.operation === "pi_nav_files") {
        assert.equal(mode, "saved-live-admission");
        return { text: "", structured: { schemaVersion: 1, operation: request.operation,
          data: { root, corpusPolicyVersion: 1, files: ["work.ts"], directories: [""] }, completeness: { complete: true }, diagnostics: [] } };
      }
      assert.equal(request.operation, "pi_nav_search");
      if (!request.args.renderRanked) { assert.equal(calls.length, 1); return initial; }
      assert.equal(request.args.renderRanked, origin);
      if (mode === "policy-refusal") throw new Error("[pi-nav:domain] retained policy revoked");
      return { text: "No source fits this private allowance.", sourceRoot: root, sourceSnapshots: [],
        rankedRenderCursor: mode === "changed-origin" ? "grep-ranked-wrong-origin" : origin,
        rankedRenderUnavailable: "bounded projection refused", structured: { schemaVersion: 1, operation: request.operation,
          data: { mode: "ranked", kind: "fuzzy", matches: [], sourceRows: [] },
          completeness: { complete: false, reason: "budget", returned: 0 }, diagnostics: [] } };
    } });
    const result = await tool.execute(mode, { pattern: "Connected" }, undefined, undefined, { cwd: root });
    if (delivered) {
      assert.equal(result.details.envelope.status, mode === "zero" ? "success" : "warning");
      assert.match(result.content[0].text, mode === "zero" ? /zero matches|zero visible ranked matches/
        : ["source-free", "context-limit"].includes(mode) ? /binding unverified/ : /Independently useful documentation[\s\S]*Live source authority/);
      assert.doesNotMatch(result.content[0].text, /saved live navigation/);
      assert.equal(calls.length, 1);
      if (mode === "context-limit") {
        assert.match(result.content[0].text, /Requested context remains incomplete; read work\.ts:1-1/);
        assert.doesNotMatch(result.content[0].text, /zero visible ranked matches|Exact search completed with zero/);
      }
      if (mode === "docs-only") assert.deepEqual([...snapshots.head(path).seenLines], [1]);
      else assert.equal(snapshots.head(path), undefined);
    } else {
      assert.equal(result.details.envelope.status, "error");
      assert.match(result.content[0].text, mode === "changed-origin" ? /changed its original progress handle/
        : mode === "policy-refusal" ? /retained policy revoked/ : /ranked corpus changed/);
      assert.doesNotMatch(result.content[0].text, /export function Live|Live source authority|saved live navigation/);
      assert.equal(snapshots.head(path), undefined, "refusal cannot commit the saved output's source");
      assert.equal(calls.filter(call => call.operation === "pi_nav_search").length, 2, "no fallback collection or enrichment");
    }
  });
});

test("ranked fitting refuses an unfit preview without granting its rows or exposing its next cursor", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-unfit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "work.ts"), source = "export const value = 1;\n";
  writeFileSync(path, source);
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async () => ({
    text: "<|endoftext|> ".repeat(1_000),
    sourceSnapshots: [{ canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" }],
    rankedRenderUnavailable: "controlled retention refusal", structured: { schemaVersion: 1, operation: "pi_nav_search",
      data: { kind: "symbol", cursor: "grep-ranked-withheld", sourceRows: [{ path, line: 1, text: source.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] },
      completeness: { complete: false, returned: 1, total: 2 }, diagnostics: [] },
  }) });
  const result = await tool.execute("unfit", { pattern: "value" }, undefined, undefined, { cwd: root });
  assert.equal(result.details.envelope.status, "error");
  assert.equal(snapshots.head(path), undefined);
  assert.doesNotMatch(JSON.stringify(result), /grep-ranked-withheld|Live source authority/);
  assert.match(result.content[0].text, /No source rows or continuation progress/);
});

test("partial ranked source verification preserves good evidence but cannot publish continuation credit", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-partial-proof-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "work.ts"), source = "export const Good = 1;\nexport const Bad = 2;\n";
  writeFileSync(path, source);
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async () => ({
    text: "1:export const Good = 1;\n2:export const Bad = 9;\n1 retained source/evidence group(s) remain; compact locators are not completed rich evidence.\nMore: cursor grep-ranked-unverified",
    sourceSnapshots: [{ canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" }],
    structured: { schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "symbol", cursor: "grep-ranked-unverified", completedGroups: 1, remainingGroups: 1,
      sourceRows: ["export const Good = 1;", "export const Bad = 9;"].map((text, index) => ({ path, line: index + 1, text, visibility: "visible_complete", transformation: "verbatim" })) },
      completeness: { complete: false, returned: 1, total: 2 }, diagnostics: [] },
  }) });
  const result = await tool.execute("partial", { pattern: "Good" }, undefined, undefined, { cwd: root });
  assert.equal(result.details.envelope.status, "warning");
  assert.match(result.content[0].text, /Good = 1[\s\S]*Live source authority[\s\S]*Continuation withheld/);
  assert.doesNotMatch(result.content[0].text, /More: cursor|group\(s\) remain|scan coverage is partial/);
  assert.equal(result.details.native.data.cursor, undefined);
  assert.equal(result.details.native.data.completedGroups, undefined);
  assert.deepEqual([...snapshots.head(path).seenLines], [1]);
});

test("oversized literal and regex ranked replies identify unavailable fitting without claiming retries", async () => {
  for (const syntax of ["literal", "regex"]) {
    let tool, calls = 0;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      calls++;
      assert.equal(request.args.retainRankedRender, undefined);
      return { text: "pressure ".repeat(4050), structured: { schemaVersion: 1, operation: "pi_nav_search",
        data: { mode: "ranked", kind: syntax === "literal" ? "content" : "regex", sourceRows: [] },
        completeness: { complete: true, returned: 1 }, diagnostics: [] } };
    } });
    const result = await tool.execute("unfit-audit", { pattern: "needle", syntax }, undefined, undefined, { cwd: process.cwd() });
    assert.equal(calls, 1);
    assert.equal(result.details.envelope.status, "error");
    assert.match(result.content[0].text, /no render-only retry was dispatched[\s\S]*output:'matches'/);
    assert.doesNotMatch(result.content[0].text, /reached its bounded fitting limit/);
    assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4000);
  }
});

test("ranked fitting evaluates its last dispatched refit before declaring attempt exhaustion", async () => {
  let tool, refits = 0;
  const origin = "grep-ranked-stable-origin";
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    if (request.args.renderRanked) { assert.equal(request.args.renderRanked, origin); refits++; }
    return { text: refits === 1 ? "accepted final composition" : "pressure ".repeat(4050), rankedRenderCursor: origin,
      structured: { schemaVersion: 1, operation: "pi_nav_search", data: { mode: "ranked", kind: "fuzzy", sourceRows: [] },
        completeness: { complete: true, returned: 0 }, diagnostics: [] } };
  } });
  const result = await tool.execute("last-fit", { pattern: "where does this operation happen" }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(refits, 1);
  assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
  assert.match(result.content[0].text, /accepted final composition/);
});

test("ranked backend failure diagnostics obey the whole-reply ceiling too", async () => {
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async () => { throw new Error("failure detail ".repeat(3_000)); } });
  const result = await tool.execute("failure", { pattern: "Accepted" }, undefined, undefined, { cwd: process.cwd() });
  assert.equal(result.details.envelope.status, "error");
  assert.match(result.content[0].text, /detailed diagnostic was withheld/);
  assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4_000);
});

test("candidate Grep attaches only admitted same-output YAML and certifies it after the final guard", t => {
  const scratch = fileURLToPath(new URL("../../../.tmp/", import.meta.url));
  mkdirSync(scratch, { recursive: true });
  const directory = realpathSync(mkdtempSync(join(scratch, "grep-captured-docs-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Controlled handler tests: bypass prepared-worker orchestration, not the real admission/certification owners.
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import * as fs from 'node:fs';
    import * as fsp from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import { join } from 'node:path';
    const directory = ${JSON.stringify(directory)};
    process.env.HOME = join(directory, 'home');
    fs.mkdirSync(process.env.HOME);
    const bridgeURL = ${JSON.stringify(new URL("../src/core/pi-nav-native.ts", import.meta.url).href)};
    const actualBridge = await import(bridgeURL);
    mock.module(bridgeURL, { namedExports: { ...actualBridge,
      callAnalysisNavigation: (request, project, call) => call(request),
      callPiNav: () => { throw Error('POISON default native transport'); },
    } });
    let target, asyncTargetReads = 0, syncTargetReads = 0;
    const { default: ignoredFs, ...fsExports } = fs;
    const { default: ignoredFsp, ...fspExports } = fsp;
    mock.module('node:fs', { namedExports: { ...fsExports, openSync(path, ...rest) { if (path === target) syncTargetReads++; return fs.openSync(path, ...rest); } } });
    mock.module('node:fs/promises', { namedExports: { ...fspExports, open(path, ...rest) { if (path === target) asyncTargetReads++; return fsp.open(path, ...rest); } } });
    let certificationUnavailable = false;
    const authorityURL = ${JSON.stringify(new URL("../src/core/source-authority.ts", import.meta.url).href)};
    const actualAuthority = await import(authorityURL);
    mock.module(authorityURL, { namedExports: { ...actualAuthority, prepareSourceAuthority: options => {
      if (certificationUnavailable && options.nativeText === '') throw Error('controlled optional certification unavailable');
      return actualAuthority.prepareSourceAuthority(options);
    } } });
    const { registerGrepTool } = await import(${JSON.stringify(new URL("../src/tools/grep.ts", import.meta.url).href)});
    const { snapshots, computeTag } = await import(${JSON.stringify(new URL("../src/core/snapshot-store.ts", import.meta.url).href)});
    let now = 0;
    mock.method(performance, 'now', () => now);
    const hash = text => createHash('sha256').update(text).digest('hex').toUpperCase();
    const codeText = 'export function Queue() { return true; }\\n';
    const evidenceRow = (path, line, text) => ({ path, line, text, visibility: 'visible_complete', transformation: 'verbatim' });
    const snapshot = (path, text) => ({ canonicalPath: path, text, rawDigest: hash(text), lineEnding: 'lf', bom: false });
    const setup = (name, options = {}) => {
      const root = join(directory, name);
      fs.mkdirSync(root);
      fs.mkdirSync(join(root, '.git'));
      const file = options.qualified ? 'work.cpp' : 'work.ts';
      const text = options.qualified ? 'void Queue::run() { return; }\\n' : codeText;
      fs.writeFileSync(join(root, file), text);
      fs.writeFileSync(join(root, 'other.ts'), 'export const other = 1;\\n');
      const docText = '---\\ntitle: Queue policy\\ncode: ' + (options.unmatched ? 'other.ts' : file + (options.qualified ? '::' + (options.wrongOwner ? 'Other::run' : 'Queue::run') : '')) + '\\n---\\n# Queue policy\\nRetry retains queued work.\\n';
      fs.writeFileSync(join(root, 'guide.md'), docText);
      if (options.wrongHash) fs.writeFileSync(join(root, 'work.ts'), 'export function Queue() { return false; }\\n');
      return { root, docText, options, file, codeText: text };
    };
    const run = async (fixture, overrides = {}) => {
      now = 0;
      const { root, docText, file, codeText } = fixture;
      const options = { ...fixture.options, ...overrides };
      certificationUnavailable = Boolean(options.certificationFailure);
      const doc = join(root, 'guide.md');
      target = join(root, file);
      asyncTargetReads = syncTargetReads = 0;
      let corpusCalls = 0;
      const operations = [];
      const rows = options.missingCodeSnapshot ? [] : [evidenceRow(file, 1, codeText.trimEnd())];
      if (!options.missingDocSnapshot) rows.push(evidenceRow('guide.md', 5, '# Queue policy'));
      if (options.shownYaml) rows.push(evidenceRow('guide.md', 3, 'code: ' + file));
      const nativeText = (options.padding ?? '') + file + '\\n1:' + codeText.trimEnd() + '\\nguide.md\\n5:# Queue policy' + (options.shownYaml ? '\\n3:code: ' + file : '');
      const output = { text: nativeText, sourceRoot: root, structured: {
        schemaVersion: 1, operation: 'pi_nav_search', data: {
          kind: options.kind ?? 'fuzzy', mode: 'ranked', query: 'queued work', scope: root,
          matches: [{ role: 'definition', symbol: options.qualified ? 'Queue::run' : 'Queue', location: { path: file, start: 1, end: 1 } },
            { role: 'definition', symbol: 'Queue policy', location: { path: 'guide.md', start: 5, end: 6 } }],
          sourceRows: rows, ...(options.structuredOverflow ? { padding: 'x'.repeat(256 * 1024) } : {}),
        }, completeness: { complete: true, returned: 2, total: 2 }, diagnostics: [],
      }, sourceSnapshots: [...(!options.missingCodeSnapshot ? [snapshot(target, codeText)] : []), ...(!options.missingDocSnapshot ? [snapshot(doc, docText)] : [])] };
      if (options.badDocDigest) output.sourceSnapshots[1].rawDigest = '0'.repeat(64);
      let tool;
      registerGrepTool({ registerTool(value) { tool = value; } }, {
        ...(options.optIn === false ? {} : { analysisProject: { root, directory: join(root, 'unused-store') } }),
        callNative: async request => {
          operations.push(request.operation);
          if (request.operation === 'pi_nav_search') return output;
          if (request.operation === 'pi_nav_symbol_range') {
            assert.equal(request.args.path, 'work.cpp');
            assert.equal(request.args.name, options.wrongOwner ? 'Other::run' : 'Queue::run');
            assert.equal(request.args.capturedSource.text, codeText);
            return { structured: { data: { basis: 'supplied', suppliedSourceHash: hash(codeText).toLowerCase(), path: file,
              status: options.wrongOwner ? 'absent' : 'found', definition: { name: 'Queue::run', kind: 'function', bodyStart: 1, bodyEnd: 1 },
            } } };
          }
          if (request.operation === 'pi_nav_source_proof') {
            assert.deepEqual(request.args.paths, [doc], 'only displayed document bytes are revalidated');
            return { text: '', structured: { schemaVersion: 1, operation: request.operation, data: {}, completeness: { complete: true }, diagnostics: [] }, sourceSnapshots: [snapshot(doc, fs.readFileSync(doc, 'utf8'))] };
          }
          assert.equal(request.operation, 'pi_nav_files', 'source proof is limited to accepted documentation; file mentions need no selector transport');
          assert.equal(request.root, root);
          assert.equal(request.args.corpusPolicy.version, 1);
          assert.ok(request.timeoutMs <= 12500, 'optional work cannot take more than half the remaining deadline');
          assert.ok(request.signal);
          corpusCalls++;
          if (options.optionalFailure) throw Error('controlled admission unavailable');
          if (options.optionalExpiry) now = 13000;
          const files = ['guide.md', file, 'other.ts'].filter(path => !(options.excluded && path === file) && !(options.finalPolicyChange && corpusCalls >= 3 && path === 'guide.md'));
          return { text: '', structured: { schemaVersion: 1, operation: 'pi_nav_files', data: { corpusPolicyVersion: 1, root, files, directories: [''] }, completeness: { complete: true }, diagnostics: [] } };
        },
      });
      const result = await tool.execute('controlled', options.params ?? { pattern: 'queued work', paths: root, output: 'ranked' }, undefined, undefined, { cwd: root });
      const text = result.content[0].text;
      const seen = snapshots.byTag(doc, computeTag(docText))?.seenLines ?? new Set();
      return { result, text, seen, operations, corpusCalls, asyncTargetReads, syncTargetReads };
    };

    const good = setup('good');
    const attached = await run(good, { params: { pattern: 'queued work', paths: good.root, output: 'RANKED' } });
    assert.match(attached.text, /Authored references in captured source; prose unverified/);
    assert.match(attached.text, /guide\.md:3\.\.3.*code: "work\.ts"/);
    assert.match(attached.text, /3:code: work\\.ts/);
    assert.match(attached.text, /File mention: work\\.ts/);
    assert.ok(attached.text.includes(hash(good.docText)));
    assert.ok(attached.text.includes(hash(codeText).toLowerCase()));
    assert.match(attached.text, /QMD: unavailable.*docs_lane_disabled/);
    assert.doesNotMatch(attached.text, /implements|complies/);
    assert.deepEqual([...attached.seen].sort(), [3, 5], 'only original heading plus newly displayed YAML item receive authority');
    assert.equal(attached.corpusCalls, 4, 'repeat both existing lane censuses before acceptance');
    assert.equal((attached.text.match(/Call normalization:/g) ?? []).length, 1, 'normalization is final before certification');

    const qualified = await run(setup('qualified', { qualified: true }));
    assert.match(qualified.text, /Authored references in captured source/);
    assert.match(qualified.text, /3:code: work\\.cpp::Queue::run/);
    assert.ok(qualified.seen.has(3), 'qualified YAML must reach source certification');
    assert.ok(qualified.operations.includes('pi_nav_symbol_range'), 'eligibility must pass full qualified identity to the guarded resolver');
    const wrongOwner = await run(setup('qualified-wrong-owner', { qualified: true, wrongOwner: true }));
    assert.equal(wrongOwner.seen.has(3), false);
    assert.doesNotMatch(wrongOwner.text, /3:code: work\\.cpp::Other::run/);
    const deniedQualified = await run(setup('qualified-excluded', { qualified: true, excluded: true }));
    assert.equal(deniedQualified.seen.has(3), false);
    assert.equal(deniedQualified.asyncTargetReads, 0, 'qualified candidate eligibility must not bypass admission for content');
    assert.equal(deniedQualified.syncTargetReads, 0, 'qualified candidate eligibility must not sample excluded code');
    const already = await run(setup('already'), { shownYaml: true });
    assert.equal((already.text.match(/^3:code: work\\.ts$/gm) ?? []).length, 1);
    assert.match(already.text, /YAML site already shown in this reply/);
    const uncertified = await run(setup('uncertified'), { certificationFailure: true });
    assert.match(uncertified.text, /Authored references in captured source; prose unverified/);
    assert.match(uncertified.text, /3:code: work\\.ts/);
    assert.equal(uncertified.seen.has(3), false, 'captured evidence survives certification refusal without false edit authority');
    for (const [name, options] of Object.entries({ missing: { missingDocSnapshot: true }, missingCode: { missingCodeSnapshot: true }, invalid: { badDocDigest: true }, unmatched: { unmatched: true }, stale: { wrongHash: true }, excluded: { excluded: true }, failure: { optionalFailure: true }, expiry: { optionalExpiry: true }, policy: { finalPolicyChange: true } })) {
      const check = await run(setup(name, options));
      assert.match(check.text, /export function Queue/);
      assert.match(check.text, /Authored references limited/);
      assert.match(check.text, /not a documentation-absence claim/);
      assert.equal(check.seen.has(3), false, name + ': discarded YAML must not be certified');
      if (name === 'excluded') {
        assert.equal(check.asyncTargetReads, 0, 'excluded target cannot reach the resolver content reader');
        assert.equal(check.syncTargetReads, 0, 'excluded target cannot be sampled by the code census');
      }
      if (name === 'unmatched') assert.equal(check.asyncTargetReads, 0, 'non-returned target cannot be automatically resolved');
    }
    const ordinary = await run(setup('ordinary'), { optIn: false });
    assert.match(ordinary.text, /Authored references in captured source/);
    for (const [name, options] of Object.entries({ literal: { params: { pattern: 'queued work', syntax: 'literal' } }, regex: { params: { pattern: 'queued.*work', syntax: 'regex' } }, matches: { params: { pattern: 'queued work', output: 'matches' } }, cursor: { params: { cursor: 'retained-ranked-cursor' } }, content: { kind: 'content' }, glob: { params: { pattern: 'queued work', glob: '*.ts' } }, all: { params: { pattern: 'queued work', visibility: 'all' } } })) {
      const check = await run(setup(name), options);
      assert.equal(check.corpusCalls, 0, name);
      assert.equal(check.seen.has(3), false, name);
      assert.doesNotMatch(check.text, /Authored references|QMD retrieval/);
    }

    const textGuard = setup('text-guard');
    // A 128-KiB baseline is no longer a valid ranked answer under the 4k contract.
    // Exercise transport refusal before tokenization; fitting pressure is tested above.
    const padding = 'x'.repeat(128 * 1024);
    const refused = await run(textGuard, { padding });
    assert.equal(refused.result.details.envelope.status, 'error');
    assert.match(refused.text, /response was withheld by the model-facing output safety ceiling/);
    assert.equal(refused.seen.has(3), false, 'final text rejection cannot certify new YAML');
    assert.equal(refused.seen.has(5), false, 'final text rejection cannot certify withheld code either');
    const structured = await run(setup('structured-guard'), { structuredOverflow: true });
    assert.equal(structured.result.details.envelope.status, 'error');
    assert.equal(structured.seen.has(3), false, 'final structured rejection cannot certify new YAML');
    assert.equal(structured.seen.has(5), false, 'final structured rejection cannot certify withheld code either');
    console.log('captured association, admission, snapshots, scope gates, failure retention and final-guard authority verified');
  `], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /final-guard authority verified/);
});

test("registered Grep accepts target-only, list focus and bounded shape recovery without changing matching", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-requests-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const path = join(root, "work.rs");
  writeFileSync(path, "pub fn flush() {}\n");
  let tool;
  const calls = [];
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    return { text: "No matches.", structured: { schemaVersion: 1, operation: "pi_nav_search", data: { mode: request.args.output ?? "ranked", kind: "symbol", matches: [] }, completeness: { complete: true, returned: 0, total: 0 }, diagnostics: [] } };
  } });
  const run = async args => {
    const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
    const validated = validateToolArguments(tool, { id: "request", name: "grep", arguments: prepared });
    return tool.execute("request", validated, undefined, undefined, { cwd: root });
  };
  await run({ target: "work.rs:flush", focus: ["CALLERS", "callers", "documentation", "unknown"] });
  assert.equal(calls[0].root, root);
  assert.equal(calls[0].args.query, "flush");
  assert.equal(calls[0].args.kind, "symbol");
  assert.deepEqual(calls[0].args.focus, { target: `${path}::flush`, evidence: ["callers", "documentation"] });
  await run({ query: "retry work", target: "work.rs::flush", focus: "callees, documentation" });
  assert.equal(calls.at(-1).args.query, "retry work");
  assert.deepEqual(calls.at(-1).args.focus.evidence, ["callees", "documentation"]);
  const directRepaired = await tool.execute("request", { query: "retry work", target: "work.rs::flush", focus: "callees, documentation" }, undefined, undefined, { cwd: root });
  assert.match(directRepaired.content[0].text, /query → pattern/);
  await run({ target: "Worker.flush", focus: [] });
  assert.deepEqual(calls.at(-1).args.focus, { target: "Worker.flush" });
  await run({ target: "retry queued work" });
  assert.equal(calls.at(-1).args.query, "retry queued work");
  assert.equal(calls.at(-1).args.focus, undefined);
  await run({ pattern: "retry|flush", syntax: "literal", output: "matches", focus: ["callers"] });
  assert.equal(calls.at(-1).args.pattern, "retry|flush");
  assert.equal(calls.at(-1).args.syntax, "literal");
  assert.equal(calls.at(-1).args.focus, undefined);
  for (const name of ["Worker.scala", "worker.sc", "deploy.sh", "script.bats", "plainfile", "settings.oddformat"]) {
    const file = join(root, name);
    writeFileSync(file, "fixture source\n");
    await run({ target: `${name}::entry` });
    assert.equal(calls.at(-1).args.query, "entry", `${name}: file recognition must not use a language allowlist`);
    assert.equal(calls.at(-1).args.focus.target, `${file}::entry`);
  }
  await run({ target: "Namespace::Type" });
  assert.equal(calls.at(-1).args.focus.target, "Namespace::Type", "non-file qualification stays intact");
  await run({ target: "missing.rs::entry" });
  assert.equal(calls.at(-1).args.focus.target, `${join(root, "missing.rs")}::entry`, "missing recognizable paths retain existing diagnostics routing");
  const before = calls.length;
  for (const request of [{ target: "A", focus: { target: "B" } }, { focus: ["callers"] }]) {
    assert.equal((await run(request)).details.envelope.status, "error");
  }
  assert.equal((await tool.execute("request", { pattern: "a", query: "b" }, undefined, undefined, { cwd: root })).details.envelope.status, "error");
  await assert.rejects(() => run({ pattern: "a", query: "b" }));
  assert.equal(calls.length, before, "conflicting requests do not reach native search");
});

test("ranked continuation recovers only metadata-proved redundant fields through registered validation", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-cursor-recovery-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const file = join(root, "work.rs");
  writeFileSync(file, "pub fn flush() {}\n");
  const cursor = "grep-ranked-redundant-fields";
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    if (request.operation === "pi_nav_grep_cursor_owner") return { text: "", sourceRoot: root,
      structured: { schemaVersion: 1, operation: request.operation, data: { ownsCursor: true,
        rankedCursor: { query: "flush", scope: root, corpusRoot: root, visibility: "project", focus: { target: `${file}::flush`, evidence: ["callers"] } } }, completeness: { complete: true }, diagnostics: [] } };
    assert.equal(request.operation, "pi_nav_search");
    return { text: "No matches.", sourceRoot: root, structured: { schemaVersion: 1, operation: request.operation,
      data: { mode: "ranked", query: "flush", matches: [] }, completeness: { complete: true, returned: 0, total: 0 }, diagnostics: [] } };
  } });
  const run = async input => tool.execute("cursor-recovery", validateToolArguments(tool, { id: "cursor-recovery", name: "grep", arguments: input }), undefined, undefined, { cwd: root });
  assert.notEqual((await run({ cursor })).details.envelope.status, "error");
  const canonical = calls.find(call => call.operation === "pi_nav_search").args;
  for (const extra of [
    { pattern: "flush" }, { query: "flush" }, { target: "work.rs:flush" },
    { paths: root }, { paths: "." }, { paths: [root] },
    { focus: ["CALLERS", "callers", "unknown"] }, { focus: { target: "work.rs::flush" } },
    { focus: "callers", paths: [root], visibility: "PROJECT", output: "RANKED" },
    { pattern: "flush", target: "work.rs:flush", focus: { target: "work.rs:flush", evidence: "callers" } },
  ]) {
    const result = await run({ cursor, ...extra });
    assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
    assert.deepEqual(calls.filter(call => call.operation === "pi_nav_search").at(-1).args, canonical, "recovery must continue the original retained request unchanged");
    assert.match(result.content[0].text, /redundant cursor fields verified against retained request/);
    assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4000);
  }
});

test("ranked cursor recovery refuses changed or unverifiable restrictions without running a search", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-cursor-conflict-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const density = globalThis[Symbol.for("pi.agent.jeitoDensity.v1")], previousDensity = density.level;
  density.level = 2;
  t.after(() => { density.level = previousDensity; });
  writeFileSync(join(root, "work.rs"), "pub fn flush() {}\n");
  let tool, searches = 0, owns = true;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    if (request.operation === "pi_nav_grep_cursor_owner") return { text: "", sourceRoot: root,
      structured: { schemaVersion: 1, operation: request.operation, data: { ownsCursor: owns,
        ...(owns ? { rankedCursor: { query: "flush", scope: root, visibility: "project", focus: { target: `${join(root, "work.rs")}::flush`, evidence: ["callers"] } } } : {}) }, completeness: { complete: true }, diagnostics: [] } };
    searches++;
    throw new Error("conflicting continuation must not search");
  } });
  const run = async extra => tool.execute("cursor-conflict", validateToolArguments(tool, { id: "cursor-conflict", name: "grep", arguments: { cursor: "grep-ranked-conflict", ...extra } }), undefined, undefined, { cwd: root });
  for (const extra of [
    { pattern: "changed question" }, { target: "Other" }, { focus: ["callees"] },
    { paths: join(root, "work.rs") }, { visibility: "all" }, { output: "matches" },
    { case: "smart" }, { syntax: "symbol" }, { glob: "*.rs" }, { target: "work.rs" },
    { pattern: "flush", query: "different" }, { target: "work.rs:flush", focus: { target: "Other" } },
  ]) {
    const result = await run(extra);
    assert.equal(result.details.envelope.status, "error");
    assert.equal(searches, 0);
    assert.match(result.content[0].text, /cursor|disagree/);
    if (["case", "syntax", "glob"].some(key => key in extra)) {
      assert.match(result.content[0].text, /Execution: nothing ran/);
    } else {
      assert.match(result.content[0].text, /retained cursor metadata inspected/);
      assert.doesNotMatch(result.content[0].text, /nothing ran|rejected before execution/);
      assert.equal(result.details.validation.kind, "tool-call-validation");
      const ui = tool.renderResult(result, {}, { fg: (_style, text) => text, bold: text => text }, {}).render(160).join("\n");
      assert.match(ui, /retained cursor metadata inspected/);
      assert.doesNotMatch(ui, /Nothing executed|nothing ran/);
    }
  }
  owns = false;
  assert.equal((await run({ pattern: "flush" })).details.envelope.status, "error");
  assert.equal(searches, 0, "expired cursor metadata must not be approximated");
});

test("SDK-validated cursor refusal bounds rejected input without executing native work", async () => {
  let tool, calls = 0;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async () => { calls++; throw new Error("must not run"); } });
  const input = { cursor: "grep-ranked-large-input", glob: "PRIVATE_INPUT_" + "x".repeat(200_000) };
  const result = await tool.execute("large-refusal", validateToolArguments(tool, { id: "large-refusal", name: "grep", arguments: input }), undefined, undefined, { cwd: process.cwd() });
  assert.equal(calls, 0);
  assert.match(result.content[0].text, /Execution: nothing ran/);
  assert.ok(JSON.stringify(result.details).length < 2_000);
  assert.ok(!JSON.stringify(result).includes(input.glob));
  assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4_000);
});

test("cursor recovery preserves native integrity and deadline failures as execution failures", async () => {
  for (const reason of ["[pi-nav:malformed_output] ranked cursor descriptor is invalid", "[pi-nav:deadline] cursor lookup deadline exceeded", "[pi-nav:domain] cursor is unknown, expired, or evicted"]) {
    let tool, calls = 0;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      calls++;
      assert.equal(request.operation, "pi_nav_grep_cursor_owner");
      throw new Error(reason);
    } });
    const input = { cursor: "grep-ranked-native-failure", pattern: "flush" };
    const result = await tool.execute("cursor-error", validateToolArguments(tool, { id: "cursor-error", name: "grep", arguments: input }), undefined, undefined, { cwd: process.cwd() });
    assert.equal(calls, 1);
    assert.equal(result.details.envelope.status, "error");
    assert.equal(result.details.validation, undefined);
    assert.match(result.content[0].text, /ERROR: search continuation failed/);
    assert.ok(result.content[0].text.includes(reason));
    assert.doesNotMatch(result.content[0].text, /INVALID CALL/);
  }
});

test("registered owned Matches cursors refuse repeated requests without reporting corrupt ranked metadata", async () => {
  const cursor = "grep-0123456789abcdef01234567", calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    if (request.operation === "pi_nav_grep_cursor_owner") return { text: "", structured: {
      schemaVersion: 1, operation: request.operation, data: { ownsCursor: true, matchesCursor: true, matchesAdmission: null },
      completeness: { complete: true }, diagnostics: [] } };
    assert.equal(request.operation, "pi_nav_search");
    assert.equal(request.args.cursor, cursor);
    return { text: "No matches.", structured: { schemaVersion: 1, operation: request.operation,
      data: { mode: "matches", coverage: { complete: true } }, completeness: { complete: true, returned: 0, total: 0 }, diagnostics: [] } };
  } });
  const run = input => tool.execute("matches-owner", validateToolArguments(tool, { id: "matches-owner", name: "grep", arguments: input }), undefined, undefined, { cwd: "/tmp" });
  const canonical = await run({ cursor });
  assert.notEqual(canonical.details.envelope.status, "error", canonical.content[0].text);
  assert.deepEqual(calls.map(call => call.operation), ["pi_nav_search"]);
  assert.deepEqual(calls[0].args, { cursor, retainMatchesRender: true });
  for (const repeated of [{ pattern: "flush", output: "matches" },
    { pattern: "flush", target: "Flush", paths: "/tmp", visibility: "project", output: "ranked", syntax: "symbol", case: "sensitive", glob: "*.rs", focus: ["callees"] },
  ]) {
    calls.length = 0;
    const refused = await run({ cursor, ...repeated });
    assert.equal(refused.details.validation?.kind, "tool-call-validation", refused.content[0].text);
    assert.equal(refused.details.envelope.status, "error");
    assert.match(refused.content[0].text, /retained cursor metadata inspected/);
    assert.doesNotMatch(refused.content[0].text, /malformed_output|ERROR: search continuation failed|fresh query from complete/);
    assert.deepEqual(calls.map(call => call.operation), ["pi_nav_grep_cursor_owner"], "valid Matches ownership must neither continue with overrides nor restart");
  }
});

test("registered complete changed-focus cursor requests dispatch fresh without weakening retained-request safety", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-complete-cursor-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const file = join(root, "work.rs");
  writeFileSync(file, "pub fn flush() {}\n");
  const cursor = "grep-ranked-old-private-request", render = "grep-ranked-new-render";
  const notice = "fresh query from complete supplied request; old cursor not consumed";
  const retained = { query: "flush", scope: root, visibility: "project", focus: { target: `${file}::flush`, evidence: ["callers"] } };
  const calls = [];
  let tool, owner = { ownsCursor: true, rankedCursor: retained }, ownerError, searchError, abortLookup, pressure = "", refits = 0;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    if (request.operation === "pi_nav_grep_cursor_owner") {
      assert.deepEqual(request.args, { cursor });
      abortLookup?.abort();
      if (ownerError) throw ownerError;
      return { text: "", sourceRoot: root, structured: { schemaVersion: 1, operation: request.operation,
        data: owner, completeness: { complete: true }, diagnostics: [] } };
    }
    assert.equal(request.operation, "pi_nav_search");
    assert.equal(request.args.cursor, undefined, "no old page may be consumed");
    if (searchError) throw searchError;
    if (request.args.renderRanked) {
      assert.equal(request.args.renderRanked, render, "fitting belongs only to the new capture");
      refits++;
    }
    return { text: "Connected evidence." + (request.args.renderRanked ? "" : pressure), sourceRoot: root, rankedRenderCursor: render,
      structured: { schemaVersion: 1, operation: request.operation, data: { mode: "ranked", kind: "symbol", matches: [] },
        completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [] } };
  } });
  const run = (input, signal) => tool.execute("complete-cursor", validateToolArguments(tool, { id: "complete-cursor", name: "grep", arguments: input }), signal, undefined, { cwd: root });
  const complete = { pattern: "flush", target: "work.rs:flush", paths: [root], focus: ["callees"], output: "ranked",
    syntax: "symbol", case: "sensitive", glob: "*.rs", visibility: "project" };
  const expected = { query: "flush", kind: "symbol", scope: root, glob: "*.rs", case: "sensitive", visibility: "project",
    expand: 2, focus: { target: `${file}::flush`, evidence: ["callees"] }, retainRankedRender: true, rankedRenderAllowance: 4000 };
  const tokens = text => getEncoding("o200k_base").encode(text, [], []).length;
  for (const request of [
    complete,
    { ...complete, pattern: undefined, target: undefined, query: "flush", paths: ".", output: " RANKED ", syntax: " SYMBOL ",
      case: " SENSITIVE ", visibility: " PROJECT ", focus: { target: "work.rs::flush", evidence: "CALLEES,callees" } },
  ]) {
    calls.length = 0;
    const result = await run({ cursor, ...request });
    assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
    assert.deepEqual(calls.map(call => call.operation), ["pi_nav_grep_cursor_owner", "pi_nav_search"]);
    assert.deepEqual(calls[1].args, expected, "the fresh query must use only normalized supplied restrictions");
    assert.equal(calls[1].root, root);
    assert.ok(result.content[0].text.includes(notice));
    assert.doesNotMatch(result.content[0].text, /old-private-request/);
    assert.ok(tokens(result.content[0].text) <= 4000);
  }
  // A different question/scope/privacy must stand on the supplied request, not the descriptor.
  const changed = await run({ cursor, ...complete, pattern: "retry queued work", target: "Other", paths: file, visibility: "all", glob: ["*.rs", "!hidden.rs"], case: "insensitive" });
  assert.notEqual(changed.details.envelope.status, "error", changed.content[0].text);
  assert.deepEqual(calls.at(-1).args, { ...expected, query: "retry queued work", scope: file, visibility: "all", glob: ["*.rs", "!hidden.rs"], case: "insensitive", focus: { target: "Other", evidence: ["callees"] } });
  for (const absent of ["exact-expired", "validated-absent"]) {
    ownerError = absent === "exact-expired" ? new Error("[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search") : undefined;
    owner = { ownsCursor: false };
    calls.length = 0;
    const result = await run({ cursor, ...complete });
    assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
    assert.deepEqual(calls.at(-1).args, expected);
    assert.ok(result.content[0].text.includes(notice));
  }
  ownerError = undefined;
  owner = { ownsCursor: true, rankedCursor: retained };
  const missing = ["pattern", "target", "paths", "visibility", "output", "syntax", "case", "glob", "focus"];
  const incomplete = missing.map(key => { const input = { ...complete }; delete input[key]; return input; });
  for (const input of [...incomplete,
    { ...complete, paths: " " }, { ...complete, paths: [] }, { ...complete, paths: [root, file] },
    { ...complete, glob: "" }, { ...complete, glob: [] }, { ...complete, focus: [] }, { ...complete, focus: ["callees", "unknown"] },
    { ...complete, focus: ["CALLERS", "callers"] }, { ...complete, syntax: "literal" }, { ...complete, output: "matches" },
    { ...complete, pattern: "another question", focus: ["callers"] },
    { ...complete, contextLines: 0 }, { ...complete, pattern: "" }, { ...complete, target: "" },
    { ...complete, query: "conflict" }, { ...complete, focus: { target: "Other", evidence: "callees" } },
  ]) {
    calls.length = 0;
    const result = await run({ cursor, ...input });
    assert.equal(result.details.envelope.status, "error", JSON.stringify(input));
    assert.equal(calls.filter(call => call.operation === "pi_nav_search").length, 0, "incomplete, unchanged or conflicting intent cannot restart");
    assert.doesNotMatch(result.content[0].text, /fresh query from complete/);
    if (calls.length) assert.match(result.content[0].text, /retained cursor metadata inspected/);
    else assert.match(result.content[0].text, /Execution: nothing ran/);
  }
  for (const fault of [
    { ownsCursor: "true", rankedCursor: retained }, { rankedCursor: retained }, { ownsCursor: false, rankedCursor: retained },
    { ownsCursor: true }, { ownsCursor: true, rankedCursor: { ...retained, scope: "relative" } },
    new Error("[pi-nav:domain] cursor ownership is ambiguous; restart the search"),
    new Error("[pi-nav:deadline] cursor lookup deadline exceeded"),
    new Error("[pi-nav:malformed_output] ranked cursor descriptor is invalid"),
    new Error("[pi-nav:domain] cursor is unknown, expired, or evicted"),
    new Error("[pi-nav:integrity] retained source identity changed"),
    new DOMException("cancelled", "AbortError"),
  ]) {
    ownerError = fault instanceof Error || fault instanceof DOMException ? fault : undefined;
    owner = ownerError ? undefined : fault;
    calls.length = 0;
    const result = await run({ cursor, ...complete });
    assert.equal(result.details.envelope.status, "error");
    assert.equal(result.details.validation, undefined, "metadata integrity/ownership failures remain execution errors");
    assert.match(result.content[0].text, /ERROR: search continuation failed/);
    assert.equal(calls.length, 1);
  }
  // An exact expired-owner error must not authorize fresh work if lookup was cancelled.
  abortLookup = new AbortController();
  ownerError = new Error("[pi-nav:domain] cursor is unknown, expired, or evicted; restart the search");
  calls.length = 0;
  const aborted = await run({ cursor, ...complete }, abortLookup.signal);
  assert.equal(aborted.details.validation, undefined);
  assert.match(aborted.content[0].text, /ERROR: search continuation failed/);
  assert.equal(calls.length, 1);
  abortLookup = undefined;
  ownerError = undefined;
  owner = { ownsCursor: true, rankedCursor: retained };
  searchError = new Error("[pi-nav:integrity] fresh search failed");
  const failedSearch = await run({ cursor, ...complete });
  assert.equal(failedSearch.details.validation, undefined);
  assert.match(failedSearch.content[0].text, /ERROR: ranked search failed/);
  searchError = undefined;
  // Calibrate an otherwise fitting standalone reply so this short notice alone forces refitting.
  const baseline = await run(complete);
  pressure = " x".repeat(3995 - tokens(baseline.content[0].text));
  const tight = await run(complete);
  assert.notEqual(tight.details.envelope.status, "error", tight.content[0].text);
  const tightTokens = tokens(tight.content[0].text);
  assert.ok(tightTokens <= 4000 && tightTokens > 3980, `discriminator must already fit tightly: ${tightTokens}`);
  assert.ok(tokens(tight.content[0].text + "\n\nCall normalization: " + notice) > 4000, "notice must be the cap-crossing difference");
  calls.length = 0;
  refits = 0;
  const fitted = await run({ cursor, ...complete });
  assert.equal(refits, 1, "the fresh notice must participate in whole-reply fitting");
  assert.notEqual(fitted.details.envelope.status, "error", fitted.content[0].text);
  assert.ok(fitted.content[0].text.includes(notice));
  assert.ok(tokens(fitted.content[0].text) <= 4000);
  assert.deepEqual(calls.map(call => call.operation), ["pi_nav_grep_cursor_owner", "pi_nav_search", "pi_nav_search"]);
  assert.equal(calls[1].args.cursor, undefined);
  assert.equal(calls[2].args.renderRanked, render);
});

test("explicit Grep matching accepts redundant targets but refuses conflicting nested or top-level targets", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-explicit-target-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "work.rs"), "pub fn needle() {}\n");
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    return { text: "No matches.", structured: { schemaVersion: 1, operation: "pi_nav_search",
      data: { mode: request.args.output ?? "ranked", matches: [] }, completeness: { complete: true, returned: 0, total: 0 }, diagnostics: [] } };
  } });
  const run = async args => tool.execute("explicit-target",
    validateToolArguments(tool, { id: "explicit-target", name: "grep", arguments: args }), undefined, undefined, { cwd: root });
  for (const request of [
    { pattern: "needle", syntax: "literal", output: "matches", paths: "work.rs", case: "sensitive", visibility: "all" },
    { pattern: "needle", syntax: "regex", output: "ranked", paths: "work.rs", case: "insensitive", visibility: "project" },
  ]) {
    await run(request);
    const baseline = calls.at(-1);
    const redundant = await run({ ...request, target: "needle" });
    assert.equal(redundant.details.envelope.status, "success", redundant.content[0].text);
    assert.deepEqual(calls.at(-1), baseline, "redundant target must not change native matching, scope or visibility");
    assert.match(redundant.content[0].text, /Call normalization: identical target and pattern kept as explicit text matching/);
    await run({ ...request, focus: { target: "needle", evidence: "callers" } });
    assert.deepEqual(calls.at(-1), baseline, "identical legacy focus.target is redundant too");
  }
  const bare = await run({ target: "needle", syntax: "literal", output: "matches" });
  assert.equal(bare.details.envelope.status, "success", bare.content[0].text);
  assert.equal(calls.at(-1).args.pattern, "needle", "bare target still supplies explicit pattern");
  const evidenceOnly = await run({ pattern: "needle", syntax: "literal", output: "matches", focus: { evidence: "callers" } });
  assert.equal(evidenceOnly.details.envelope.status, "success", evidenceOnly.content[0].text);
  assert.match(evidenceOnly.content[0].text, /ranked focus not applied to explicit text matching/);
  assert.equal(calls.at(-1).args.focus, undefined);
  for (const extra of [{ target: "different" }, { focus: { target: "different", evidence: "callers" } }]) {
    const before = calls.length;
    const rejected = await run({ pattern: "needle", syntax: "literal", output: "matches", paths: "work.rs", ...extra });
    assert.equal(rejected.details.validation.kind, "tool-call-validation");
    assert.equal(calls.length, before, "conflicting target must not execute");
    assert.match(rejected.content[0].text, /remove target/i);
    assert.match(rejected.content[0].text, /ranked/i);
    assert.match(rejected.content[0].text, /Execution: nothing ran; no project evidence was produced/);
    assert.doesNotMatch(rejected.content[0].text, /Accepted forms:|Use glob for wildcard filtering|Use output:'matches' for multiple targets/);
  }
});

test("ranked Grep prefers explanatory QMD content over a same-document metadata hit and refuses stale sections", async t => {
  const { syncQmdDocs } = await import("../src/core/qmd-docs-search.ts");
  const { readFile } = await import("node:fs/promises");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-qmd-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "docs"));
  const code = "export function Flush() { return true; }\n";
  const document = "---\ntitle: Flush policy\ncode: work.ts\n---\n# Lifecycle\n\n## Failure handling\n\nFlush preserves pending work on failure.\n";
  const path = join(root, "work.ts"), docPath = join(root, "docs/policy.md");
  writeFileSync(path, code); writeFileSync(docPath, document);
  writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { enabled: true, backend: "qmd", root: "docs", repo: "contract", indexPath: ".pi/qmd" } }));
  const hash = text => createHash("sha256").update(text).digest("hex").toUpperCase();
  const snapshot = (path, text) => ({ canonicalPath: path, text, rawDigest: hash(text), lineEnding: "lf", bom: false });
  const callNative = async request => {
    if (request.operation === "pi_nav_read") {
      const text = request.args.capturedSource.text;
      const heading = text.indexOf("# Lifecycle"), child = text.indexOf("## Failure handling");
      return { text: "", structured: { data: { basis: "supplied", suppliedSourceHash: hash(text).toLowerCase(), files: [{ sections: [
        { selector: "lifecycle#1", title: "Lifecycle", level: 1, parent: null, children: ["lifecycle/failure-handling#2"], headingStartByte: heading, headingEndByte: heading + 11, headingStartLine: 5, headingEndLine: 5, ownEndByte: child, ownEndLine: 6, subtreeEndByte: Buffer.byteLength(text), subtreeEndLine: 9 },
        { selector: "lifecycle/failure-handling#2", title: "Failure handling", level: 2, parent: "lifecycle#1", children: [], headingStartByte: child, headingEndByte: child + 19, headingStartLine: 7, headingEndLine: 7, ownEndByte: Buffer.byteLength(text), ownEndLine: 9, subtreeEndByte: Buffer.byteLength(text), subtreeEndLine: 9 },
      ] }] } } };
    }
    if (request.operation === "pi_nav_files") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: { corpusPolicyVersion: 1, root, files: ["work.ts", "docs/policy.md"], directories: ["", "docs"] }, completeness: { complete: true }, diagnostics: [] } };
    if (request.operation === "pi_nav_source_proof") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: {}, completeness: { complete: true }, diagnostics: [] }, sourceSnapshots: [snapshot(docPath, await readFile(docPath, "utf8"))] };
    assert.equal(request.operation, "pi_nav_search");
    return { text: `work.ts\n1:${code.trimEnd()}`, sourceRoot: root, structured: { schemaVersion: 1, operation: request.operation, data: { kind: "symbol", mode: "ranked", matches: [{ role: "definition", symbol: "Flush", location: { path: "work.ts", start: 1, end: 1 } }], sourceRows: [{ path: "work.ts", line: 1, text: code.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] }, completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [] }, sourceSnapshots: [snapshot(path, code)] };
  };
  // Fresh disposable local index only; no model/provider or repository preparation.
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["policy.md"], callNative });
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative });
  const request = { target: "Flush" };
  const invoke = () => tool.execute("qmd-contract", validateToolArguments(tool, { name: "grep", id: "qmd-contract", arguments: request }), undefined, undefined, { cwd: root });
  const first = await invoke();
  assert.match(first.content[0].text, /Retrieved section: docs\/policy\.md:lifecycle\/failure-handling#2/);
  assert.match(first.content[0].text, /9:Flush preserves pending work on failure/);
  assert.match(first.content[0].text, /File mention: work\.ts/);
  assert.ok(getEncoding("o200k_base").encode(first.content[0].text, [], []).length <= 4000);
  writeFileSync(docPath, document.replace("preserves pending", "drops pending"));
  const stale = await invoke();
  assert.doesNotMatch(stale.content[0].text, /9:Flush (?:preserves|drops) pending/);
  assert.match(stale.content[0].text, /omitted=1/, "the stale section is withheld; unchanged preamble evidence may remain");
  assert.match(stale.content[0].text, /export function Flush/);
  writeFileSync(docPath, document.replace("code: work.ts", "tags: [queue]"));
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["policy.md"], callNative });
  const lead = await invoke();
  assert.match(lead.content[0].text, /QMD document lead/);
  assert.match(lead.content[0].text, /Similarity is not a code association/);
  assert.match(lead.content[0].text, /9:Flush preserves pending work/);
  assert.doesNotMatch(lead.content[0].text, /File mention: work/);
});
test("ranked Grep admits section-local Markdown links by document-relative path without borrowing YAML authority", async t => {
  const { syncQmdDocs } = await import("../src/core/qmd-docs-search.ts");
  const { readFile } = await import("node:fs/promises");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-markdown-link-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git")); mkdirSync(join(root, "docs")); mkdirSync(join(root, "src/core"), { recursive: true });
  const codePath = join(root, "src/core/source-authority.ts"), docPath = join(root, "docs/management.md");
  const code = "export function proveMutation() { return true; }\n";
  const body = "The policy points at [authority](../src/core/source-authority.ts) for mutation.";
  const document = content => `---\ntitle: Mutation authority\ncode: src/core/source-authority.ts\n---\n# Ownership\n\n${content}\n`;
  writeFileSync(codePath, code); writeFileSync(docPath, document(body));
  writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { enabled: true, backend: "qmd", root: "docs", repo: "contract", indexPath: ".pi/qmd" } }));
  const hash = text => createHash("sha256").update(text).digest("hex").toUpperCase();
  const snapshot = (path, text) => ({ canonicalPath: path, text, rawDigest: hash(text), lineEnding: "lf", bom: false });
  let projectionHash = false, projectionSpan = false, projectionUnavailable = false, projectionOutside = false, projectionReference = false, projectionCapped = false, excludeCode = false, pressure = "", projectionCalls = 0;
  const callNative = async request => {
    if (request.operation === "pi_nav_read") {
      const text = request.args.capturedSource.text;
      if (request.args.includeLinks) projectionCalls++;
      if (request.args.includeLinks) {
        assert.equal(request.args.path, "docs/management.md");
        assert.equal(request.args.markdownStructure, true);
        if (projectionUnavailable) throw Error("projection unavailable");
        const marker = text.indexOf("[authority]");
        const startByte = Buffer.byteLength(text.slice(0, marker));
        const close = text.indexOf(")", marker) >= 0 ? text.indexOf(")", marker) + 1 : text.indexOf("]", marker + "[authority]".length) + 1;
        const endByte = startByte + Buffer.byteLength(text.slice(marker, close));
        const fragment = text.includes("#fragment");
        return { text: "", structured: { data: { basis: "supplied", path: "docs/management.md", suppliedSourceHash: projectionHash ? "0".repeat(64) : hash(text).toLowerCase(), files: [{ path: "docs/management.md",
          links: projectionCapped ? [] : [{ status: projectionReference ? "unresolved" : "literal", ...(projectionReference ? { reason: "reference_definition_not_resolved" } : {}),
            destination: projectionReference ? null : fragment ? "../src/core/source-authority.ts#fragment" : "../src/core/source-authority.ts", startByte: projectionSpan ? startByte + 1 : startByte, endByte,
            startLine: projectionOutside ? 2 : text.slice(0, marker).split("\n").length, endLine: projectionOutside ? 2 : text.slice(0, marker).split("\n").length }],
          linkCompleteness: { complete: !projectionCapped && !projectionReference, omittedAtLeast: projectionCapped ? 1 : 0,
            limitations: projectionCapped ? ["response_budget_cap"] : projectionReference ? ["unresolved_links"] : [] } }] } } };
      }
      const heading = text.indexOf("# Ownership");
      return { text: "", structured: { data: { basis: "supplied", suppliedSourceHash: hash(text).toLowerCase(), files: [{ sections: [
        { selector: "ownership#1", title: "Ownership", level: 1, parent: null, children: [], headingStartByte: heading, headingEndByte: heading + 11, headingStartLine: 5, headingEndLine: 5, ownEndByte: Buffer.byteLength(text), ownEndLine: text.trimEnd().split("\n").length, subtreeEndByte: Buffer.byteLength(text), subtreeEndLine: text.trimEnd().split("\n").length },
      ] }] } } };
    }
    if (request.operation === "pi_nav_files") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: { corpusPolicyVersion: 1, root, files: ["docs/management.md", ...(!excludeCode ? ["src/core/source-authority.ts"] : [])], directories: ["", "docs", "src", "src/core"] }, completeness: { complete: true }, diagnostics: [] } };
    if (request.operation === "pi_nav_source_proof") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: {}, completeness: { complete: true }, diagnostics: [] }, sourceSnapshots: await Promise.all(request.args.paths.map(async path => snapshot(path, await readFile(path, "utf8")))) };
    assert.equal(request.operation, "pi_nav_search");
    return { text: `src/core/source-authority.ts\n1:${code.trimEnd()}${pressure}`, sourceRoot: root, structured: { schemaVersion: 1, operation: request.operation,
      data: { kind: "symbol", mode: "ranked", matches: [{ role: "definition", symbol: "proveMutation", location: { path: "src/core/source-authority.ts", start: 1, end: 1 } }], sourceRows: [{ path: "src/core/source-authority.ts", line: 1, text: code.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] }, completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [] }, sourceSnapshots: [snapshot(codePath, code)] };
  };
  const sync = () => syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["management.md"], callNative });
  await sync();
  let tool; registerGrepTool({ registerTool(value) { tool = value; } }, { callNative });
  const invoke = () => tool.execute("link", { pattern: "mutation authority", target: "proveMutation" }, undefined, undefined, { cwd: root });
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = (await invoke()).content[0].text;
    assert.ok(projectionCalls > 0, "Grep must request the captured link projection");
    assert.match(answer, /Markdown link: "\.\.\/src\/core\/source-authority\.ts"/);
    assert.match(answer, /7:The policy points at \[authority\]\(\.\.\/src\/core\/source-authority\.ts\)/);
    assert.match(answer, /File mention: src\/core\/source-authority\.ts/);
    assert.match(answer, /\[docs\/management\.md#[A-F0-9]{8}\] lines (?:5\.\.7|7)/);
    assert.equal(snapshots.byTag(docPath, computeTag(await readFile(docPath, "utf8")))?.seenLines?.has(7), true);
    assert.doesNotMatch(answer, /3:code: src\/core\/source-authority\.ts/, "section-local authored site outranks doc-wide metadata");
  }
  projectionHash = true;
  const stale = (await invoke()).content[0].text;
  assert.doesNotMatch(stale, /Markdown link:/);
  assert.match(stale, /3:code: src\/core\/source-authority\.ts/, "independent YAML evidence remains available");
  projectionHash = false; projectionSpan = true;
  const badSpan = (await invoke()).content[0].text;
  assert.doesNotMatch(badSpan, /Markdown link:/);
  assert.match(badSpan, /3:code: src\/core\/source-authority\.ts/);
  projectionSpan = false; projectionOutside = true;
  const outside = (await invoke()).content[0].text;
  assert.doesNotMatch(outside, /Markdown link:/);
  assert.match(outside, /3:code: src\/core\/source-authority\.ts/, "links outside the selected section are not considered");
  projectionOutside = false;
  projectionSpan = false; projectionUnavailable = true;
  assert.match((await invoke()).content[0].text, /3:code: src\/core\/source-authority\.ts/);
  projectionUnavailable = false;
  writeFileSync(docPath, document("The policy explains mutation authority in heading metadata only.")
    .replace("title: Mutation authority", 'title: "[authority](../src/core/source-authority.ts)"'));
  await sync();
  const yamlLink = (await invoke()).content[0].text;
  assert.doesNotMatch(yamlLink, /Markdown link:/, "leading YAML is not a body-link source");
  assert.match(yamlLink, /3:code: src\/core\/source-authority\.ts/);
  writeFileSync(docPath, document(body.replace("source-authority.ts", "source-authority.ts#fragment")).replace("code: src/core/source-authority.ts", "tags: [policy]"));
  await sync();
  const fragment = (await invoke()).content[0].text;
  assert.doesNotMatch(fragment, /Markdown link:|File mention: src\/core\/source-authority\.ts/);
  assert.match(fragment, /fragment.*read|read.*fragment/i);
  writeFileSync(docPath, document("The policy points at [authority][owner] for mutation.").replace("code: src/core/source-authority.ts", "tags: [policy]"));
  await sync(); projectionReference = true;
  const unresolved = (await invoke()).content[0].text;
  assert.doesNotMatch(unresolved, /Markdown link:|File mention: src\/core\/source-authority\.ts/);
  assert.match(unresolved, /supported literal.*read/i);
  projectionReference = false; projectionCapped = true;
  const capped = (await invoke()).content[0].text;
  assert.doesNotMatch(capped, /Markdown link:/);
  assert.match(capped, /incomplete or bounded.*read/i);
  projectionCapped = false;
  writeFileSync(docPath, document(body).replace("code: src/core/source-authority.ts", "tags: [policy]"));
  await sync();
  excludeCode = true;
  const excluded = (await invoke()).content[0].text;
  assert.doesNotMatch(excluded, /Markdown link:|File mention: src\/core\/source-authority\.ts/);
  excludeCode = false;
  writeFileSync(docPath, document(`${body} This fit probe has fresh source identity.`).replace("code: src/core/source-authority.ts", "tags: [policy]"));
  await sync();
  pressure = "\n" + "<|endoftext|> ".repeat(545);
  const withheld = (await invoke()).content[0].text;
  assert.match(withheld, /export function proveMutation/);
  assert.doesNotMatch(withheld, /Markdown link:|\[docs\/management\.md#[A-F0-9]{8}\]/);
  assert.equal(snapshots.byTag(docPath, computeTag(await readFile(docPath, "utf8")))?.seenLines?.has(7) ?? false, false);
});
test("ranked Grep fits the intact real management body-link row, then falls back without crediting it", async t => {
  const { syncQmdDocs } = await import("../src/core/qmd-docs-search.ts");
  const { readFile } = await import("node:fs/promises");
  const realRow = (await readFile(new URL("../docs/management.md", import.meta.url), "utf8")).split("\n")[46];
  assert.match(realRow, /\[`src\/core\/markdown-frontmatter\.ts`\]\(\.\.\/src\/core\/markdown-frontmatter\.ts\)/);
  assert.ok(Buffer.byteLength(realRow, "utf8") > 1200, "the real authored row must exceed the metadata byte allowance");
  assert.ok(getEncoding("o200k_base").encode(realRow, [], []).length < 4000, "the real row alone fits the reference-token ceiling");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-real-markdown-link-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git")); mkdirSync(join(root, "docs")); mkdirSync(join(root, "src/core"), { recursive: true });
  const docPath = join(root, "docs/management.md"), codePath = join(root, "src/core/markdown-frontmatter.ts");
  const code = "export function proveMutation() { return true; }\n";
  const document = suffix => `---\ntitle: Frontmatter schema\ncode: src/core/markdown-frontmatter.ts\n---\n# Frontmatter schema\n\n${realRow}\n${suffix}`;
  writeFileSync(docPath, document("")); writeFileSync(codePath, code);
  writeFileSync(join(root, "docs/evidence.md"), "---\ntitle: Frontmatter schema companion\nrelated: docs/management.md\n---\n# Frontmatter schema\n\nThis companion links the frontmatter schema ownership document.\n");
  writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { enabled: true, backend: "qmd", root: "docs", repo: "contract", indexPath: ".pi/qmd" } }));
  const hash = text => createHash("sha256").update(text).digest("hex").toUpperCase();
  const snapshot = (path, text) => ({ canonicalPath: path, text, rawDigest: hash(text), lineEnding: "lf", bom: false });
  let pressure = "", retainForDocs = false, refuseRefit = false, refits = 0;
  const callNative = async request => {
    if (request.operation === "pi_nav_read") {
      const text = request.args.capturedSource.text;
      if (request.args.includeLinks) {
        const start = text.indexOf("[`src/core/markdown-frontmatter.ts`]");
        assert.ok(start >= 0);
        const startByte = Buffer.byteLength(text.slice(0, start)), endByte = Buffer.byteLength(text.slice(0, text.indexOf(")", start) + 1));
        return { text: "", structured: { data: { basis: "supplied", path: "docs/management.md", suppliedSourceHash: hash(text).toLowerCase(), files: [{ path: "docs/management.md",
          links: [{ status: "literal", destination: "../src/core/markdown-frontmatter.ts", startByte, endByte, startLine: 7, endLine: 7 }],
          linkCompleteness: { complete: true, omittedAtLeast: 0, limitations: [] } }] } } };
      }
      const heading = text.indexOf("# Frontmatter schema");
      return { text: "", structured: { data: { basis: "supplied", suppliedSourceHash: hash(text).toLowerCase(), files: [{ sections: [
        { selector: "frontmatter-schema#1", title: "Frontmatter schema", level: 1, parent: null, children: [], headingStartByte: heading, headingEndByte: heading + 20, headingStartLine: 5, headingEndLine: 5, ownEndByte: Buffer.byteLength(text), ownEndLine: text.trimEnd().split("\n").length, subtreeEndByte: Buffer.byteLength(text), subtreeEndLine: text.trimEnd().split("\n").length },
      ] }] } } };
    }
    if (request.operation === "pi_nav_files") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: { corpusPolicyVersion: 1, root, files: ["docs/management.md", "docs/evidence.md", "src/core/markdown-frontmatter.ts"], directories: ["", "docs", "src", "src/core"] }, completeness: { complete: true }, diagnostics: [] } };
    if (request.operation === "pi_nav_source_proof") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: {}, completeness: { complete: true }, diagnostics: [] }, sourceSnapshots: await Promise.all(request.args.paths.map(async path => snapshot(path, await readFile(path, "utf8")))) };
    assert.equal(request.operation, "pi_nav_search");
    if (request.args.renderRanked && refuseRefit) return { text: "Retained source unit cannot fit.", sourceRoot: root,
      rankedRenderCursor: "grep-preferred-body-link", rankedRenderUnavailable: true, sourceSnapshots: [],
      structured: { schemaVersion: 1, operation: request.operation, data: { kind: "symbol", mode: "ranked", matches: [], sourceRows: [] },
        completeness: { complete: false, returned: 0, total: 1, reason: "budget" }, diagnostics: [] } };
    if (request.args.renderRanked) { refits++; pressure = ""; }
    return { text: `src/core/markdown-frontmatter.ts\n1:${code.trimEnd()}${pressure}`, sourceRoot: root, rankedRenderCursor: retainForDocs ? "grep-preferred-body-link" : undefined, structured: { schemaVersion: 1, operation: request.operation,
      data: { kind: "symbol", mode: "ranked", matches: [{ role: "definition", symbol: "proveMutation", location: { path: "src/core/markdown-frontmatter.ts", start: 1, end: 1 } }], sourceRows: [{ path: "src/core/markdown-frontmatter.ts", line: 1, text: code.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] }, completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [] }, sourceSnapshots: [snapshot(codePath, code)] };
  };
  const sync = () => syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["management.md", "evidence.md"], callNative });
  await sync();
  let tool; registerGrepTool({ registerTool(value) { tool = value; } }, { callNative });
  const invoke = () => tool.execute("real-link", { pattern: "frontmatter schema", target: "proveMutation" }, undefined, undefined, { cwd: root });
  const visible = (await invoke()).content[0].text;
  assert.match(visible, /Markdown link: "\.\.\/src\/core\/markdown-frontmatter\.ts"/);
  assert.ok(visible.includes(`7:${realRow}`), "the real authored source row must be present without clipping");
  assert.match(visible, /\[docs\/management\.md#[A-F0-9]{8}\] lines 7/);
  assert.equal(snapshots.byTag(docPath, computeTag(await readFile(docPath, "utf8")))?.seenLines?.has(7), true);
  assert.ok(getEncoding("o200k_base").encode(visible, [], []).length <= 4000);
  writeFileSync(docPath, document("Fresh fit probe.\n"));
  await sync();
  pressure = "\n" + "<|endoftext|> ".repeat(490);
  const fallback = (await invoke()).content[0].text;
  assert.match(fallback, /3:code: src\/core\/markdown-frontmatter\.ts/, "smaller independently valid YAML survives the body-link fit failure");
  assert.doesNotMatch(fallback, /Markdown link:|7:Every canonical Markdown file/);
  assert.equal(snapshots.byTag(docPath, computeTag(await readFile(docPath, "utf8")))?.seenLines?.has(7) ?? false, false,
    "the withheld whole body row gains no source authority");
  assert.ok(getEncoding("o200k_base").encode(fallback, [], []).length <= 4000);
  retainForDocs = true;
  const requested = await tool.execute("requested-body-link", { pattern: "frontmatter schema", target: "proveMutation", focus: ["documentation"] }, undefined, undefined, { cwd: root });
  assert.ok(refits > 0, "fitting YAML must not prevent requested body-link refitting");
  assert.match(requested.content[0].text, /Markdown link:/);
  assert.ok(requested.content[0].text.includes(`7:${realRow}`));
  assert.ok(getEncoding("o200k_base").encode(requested.content[0].text, [], []).length <= 4000);
  writeFileSync(docPath, document("Fresh refusal probe.\n")); await sync();
  pressure = "\n" + "<|endoftext|> ".repeat(490); refuseRefit = true;
  const preserved = await tool.execute("body-refit-unavailable", { pattern: "frontmatter schema", target: "proveMutation", focus: ["documentation"] }, undefined, undefined, { cwd: root });
  assert.match(preserved.content[0].text, /3:code: src\/core\/markdown-frontmatter\.ts/, "unavailable refit must preserve the independently fitting association");
  assert.doesNotMatch(preserved.content[0].text, /Markdown link:/);
  assert.equal(snapshots.byTag(docPath, computeTag(await readFile(docPath, "utf8")))?.seenLines?.has(7) ?? false, false);
  assert.ok(getEncoding("o200k_base").encode(preserved.content[0].text, [], []).length <= 4000);
});
test("ranked Grep connects a retrieved doctrine's related decision to returned code only with both authored sites", async t => {
  const { syncQmdDocs } = await import("../src/core/qmd-docs-search.ts");
  const { readFile } = await import("node:fs/promises");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-authored-chain-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git")); mkdirSync(join(root, "docs/decisions"), { recursive: true }); mkdirSync(join(root, "src/core"), { recursive: true });
  const codePath = join(root, "src/core/source-authority.ts"), doctrinePath = join(root, "docs/harness-doctrine.md"), decisionPath = join(root, "docs/decisions/proof-preserving-mutation.md");
  const code = "export function proveMutation() { return true; }\n";
  const doctrine = "---\ntitle: Proof preserving mutation doctrine\nrelated: docs/decisions/proof-preserving-mutation.md\n---\n# Proof preserving mutation doctrine\n\nThe doctrine demands current source evidence before mutation.\n";
  const decision = "---\ntitle: Proof preserving mutation decision\ncode: src/core/source-authority.ts\n---\n# Proof preserving mutation decision\n\nThe decision binds live evidence to the source authority owner.\n";
  writeFileSync(codePath, code); writeFileSync(doctrinePath, doctrine); writeFileSync(decisionPath, decision);
  writeFileSync(join(root, ".pi-navigation.json"), JSON.stringify({ docs: { enabled: true, backend: "qmd", root: "docs", repo: "contract", indexPath: ".pi/qmd" } }));
  const hash = text => createHash("sha256").update(text).digest("hex").toUpperCase();
  const snapshot = (path, text) => ({ canonicalPath: path, text, rawDigest: hash(text), lineEnding: "lf", bom: false });
  let excludeDoctrine = false, pressure = "", finalDriftPath, retainForDocs = false, refits = 0;
  const callNative = async request => {
    if (request.operation === "pi_nav_read") {
      const text = request.args.capturedSource.text;
      const lines = text.split("\n");
      const heading = text.indexOf("# Proof preserving mutation");
      const title = lines.find(line => line.startsWith("# Proof preserving mutation"));
      return { text: "", structured: { data: { basis: "supplied", suppliedSourceHash: hash(text).toLowerCase(), files: [{ sections: [
        { selector: "proof-preserving-mutation#1", title: title.slice(2), level: 1, parent: null, children: [], headingStartByte: heading, headingEndByte: heading + title.length, headingStartLine: lines.findIndex(line => line.startsWith("# Proof preserving mutation")) + 1, headingEndLine: lines.findIndex(line => line.startsWith("# Proof preserving mutation")) + 1, ownEndByte: Buffer.byteLength(text), ownEndLine: lines.length - 1, subtreeEndByte: Buffer.byteLength(text), subtreeEndLine: lines.length - 1 },
      ] }] } } };
    }
    if (request.operation === "pi_nav_files") return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: { corpusPolicyVersion: 1, root, files: ["src/core/source-authority.ts", ...(!excludeDoctrine ? ["docs/harness-doctrine.md"] : []), "docs/decisions/proof-preserving-mutation.md"], directories: ["", "src", "src/core", "docs", "docs/decisions"] }, completeness: { complete: true }, diagnostics: [] } };
    if (request.operation === "pi_nav_source_proof") {
      if (finalDriftPath && request.args.paths.includes(doctrinePath) && request.args.paths.includes(decisionPath)) {
        writeFileSync(finalDriftPath, `${await readFile(finalDriftPath, "utf8")}Final proof drift.\n`);
        finalDriftPath = undefined;
      }
      return { text: "", structured: { schemaVersion: 1, operation: request.operation, data: {}, completeness: { complete: true }, diagnostics: [] }, sourceSnapshots: await Promise.all(request.args.paths.map(async path => snapshot(path, await readFile(path, "utf8")))) };
    }
    assert.equal(request.operation, "pi_nav_search");
    if (request.args.renderRanked) { refits++; pressure = ""; }
    return { text: `src/core/source-authority.ts\n1:${code.trimEnd()}${pressure}`, sourceRoot: root, rankedRenderCursor: retainForDocs ? "grep-ranked-document-budget" : undefined, structured: { schemaVersion: 1, operation: request.operation,
      data: { kind: "symbol", mode: "ranked", matches: [{ role: "definition", symbol: "proveMutation", location: { path: "src/core/source-authority.ts", start: 1, end: 1 } }], sourceRows: [{ path: "src/core/source-authority.ts", line: 1, text: code.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] }, completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [] }, sourceSnapshots: [snapshot(codePath, code)] };
  };
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  let tool; registerGrepTool({ registerTool(value) { tool = value; } }, { callNative });
  const invoke = (pattern = "proof preserving mutation") => tool.execute("authored-chain", { pattern, target: "proveMutation" }, undefined, undefined, { cwd: root });
  const result = await invoke(), text = result.content[0].text;
  assert.match(text, /docs\/harness-doctrine\.md:3\.\.3 · related: "docs\/decisions\/proof-preserving-mutation\.md"/);
  assert.match(text, /docs\/decisions\/proof-preserving-mutation\.md:3\.\.3 · code: "src\/core\/source-authority\.ts"/);
  assert.match(text, /3:related: docs\/decisions\/proof-preserving-mutation\.md/);
  assert.match(text, /3:code: src\/core\/source-authority\.ts/);
  assert.match(text, /7:The doctrine demands current source evidence/);
  assert.match(text, /7:The decision binds live evidence/);
  assert.match(text, /File mention: src\/core\/source-authority\.ts/);
  assert.match(text, /Live source authority[\s\S]*\[docs\/harness-doctrine\.md#[A-F0-9]{8}\] lines 3/);
  assert.match(text, /Live source authority[\s\S]*\[docs\/decisions\/proof-preserving-mutation\.md#[A-F0-9]{8}\] lines 3/);
  assert.ok(getEncoding("o200k_base").encode(text, [], []).length <= 4000);
  // Unrelated authored references must not consume source-validation capacity
  // needed for the already retrieved companion and returned code.
  const unrelated = Array.from({ length: 40 }, (_, index) => `docs/unrelated-${index}.md`).join(", ");
  writeFileSync(decisionPath, decision.replace("\n---\n#", `\nrelated: [${unrelated}]\n---\n#`));
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  assert.match((await invoke()).content[0].text, /Authored chain/, "irrelevant references cannot starve the admitted chain");
  writeFileSync(decisionPath, decision);
  // Drift only after retrieval and the final census, immediately before the
  // combined source proof. The decision is still current if the doctrine moves.
  const raceDoctrine = doctrine.replace("before mutation.", "before mutation. Companion proof race.");
  writeFileSync(doctrinePath, raceDoctrine);
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  finalDriftPath = doctrinePath;
  const staleCompanion = (await invoke()).content[0].text;
  assert.equal(finalDriftPath, undefined, "race must occur in the combined final proof, not an earlier capture");
  assert.match(staleCompanion, /3:code: src\/core\/source-authority\.ts/, "independently current direct decision survives companion drift");
  assert.match(staleCompanion, /preferred authored association withheld \(source or admission changed\)/);
  assert.match(staleCompanion, /\[docs\/decisions\/proof-preserving-mutation\.md#[A-F0-9]{8}\] lines 3/);
  assert.doesNotMatch(staleCompanion, /Authored chain|3:related:|\[docs\/harness-doctrine\.md#[A-F0-9]{8}\]/);
  assert.equal(snapshots.byTag(doctrinePath, computeTag(raceDoctrine))?.seenLines?.size ?? 0, 0, "stale companion receives no authority");
  writeFileSync(doctrinePath, doctrine);
  const raceDecision = decision.replace("source authority owner.", "source authority owner. Primary proof race.");
  writeFileSync(decisionPath, raceDecision);
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  finalDriftPath = decisionPath;
  const stalePrimary = (await invoke()).content[0].text;
  assert.equal(finalDriftPath, undefined);
  assert.match(stalePrimary, /export function proveMutation/);
  assert.match(stalePrimary, /Authored references limited: document source or admission changed/);
  assert.doesNotMatch(stalePrimary, /Authored chain|3:code: src\/core\/source-authority\.ts|\[docs\/decisions\/proof-preserving-mutation\.md#[A-F0-9]{8}\]/);
  assert.equal(snapshots.byTag(decisionPath, computeTag(raceDecision))?.seenLines?.has(3) ?? false, false, "stale primary receives no authority");
  writeFileSync(decisionPath, decision);
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  // Even when the first retrieved doctrine also binds code directly, prefer the
  // supported doctrine → decision → code chain over that shorter association.
  writeFileSync(doctrinePath, doctrine.replace("related:", "code: src/core/source-authority.ts\nrelated:"));
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  const competing = (await invoke("proof preserving mutation doctrine")).content[0].text;
  assert.match(competing, /Authored chain \(prose unverified\): docs\/harness-doctrine\.md:4\.\.4 related → docs\/decisions\/proof-preserving-mutation\.md:3\.\.3 code/);
  writeFileSync(doctrinePath, doctrine);
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  // The reverse edge is not a doctrine → decision edge, even though both
  // documents are current and the decision still binds the returned code.
  writeFileSync(doctrinePath, doctrine.replace("related: docs/decisions/proof-preserving-mutation.md", "tags: [mutation]"));
  writeFileSync(decisionPath, decision.replace("code: src/core/source-authority.ts", "related: docs/harness-doctrine.md\ncode: src/core/source-authority.ts"));
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  const reversed = (await invoke()).content[0].text;
  assert.doesNotMatch(reversed, /Authored chain/);
  assert.match(reversed, /File mention: src\/core\/source-authority\.ts/);
  writeFileSync(doctrinePath, doctrine); writeFileSync(decisionPath, decision);
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  writeFileSync(doctrinePath, doctrine.replace("related: docs/decisions/proof-preserving-mutation.md", "related: docs/decisions/missing.md"));
  const stale = (await invoke()).content[0].text;
  assert.doesNotMatch(stale, /Authored chain|3:related:|7:The doctrine/);
  assert.match(stale, /3:code: src\/core\/source-authority\.ts/, "stale companion leaves the direct association intact");
  writeFileSync(doctrinePath, doctrine);
  excludeDoctrine = true;
  const excluded = (await invoke()).content[0].text;
  assert.doesNotMatch(excluded, /Authored chain|3:related:/);
  assert.match(excluded, /Authored references limited:|3:code: src\/core\/source-authority\.ts/, "changed corpus cannot turn an excluded companion into a verified chain");
  excludeDoctrine = false;
  writeFileSync(decisionPath, decision.replace("code: src/core/source-authority.ts", "tags: [mutation]"));
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  const unbound = (await invoke()).content[0].text;
  assert.doesNotMatch(unbound, /Authored chain|File mention: src\/core\/source-authority/);
  assert.match(unbound, /Similarity is not a code association/);
  writeFileSync(decisionPath, decision);
  const denseDoctrine = doctrine.replace("The doctrine demands current source evidence before mutation.",
    `The doctrine demands current source evidence before mutation. ${"<|endoftext|> ".repeat(24)}`);
  writeFileSync(doctrinePath, denseDoctrine);
  await syncQmdDocs({ root: join(root, "docs"), projectRoot: root, indexPath: join(root, ".pi/qmd"), repo: "local/contract", paths: ["harness-doctrine.md", "decisions/proof-preserving-mutation.md"], callNative });
  pressure = "\n" + "<|endoftext|> ".repeat(470);
  const withheld = (await invoke()).content[0].text;
  assert.match(withheld, /export function proveMutation/);
  assert.match(withheld, /3:code: src\/core\/source-authority\.ts/, "direct authored association must survive chain-only fit failure");
  assert.match(withheld, /File mention: src\/core\/source-authority\.ts/);
  assert.match(withheld, /Coverage: direct only; complete chain withheld by reply allowance/);
  assert.match(withheld, /\[docs\/decisions\/proof-preserving-mutation\.md#[A-F0-9]{8}\] lines 3/);
  assert.doesNotMatch(withheld, /Authored chain|3:related:|\[docs\/harness-doctrine\.md#[A-F0-9]{8}\]/);
  assert.equal(snapshots.byTag(doctrinePath, computeTag(denseDoctrine))?.seenLines?.size ?? 0, 0, "withheld companion cannot gain edit authority");
  assert.ok(getEncoding("o200k_base").encode(withheld, [], []).length <= 4000);
  // A fitting code-only page must still refit when it displaces explicitly
  // requested authored evidence. Ordinary optional attachment remains optional.
  retainForDocs = true;
  pressure = "\n" + "<|endoftext|> ".repeat(500);
  const count = value => getEncoding("o200k_base").encode(value, [], []).length;
  while (count(`src/core/source-authority.ts\n1:${code.trimEnd()}${pressure}`) < 3780) pressure += " pad";
  const ordinary = await invoke();
  assert.equal(refits, 0, "the code-only control already fits");
  assert.match(ordinary.content[0].text, /Documentation attachment withheld/);
  const requested = await tool.execute("requested-docs-fit", { pattern: "proof preserving mutation", target: "proveMutation", focus: ["documentation"] }, undefined, undefined, { cwd: root });
  assert.ok(refits > 0, "explicit documentation must get a retained fitting opportunity");
  assert.match(requested.content[0].text, /3:code: src\/core\/source-authority\.ts/);
  assert.match(requested.content[0].text, /export function proveMutation/);
  assert.ok(count(requested.content[0].text) <= 4000);
});

test("matches retained-page refit counts the complete composed reply and grants only accepted source authority", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-matches-fit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "audit.ts");
  const rows = ['export function Withheld() { return "<|endoftext|>"; }', 'export function Accepted() { return "ok"; }'];
  const source = rows.join("\n") + "\n";
  writeFileSync(path, source);
  const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
  const ruler = getEncoding("o200k_base");
  const count = text => ruler.encode(text, [], []).length;
  // Premise: the FULL native preview, cursor line included, fits the whole-reply
  // ceiling alone; only the composed reply (authority footer + normalization
  // wrapper) breaks it. A native-only counter would accept this page untouched,
  // so the refit below can only be explained by composed counting.
  const origin = "grep-matches-original-progress", rejected = "grep-matches-rejected-progress", next = "grep-matches-accepted-progress";
  const cursorLine = `More: cursor ${rejected}`;
  let native = `1:${rows[0]}\n2:${rows[1]}\n` + "<|endoftext|> ".repeat(500);
  while (count(`${native}\n${cursorLine}`) < 3_985) native += " pad";
  const nativeTokens = count(`${native}\n${cursorLine}`);
  assert.ok(nativeTokens <= 4_000, `full native preview alone fits the ceiling (${nativeTokens})`);
  const composedTokens = count(`${native}\n${cursorLine}\n\nLive source authority\n[audit.ts#ABCDEF01] lines 1\n\nCall normalization: grep output "MATCHES" → "matches".`);
  assert.ok(composedTokens > 4_000, `only the composed reply breaks the ceiling (${composedTokens})`);
  const groupFor = line => ({ path: "audit.ts", owner: { kind: "function", name: "Accepted", start: 2, end: 2 }, outline: [],
    matches: [{ path: "audit.ts", line, text: rows[line - 1], spans: [{ startByte: 0, endByte: 8, startColumn: 0, endColumn: 8 }], role: "usage", enrichment: "complete" }] });
  const output = (text, line, cursor, handle) => ({ text, matchesRenderCursor: handle, sourceRoot: root, sourceSnapshots: [proof], structured: {
    schemaVersion: 1, operation: "pi_nav_search", data: { mode: "matches", pattern: "Accepted",
      ...(cursor ? { cursor } : {}), coverage: { complete: true, more: Boolean(cursor) },
      groups: [groupFor(line)],
      sourceRows: [{ path, line, text: rows[line - 1], visibility: "visible_complete", transformation: "verbatim" }] },
    completeness: { complete: true, returned: 1, total: cursor ? 2 : 1 }, diagnostics: [],
  } });
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    assert.equal(request.operation, "pi_nav_search", "supplied proof avoids any source rediscovery");
    if (request.args.renderMatches) {
      assert.equal(request.args.renderMatches, origin, "never refit the rejected preview's next cursor");
      assert.ok(Number.isInteger(request.args.matchesRenderBytes) && request.args.matchesRenderBytes > 0 && request.args.matchesRenderBytes < 16_000,
        `refit bytes narrow the native page wall (${request.args.matchesRenderBytes})`);
      assert.equal(snapshots.head(path), undefined, "oversized preview is not edit authority");
      // A real byte fitter cannot shrink this page until its allowance is below
      // the bytes already rendered. Unused 16k capacity is not rendered evidence.
      if (request.args.matchesRenderBytes >= Buffer.byteLength(`${native}\n${cursorLine}`)) {
        return output(`${native}\n${cursorLine}`, 1, rejected, origin);
      }
      return output(`2:${rows[1]}\nMore: cursor ${next}`, 2, next, origin);
    }
    if (request.args.cursor) {
      assert.equal(request.args.cursor, next);
      assert.equal(request.args.retainMatchesRender, true, "matches continuation keeps the retained flag");
      return output(`1:${rows[0]}`, 1, undefined, undefined);
    }
    assert.equal(request.args.retainMatchesRender, true);
    return output(`${native}\n${cursorLine}`, 1, rejected, origin);
  } });
  const first = await tool.execute("first", { pattern: "Accepted", paths: path, output: "MATCHES", syntax: "literal" }, undefined, undefined, { cwd: root });
  assert.notEqual(first.details.envelope.status, "error", first.content[0].text);
  assert.equal(first.details.envelope.status, "success");
  assert.equal(calls.length, 2, "initial retained page plus one byte-refit");
  assert.ok(count(first.content[0].text) <= 4_000, `complete composed reply fits (${count(first.content[0].text)} tokens)`);
  assert.match(first.content[0].text, /Call normalization:/, "the normalization notice is inside the counted reply");
  assert.match(first.content[0].text, /2:export function Accepted\(\) \{ return "ok"; \}/);
  assert.match(first.content[0].text, /Live source authority[\s\S]*\[audit\.ts#[A-F0-9]{8}\] lines 2/);
  assert.doesNotMatch(first.content[0].text, /grep-matches-rejected-progress|grep-matches-original-progress/);
  assert.deepEqual(first.details.callNormalizations, ['grep output "MATCHES" → "matches"']);
  assert.equal(first.details.native.data.cursor, next, "the accepted page's cursor is coherent with the delivered source");
  assert.equal(first.details.native.data.mode, "matches");
  assert.equal(first.details.native.data.groups.length, 1);
  assert.equal(first.details.native.data.groups[0].path, "audit.ts");
  assert.equal(first.details.native.data.groups[0].matches[0].line, 2, "delivered groups stay on the accepted refit page");
  assert.equal(first.details.native.data.sourceRows[0].line, 2, "groups and sourceRows stay coherent on the same accepted page");
  assert.deepEqual([...snapshots.head(path).seenLines], [2], "only the accepted refit page receives source authority");
  assert.doesNotMatch(JSON.stringify(first), /matchesRenderCursor|renderMatches|retainMatchesRender|grep-matches-original-progress|grep-matches-rejected-progress/);
  const page = await tool.execute("page", { cursor: next, contextLines: 1 }, undefined, undefined, { cwd: root });
  const replay = await tool.execute("replay", { cursor: next, contextLines: 1 }, undefined, undefined, { cwd: root });
  assert.equal(page.content[0].text, replay.content[0].text, "the accepted cursor is replayable and never rejected");
  assert.ok(count(page.content[0].text) <= 4_000);
  assert.equal(calls.at(-1).args.cursor, next);
  assert.equal(calls.at(-1).args.contextLines, 1, "contextLines are forwarded on the matches continuation");
  assert.deepEqual([...snapshots.head(path).seenLines].sort(), [1, 2], "withheld rows can arrive on the accepted continuation page");
});
test("oversized unknown grep parameters are rejected early with a bounded reply and no native work", async () => {
  let tool, calls = 0;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async () => { calls++; throw new Error("POISON native"); } });
  const unknown = "unknown ".repeat(5000);
  const result = await tool.execute("unknown-cap", { pattern: "needle", [unknown]: "x" }, undefined, undefined, { cwd: "/tmp" });
  assert.equal(calls, 0, "early validation rejects before any native execution");
  assert.equal(result.details.envelope.status, "error");
  assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length <= 4_000, "the rejection reply stays under the whole-reply ceiling");
  assert.doesNotMatch(result.content[0].text, /ERROR: exact search failed/, "this is an early validation refusal, not a runtime failure");
});

test("matches refit fails closed on a missing or changing origin and grants no source authority", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-matches-fail-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "audit.ts");
  const source = "export function Only() { return 1; }\n";
  writeFileSync(path, source);
  const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
  const pressure = "<|endoftext|> ".repeat(1_000);
  const page = (cursor, handle) => ({ text: pressure + (cursor ? `\nMore: cursor ${cursor}` : ""), ...(handle ? { matchesRenderCursor: handle } : {}), sourceRoot: root, sourceSnapshots: [proof],
    structured: { schemaVersion: 1, operation: "pi_nav_search", data: { mode: "matches", pattern: "Only",
      ...(cursor ? { cursor } : {}), coverage: { complete: true, more: Boolean(cursor) },
      sourceRows: [{ path, line: 1, text: source.trimEnd(), visibility: "visible_complete", transformation: "verbatim" }] },
      completeness: { complete: true, returned: 1, total: 2 }, diagnostics: [] } });

  // Missing origin: an oversized page without a private handle can never refit.
  {
    let tool, calls = 0;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      calls++;
      assert.equal(request.args.retainMatchesRender, true);
      return page("grep-matches-unlisted");
    } });
    const result = await tool.execute("missing", { pattern: "Only", paths: path, output: "matches", syntax: "literal" }, undefined, undefined, { cwd: root });
    assert.equal(calls, 1, "no refit is dispatched without an origin handle");
    assert.equal(result.details.envelope.status, "error");
    assert.match(result.content[0].text, /Matches output incomplete[\s\S]*No eligible retained rendering was available; no render-only retry was dispatched/);
    assert.match(result.content[0].text, /Restart the same audit in smaller path batches; the visible target ledger cannot be hidden to make it fit/);
    assert.match(result.content[0].text, /No source rows or continuation progress from the withheld output were credited/);
    assert.equal(snapshots.head(path), undefined, "missing origin grants no source authority");
    assert.doesNotMatch(JSON.stringify(result), /grep-matches-unlisted/);
  }

  // Changing origin: a refit that returns a different handle aborts before certification.
  {
    const origin = "grep-matches-stable-origin";
    let tool, calls = [];
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      calls.push(request.args);
      if (request.args.renderMatches) {
        assert.equal(request.args.renderMatches, origin);
        assert.equal(snapshots.head(path), undefined, "a refused refit certifies nothing");
        return page("grep-matches-changed", "grep-matches-changed-handle");
      }
      return page("grep-matches-pending", origin);
    } });
    const result = await tool.execute("changed", { pattern: "Only", paths: path, output: "matches", syntax: "literal" }, undefined, undefined, { cwd: root });
    assert.equal(calls.length, 2, "initial retained page plus one refit that must abort");
    assert.equal(result.details.envelope.status, "error");
    assert.match(result.content[0].text, /ERROR: exact search failed[\s\S]*changed its original progress handle/);
    assert.equal(snapshots.head(path), undefined, "changed origin grants no source authority");
  }
});

test("matches under-cap output is accepted without a private handle and certifies its shown rows", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-matches-small-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "small.ts");
  const lines = ["const a = 1;", "const b = 2;", "const c = 3;"];
  const source = lines.join("\n") + "\n";
  writeFileSync(path, source);
  const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
  const ruler = getEncoding("o200k_base");
  let tool, calls = 0;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls++;
    assert.equal(request.args.retainMatchesRender, true, "matches keeps the retained flag even when it fits");
    assert.equal(request.args.renderMatches, undefined, "no refit is requested for a fitting page");
    return { text: lines.map((text, index) => `${index + 1}:${text}`).join("\n"),
      sourceRoot: root, sourceSnapshots: [proof], structured: {
      schemaVersion: 1, operation: "pi_nav_search", data: { mode: "matches", pattern: "const",
        coverage: { complete: true, more: false },
        sourceRows: lines.map((text, index) => ({ path, line: index + 1, text, visibility: "visible_complete", transformation: "verbatim" })) },
      completeness: { complete: true, returned: 3, total: 3 }, diagnostics: [] } };
  } });
  const result = await tool.execute("small", { pattern: "const", paths: path, output: "matches", syntax: "literal" }, undefined, undefined, { cwd: root });
  assert.equal(calls, 1, "an under-cap page never needs a private handle or a refit");
  assert.equal(result.details.envelope.status, "success");
  assert.ok(ruler.encode(result.content[0].text, [], []).length <= 4_000);
  assert.match(result.content[0].text, /1:const a = 1/);
  assert.match(result.content[0].text, /Live source authority/);
  assert.deepEqual([...snapshots.head(path).seenLines].sort(), [1, 2, 3]);
  assert.equal(result.details.native.data.mode, "matches");
  assert.equal(result.details.native.data.cursor, undefined);
});

test("continuation prefixes keep matches on the retained matches page and ranked on ranked without guessing custom cursors", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-prefix-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "work.ts");
  const source = "export const value = 1;\n";
  writeFileSync(path, source);
  const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
  const row = { path, line: 1, text: source.trimEnd(), visibility: "visible_complete", transformation: "verbatim" };
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request.args);
    const cursor = request.args.cursor;
    const ranked = String(cursor ?? "").startsWith("grep-ranked-");
    return { text: `1:${source.trimEnd()}\nMore: cursor ${cursor}\n`,
      sourceRoot: root, sourceSnapshots: [proof], structured: {
      schemaVersion: 1, operation: "pi_nav_search", data: {
        mode: ranked ? "ranked" : "matches",
        ...(ranked ? { kind: "symbol" } : {}),
        cursor, coverage: { complete: true, more: !ranked }, sourceRows: [row],
      }, completeness: { complete: true, returned: 1, total: 1 }, diagnostics: [] } };
  } });
  await tool.execute("ranked-cursor", { cursor: "grep-ranked-next" }, undefined, undefined, { cwd: root });
  assert.equal(calls.at(-1).retainRankedRender, true, "grep-ranked- continuation stays ranked");
  assert.equal(calls.at(-1).rankedRenderAllowance, 4_000);
  assert.equal(calls.at(-1).retainMatchesRender, undefined);
  await tool.execute("matches-cursor", { cursor: "grep-matches-next" }, undefined, undefined, { cwd: root });
  assert.equal(calls.at(-1).retainMatchesRender, true, "native grep- continuation is matched");
  assert.equal(calls.at(-1).retainRankedRender, undefined);
  await tool.execute("custom-cursor", { cursor: "custom-next" }, undefined, undefined, { cwd: root });
  assert.equal(calls.at(-1).retainMatchesRender, undefined, "a fake custom cursor is never assumed to be matches");
  assert.equal(calls.at(-1).retainRankedRender, undefined);
});
test("grep scope resolution keeps native root and selectors aligned without widening requests", async t => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "grep-scope-resolution-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const root = join(workspace, "project"), externalRoot = join(workspace, "external");
  const cwd = join(root, "src"), externalDir = join(externalRoot, "src");
  for (const directory of [cwd, externalDir, join(root, ".git"), join(externalRoot, ".git")]) {
    mkdirSync(directory, { recursive: true });
  }
  const worker = join(cwd, "worker.ts"), externalWorker = join(externalDir, "worker.ts");
  for (const file of [worker, externalWorker]) writeFileSync(file, "export function Work() { return 1; }\n");
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    // This seam checks transport selection only; no native search or source capture runs.
    throw new Error("scope transport fixture");
  } });
  const run = args => tool.execute("scope-resolution", args, undefined, undefined, { cwd });
  const homeRelative = `~/${relative(homedir(), externalWorker)}`;
  for (const [paths, expectedRoot, expectedScope] of [
    [undefined, root, undefined],
    ["worker.ts", root, worker],
    ["../src/worker.ts", root, worker],
    ["../../external/src/worker.ts", externalRoot, externalWorker],
    [externalWorker, externalRoot, externalWorker],
    [homeRelative, externalRoot, externalWorker],
    [["../../external/src/worker.ts"], externalRoot, externalWorker],
  ]) {
    const before = calls.length;
    await run({ pattern: "Work", syntax: "symbol", ...(paths === undefined ? {} : { paths }) });
    assert.equal(calls.length, before + 1, "one native request per selector case");
    assert.equal(calls.at(-1).root, expectedRoot);
    assert.equal(calls.at(-1).args.scope, expectedScope);
  }
  await run({ pattern: "Work", paths: ["../../external/src/worker.ts", "worker.ts"], output: "matches" });
  assert.equal(calls.at(-1).root, externalRoot, "first selector owns the initial transport root");
  assert.deepEqual(calls.at(-1).args.paths, [externalWorker, worker], "ordered Matches selectors are not narrowed or reordered");
  const beforeRefusal = calls.length;
  const refused = await run({ pattern: "Work", paths: ["worker.ts", externalWorker] });
  assert.equal(calls.length, beforeRefusal, "multi-path Ranked refuses before native execution");
  assert.match(refused.content[0].text, /accepts one path/);
  for (const target of ["worker.ts", "worker.ts::Work", externalWorker, `${externalWorker}::Work`]) {
    await run({ target });
    const file = target.startsWith(externalWorker) ? externalWorker : worker;
    const addressed = target.endsWith("::Work");
    assert.equal(calls.at(-1).root, file === worker ? root : externalRoot);
    assert.equal(calls.at(-1).args.scope, addressed ? undefined : file);
    if (addressed) assert.equal(calls.at(-1).args.focus.target, `${file}::Work`);
    else assert.equal(calls.at(-1).args.fileSubject.path, file);
  }
  await run({ cursor: "grep-ranked-scope-fixture" });
  assert.equal(calls.at(-1).root, root, "cursor routing retains the cwd-root transport hint");
  assert.equal(calls.at(-1).args.cursor, "grep-ranked-scope-fixture");
  assert.equal(calls.at(-1).args.scope, undefined, "continuation must not acquire a new selector");
});

test("grep FILE-subject routing sends private kind:file only for bare existing files", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-file-routing-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".git"));
  const worker = join(root, "worker.ts");
  writeFileSync(worker, "export function Work() { return 1; }\n");
  const spaced = join(root, "my guide.md");
  writeFileSync(spaced, "# Guide\n");
  const plain = join(root, "plainfile");
  writeFileSync(plain, "fixture\n");
  const config = join(root, "settings.json");
  writeFileSync(config, "{}\n");
  const other = join(root, "other.ts");
  writeFileSync(other, "export const other = 1;\n");
  const calls = [];
  let tool;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    calls.push(request);
    return { text: "No matches.", structured: { schemaVersion: 1, operation: "pi_nav_search",
      data: { mode: "ranked", kind: "fuzzy", matches: [] }, completeness: { complete: true, returned: 0, total: 0 }, diagnostics: [] } };
  } });
  const run = args => tool.execute("file-routing",
    validateToolArguments(tool, { id: "file-routing", name: "grep", arguments: args }), undefined, undefined, { cwd: root });
  await run({ target: "worker.ts" });
  assert.equal(calls.at(-1).args.kind, "file", "bare existing file must route as private kind:file");
  assert.equal(calls.at(-1).args.query, "worker.ts");
  assert.equal(calls.at(-1).args.fileSubject?.path, worker);
  assert.equal(calls.at(-1).args.fileSubject?.syntax, "auto");
  assert.equal(calls.at(-1).args.fileSubject?.question, undefined);
  assert.equal(calls.at(-1).args.scope, worker, "omitted paths must use the file subject, not cwd");
  assert.equal(calls.at(-1).args.focus, undefined, "bare file must not become a symbol focus target");
  assert.equal(calls.at(-1).root, root);
  for (const [target, expected] of [["my guide.md", spaced], ["plainfile", plain], ["settings.json", config]]) {
    await run({ target });
    assert.equal(calls.at(-1).args.kind, "file", `${target} must route as file`);
    assert.equal(calls.at(-1).args.fileSubject?.path, expected);
    assert.equal(calls.at(-1).args.query, target);
    assert.equal(calls.at(-1).args.scope, expected);
    assert.equal(calls.at(-1).args.focus, undefined);
  }
  const question = "how does retry work?";
  await run({ pattern: question, target: "worker.ts" });
  assert.equal(calls.at(-1).args.kind, "file");
  assert.equal(calls.at(-1).args.query, question);
  assert.equal(calls.at(-1).args.fileSubject?.path, worker);
  assert.equal(calls.at(-1).args.fileSubject?.question, question);
  assert.equal(calls.at(-1).args.scope, worker);
  assert.equal(calls.at(-1).args.focus, undefined);
  await run({ query: question, target: "worker.ts" });
  assert.equal(calls.at(-1).args.query, question);
  assert.equal(calls.at(-1).args.fileSubject?.question, question);
  assert.equal(calls.at(-1).args.kind, "file");
  await run({ target: "worker.ts", syntax: "symbol" });
  assert.equal(calls.at(-1).args.kind, "file");
  assert.equal(calls.at(-1).args.fileSubject?.syntax, "symbol");
  await run({ target: "worker.ts", focus: ["callers"] });
  assert.equal(calls.at(-1).args.kind, "file");
  assert.deepEqual(calls.at(-1).args.focus, { evidence: ["callers"] }, "evidence-only focus must survive without a symbol target");
  assert.equal(calls.at(-1).args.fileSubject?.path, worker);
  await run({ target: "worker.ts::Work" });
  assert.equal(calls.at(-1).args.kind, "symbol");
  assert.deepEqual(calls.at(-1).args.focus, { target: `${worker}::Work` });
  assert.equal(calls.at(-1).args.fileSubject, undefined);
  assert.equal(calls.at(-1).args.query, "Work");
  await run({ target: "Namespace::Type" });
  assert.equal(calls.at(-1).args.fileSubject, undefined, "qualified symbol must not route as file");
  assert.equal(calls.at(-1).args.focus?.target, "Namespace::Type");
  await run({ target: "Worker.flush" });
  assert.equal(calls.at(-1).args.fileSubject, undefined, "bare symbol must not route as file");
  await run({ target: "worker.ts", syntax: "literal", output: "matches" });
  assert.equal(calls.at(-1).args.pattern, "worker.ts");
  assert.equal(calls.at(-1).args.output, "matches");
  assert.equal(calls.at(-1).args.fileSubject, undefined, "explicit text matching must not carry fileSubject");
  assert.equal(calls.at(-1).args.kind, undefined);
  const beforeConflict = calls.length;
  const conflicted = await run({ pattern: "needle", target: "worker.ts", syntax: "literal", output: "matches" });
  assert.equal(conflicted.details?.envelope?.status, "error");
  assert.equal(calls.length, beforeConflict, "conflicting explicit target must not reach native search");
  await run({ target: "worker.ts", paths: "other.ts" });
  assert.equal(calls.at(-1).args.kind, "file");
  assert.equal(calls.at(-1).args.scope, other, "given paths must remain the ranked scope");
  assert.equal(calls.at(-1).args.fileSubject?.path, worker);
  await run({ cursor: "grep-ranked-next" });
  assert.equal(calls.at(-1).args.cursor, "grep-ranked-next");
  assert.equal(calls.at(-1).args.fileSubject, undefined);
  assert.equal(calls.at(-1).args.kind, undefined);
  const beforePrivate = calls.length;
  assert.throws(() => validateToolArguments(tool, { id: "file-routing", name: "grep", arguments: { pattern: "x", kind: "file" } }));
  assert.equal(calls.length, beforePrivate, "private kind must not be accepted as public input");
});

function matchingAccountingFixture(t, declaration = "function") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "grep-matching-accounting-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "owned.ts");
  const header = declaration === "function" ? "export function Owned() {" : declaration === "class" ? "export class Owned {" : "export type Owned = {";
  const rows = [header, "", ...Array.from({ length: 90 }, (_, index) => declaration === "function"
    ? `  const field${index} = \"${"α!?19/".repeat(45)}\";`
    : declaration === "class" ? `  field${index} = \"${"α!?19/".repeat(45)}\";`
      : `  field${index}: \"${"α!?19/".repeat(45)}\";`), "}"];
  const source = rows.join("\n") + "\n";
  writeFileSync(path, source);
  const proof = { canonicalPath: path, text: source, rawDigest: createHash("sha256").update(source).digest("hex").toUpperCase(), bom: false, lineEnding: "lf" };
  const identity = { startByte: 0, endByte: Buffer.byteLength(source.trimEnd()), syntaxKind: declaration };
  const spans = [];
  let text = `# Owned — owned.ts\nkind: ${declaration}\n`;
  for (const [index, row] of rows.entries()) {
    text += `${index + 1}: `;
    const startByte = Buffer.byteLength(text);
    text += row;
    spans.push({ role: "matching", path, rawDigest: proof.rawDigest, line: index + 1, startByte, endByte: Buffer.byteLength(text),
      targetStart: 1, targetEnd: rows.length, sourceIdentity: identity });
    text += "\n";
  }
  // Equal code-looking bytes in a caption/support row are deliberately charged.
  const support = `warning: retain coverage\ncaller support: ${rows[2]}\n3: ${rows[2]}\nDocumentation: ${rows[2]}\n`;
  text += support;
  const matches = [{ role: "definition", sourceIdentity: identity, location: { path: "owned.ts", start: 1, end: rows.length } }];
  const sourceRows = rows.map((text, index) => ({ path, line: index + 1, text, visibility: "visible_complete", transformation: "verbatim" }));
  const output = { text, sourceRoot: root, sourceSnapshots: [proof], structured: { schemaVersion: 1, operation: "pi_nav_search",
    data: { mode: "ranked", kind: "symbol", query: "Owned", scope: root, matches, sourceRows, _matchingSourceSpans: spans },
    diagnostics: [], completeness: { complete: true, returned: 1, total: 1 } } };
  return { root, path, rows, proof, spans, text, support, matches, sourceRows, output };
}

test("Ranked matching accounting removes only validated surviving code bytes, never independently tokenized costs", async t => {
  const f = matchingAccountingFixture(t);
  const authority = await prepareSourceAuthority({ cwd: f.root, nativeText: f.text,
    evidence: [{ path: f.path, rows: f.sourceRows, provenance: { capability: "grep", backend: "pi-nav", route: "ranked" } }], sourceSnapshots: [f.proof] });
  assert.equal(snapshots.head(f.path), undefined, "accounting/proof preview does not commit edit authority");
  const options = { text: `Framing\n${authority.text}\nReceipt/docs`, nativeText: f.text, sourceRoot: f.root, spans: f.spans,
    matches: f.matches, authorities: authority.authorities, sourceSnapshots: authority.sourceSnapshots };
  const expected = `Framing\n# Owned — owned.ts\nkind: function\n${f.rows.map((_, index) => `${index + 1}: \n`).join("")}${f.support}\n\nLive source authority\n[owned.ts#${computeTag(f.proof.text)}] lines 1..${f.rows.length}\nReceipt/docs`;
  assert.equal(__grepInternals.rankedChargeableText(options), expected);
  const count = text => getEncoding("o200k_base").encode(text, [], []).length;
  assert.ok(count(options.text) > 4_000);
  assert.ok(count(expected) < 4_000);
  for (const mutation of [
    span => ({ ...span, role: "supporting" }), span => ({ ...span, rawDigest: "0".repeat(64) }),
    span => ({ ...span, path: join(f.root, "other.ts") }), span => ({ ...span, targetStart: 2 }),
    span => ({ ...span, sourceIdentity: { ...span.sourceIdentity, endByte: 1 } }),
    span => ({ ...span, startByte: span.startByte + 1 }), span => ({ ...span, endByte: span.endByte - 1 }),
  ]) {
    assert.equal(__grepInternals.rankedChargeableText({ ...options, spans: f.spans.map(mutation) }), options.text);
  }
  for (const transformation of ["transformed", "inferred"]) {
    const authorities = authority.authorities.map(item => ({ ...item, evidence: { ...item.evidence,
      rows: item.evidence.rows.map(row => ({ ...row, transformation })) } }));
    assert.equal(__grepInternals.rankedChargeableText({ ...options, authorities }), options.text);
  }
  const clipped = authority.authorities.map(item => ({ ...item, evidence: { ...item.evidence,
    rows: item.evidence.rows.map(row => ({ ...row, visibility: "clipped" })) } }));
  assert.equal(__grepInternals.rankedChargeableText({ ...options, authorities: clipped }), options.text);
  assert.equal(__grepInternals.rankedChargeableText({ ...options, text: options.text.replace(f.rows[2], "clipped") }), options.text.replace(f.rows[2], "clipped"));
  assert.equal(__grepInternals.rankedChargeableText({ ...options, spans: [...f.spans, ...f.spans] }), expected);
  assert.equal(__grepInternals.rankedChargeableText({ ...options, text: `${options.text}\n${f.text}` }), `${options.text}\n${f.text}`, "ambiguous repeated native packet earns no credit");
  assert.equal(__grepInternals.rankedChargeableText({ ...options, spans: [] }), options.text, "no cross-call credit from authority alone");
  const repeatedNative = `${f.text}3: ${f.rows[2]}\n`;
  const repeatedStart = Buffer.byteLength(f.text + "3: ");
  const duplicate = { ...f.spans[2], startByte: repeatedStart, endByte: repeatedStart + Buffer.byteLength(f.rows[2]) };
  assert.equal(__grepInternals.rankedChargeableText({ ...options, text: `Framing\n${repeatedNative}\nReceipt/docs`, nativeText: repeatedNative,
    spans: [...f.spans, duplicate] }), `Framing\n# Owned — owned.ts\nkind: function\n${f.rows.map((_, index) => `${index + 1}: \n`).join("")}${f.support}3: ${f.rows[2]}\n\nReceipt/docs`, "repeated presentation stays charged even with a second claimed exemption");
  const notice = "Requested documentation evidence unavailable: no independent attachment\n";
  const shifted = f.spans.map(span => ({ ...span, startByte: span.startByte + Buffer.byteLength(notice), endByte: span.endByte + Buffer.byteLength(notice) }));
  assert.equal(__grepInternals.rankedChargeableText({ ...options, nativeText: notice + f.text, spans: shifted }), expected, "only known generated notice removal can relocate unchanged source occurrences");
  const continuationNotice = "More: cursor grep-ranked-withheld";
  assert.equal(__grepInternals.rankedChargeableText({ ...options, nativeText: f.text + continuationNotice }), expected, "withheld continuation framing does not clip surviving source");
  for (const identity of [{}, "function", [], { startByte: 0, endByte: Buffer.byteLength(f.proof.text) + 1, syntaxKind: "function" },
    { startByte: 0, endByte: 1, syntaxKind: "" }]) {
    assert.equal(__grepInternals.rankedChargeableText({ ...options,
      matches: f.matches.map(match => ({ ...match, sourceIdentity: identity })),
      spans: f.spans.map(span => ({ ...span, sourceIdentity: identity })) }), options.text, "equal malformed identity fields are not source identity");
  }
  const alias = join(f.root, "alias.ts");
  symlinkSync(f.path, alias);
  assert.equal(__grepInternals.rankedChargeableText({ ...options,
    matches: f.matches.map(match => ({ ...match, location: { ...match.location, path: "alias.ts" } })) }), expected, "canonical source identity, not alias spelling, owns the exemption");
  assert.equal(count("ab"), 1); assert.equal(count("a") + count("b"), 2, "the pinned tokenizer is nonadditive");
});

for (const [declaration, kind] of [["function", "symbol"], ["function", "fuzzy"], ["type", "symbol"], ["class", "symbol"]]) {
  test(`Ranked final fitting admits >4k total text for matching ${declaration}/${kind}, with support and receipts charged`, async t => {
    const f = matchingAccountingFixture(t, declaration);
    let tool, searches = 0;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
      assert.equal(request.operation, "pi_nav_search"); searches++;
      assert.equal(request.args.renderRanked, undefined, "matching source must not force a refit");
      return { ...f.output, structured: { ...f.output.structured, data: { ...f.output.structured.data, kind } } };
    } });
    const result = await tool.execute("accounted", { pattern: kind === "fuzzy" ? "who owns the operation" : "Owned", visibility: "all" }, undefined, undefined, { cwd: f.root });
    assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
    assert.equal(searches, 1);
    assert.ok(getEncoding("o200k_base").encode(result.content[0].text, [], []).length > 4_000);
    assert.ok(result.content[0].text.includes(f.support));
    assert.match(result.content[0].text, /Live source authority/);
    assert.equal(snapshots.head(f.path).seenLines.size, f.rows.length);
    assert.doesNotMatch(JSON.stringify(result), /_matchingSourceSpans|startByte.*rawDigest/);
  });
}

test("Ranked support pressure refits the original page without buying source cuts or rejected authority", async t => {
  const f = matchingAccountingFixture(t), origin = "grep-ranked-accounting-origin";
  let tool, refits = 0;
  registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async request => {
    assert.equal(request.operation, "pi_nav_search");
    if (request.args.renderRanked) {
      assert.equal(request.args.renderRanked, origin);
      assert.equal(snapshots.head(f.path), undefined);
      assert.ok(request.args.rankedRenderAllowance < 4_000);
      refits++;
    }
    return { ...f.output, text: f.text + (refits ? "" : "support pressure ".repeat(3_000)), rankedRenderCursor: origin };
  } });
  const result = await tool.execute("refit", { pattern: "Owned", visibility: "all" }, undefined, undefined, { cwd: f.root });
  assert.notEqual(result.details.envelope.status, "error", result.content[0].text);
  assert.equal(refits, 1);
  for (const row of f.rows) assert.ok(result.content[0].text.includes(row));
  assert.equal(snapshots.head(f.path).seenLines.size, f.rows.length);
});

test("Ranked exemption metadata cannot exempt Matches or rescue unfit supporting text", async t => {
  for (const matches of [false, true]) {
    const f = matchingAccountingFixture(t);
    let tool;
    registerGrepTool({ registerTool(value) { tool = value; } }, { callNative: async () => ({ ...f.output,
      text: f.text + (matches ? "" : "supporting cost ".repeat(3_000)),
      structured: { ...f.output.structured, data: { ...f.output.structured.data, mode: matches ? "matches" : "ranked" } } }) });
    const result = await tool.execute("withheld", { pattern: "Owned", ...(matches ? { output: "matches" } : { visibility: "all" }) }, undefined, undefined, { cwd: f.root });
    assert.equal(result.details.envelope.status, "error");
    assert.equal(snapshots.head(f.path), undefined, "no source authority from rejected supporting/Matches composition");
    assert.doesNotMatch(JSON.stringify(result), /_matchingSourceSpans|Live source authority/);
  }
});
