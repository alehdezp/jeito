import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyPatch } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { resolveSyntaxDiagnostics, shutdownStructuralBlockResolver } from "../src/core/structural-block-resolver.ts";
import { SYNTAX_PARSE_BUDGET_BYTES, validateLandedSyntax } from "../src/core/syntax-validation.ts";
import { executeWrite } from "../src/core/write-core.ts";

const HEADER_RE = /^\[([^\]\n]+)#([A-F0-9]{8})\]$/m;

async function fixture() { return mkdtemp(join(tmpdir(), "pi-nav-syntax-")); }

test.after(async () => { await shutdownStructuralBlockResolver(); });

function cleanResult() { return { diagnostics: [], parseMs: 0 }; }
function diagnostic(line = 1, kind = "ERROR") { return { line, column: 1, endLine: line, endColumn: 2, kind, nodeType: kind }; }
async function readHeader(cwd, path, selector = "1") {
  const text = (await renderRead({ cwd, path: `${path}:${selector}` })).text;
  const match = HEADER_RE.exec(text);
  assert.ok(match, text);
  return `[${match[1]}#${match[2]}]`;
}

test("consecutive edits reuse diagnostics for their shared text", async () => {
  const calls = [];
  const resolver = async ({ text }) => { calls.push(text); return cleanResult(); };
  const a = "const reuse = 1;\n", b = "const reuse = 2;\n", c = "const reuse = 3;\n";
  await validateLandedSyntax({ path: "reuse.ts", before: a, after: b, resolveDiagnostics: resolver });
  await validateLandedSyntax({ path: "reuse.ts", before: b, after: c, resolveDiagnostics: resolver });
  assert.equal(calls.filter(text => text === b).length, 1);
  await validateLandedSyntax({ path: "reuse.ts", before: c, after: c, resolveDiagnostics: resolver });
  assert.equal(calls.filter(text => text === c).length, 1);
  await validateLandedSyntax({ path: "reuse.js", before: b, after: c, resolveDiagnostics: resolver });
  assert.equal(calls.filter(text => text === b).length, 2);
  const otherCalls = [];
  const otherResolver = async ({ text }) => { otherCalls.push(text); return cleanResult(); };
  await validateLandedSyntax({ path: "reuse.ts", before: b, after: c, resolveDiagnostics: otherResolver });
  assert.deepEqual(otherCalls, [b, c]);

  let attempts = 0;
  const unreliable = async () => { attempts++; return attempts <= 2 ? undefined : cleanResult(); };
  assert.equal((await validateLandedSyntax({ path: "failure.ts", before: a, after: b, resolveDiagnostics: unreliable }))?.status, "unavailable");
  await validateLandedSyntax({ path: "failure.ts", before: a, after: b, resolveDiagnostics: unreliable });
  assert.equal(attempts, 4);
  const controller = new AbortController();
  let abortedCalls = 0;
  const aborting = async () => { abortedCalls++; controller.abort(); return cleanResult(); };
  assert.equal((await validateLandedSyntax({ path: "abort.ts", before: a, after: b, signal: controller.signal, resolveDiagnostics: aborting }))?.status, "unavailable");
  await validateLandedSyntax({ path: "abort.ts", before: a, after: b, resolveDiagnostics: aborting });
  assert.equal(abortedCalls, 4);

  const evictionCalls = [];
  const evictionResolver = async ({ text }) => { evictionCalls.push(text); return cleanResult(); };
  for (let i = 0; i < 9; i++) {
    await validateLandedSyntax({ path: "evict.ts", before: `const n = ${i};`, after: `const n = ${i + 1};`, resolveDiagnostics: evictionResolver });
  }
  await validateLandedSyntax({ path: "evict.ts", before: "const n = 0;", after: "const n = 9;", resolveDiagnostics: evictionResolver });
  assert.equal(evictionCalls.filter(text => text === "const n = 0;").length, 2);
});

test("syntax comparison reports only newly introduced or worsened grammar failures", async () => {
  const clean = "export const value: number = 1;\n";
  const broken = "export const value: number = ;\n";
  const introduced = await validateLandedSyntax({ path: "sample.ts", before: clean, after: broken });
  assert.equal(introduced?.status, "worsened");
  assert.match(introduced?.text ?? "", /mutation remains landed/);
  assert.ok((introduced?.diagnostics.length ?? 0) > 0);

  assert.equal(await validateLandedSyntax({ path: "sample.ts", before: broken, after: broken }), undefined);
  assert.equal(await validateLandedSyntax({ path: "sample.ts", before: broken, after: clean }), undefined);
});

test("non-code text and unsupported extensions stay silent without noisy syntax warnings", async () => {
  assert.equal(await validateLandedSyntax({ path: "notes.txt", before: "", after: "{" }), undefined);
  assert.equal(await validateLandedSyntax({ path: "README", before: "", after: "{" }), undefined);
  assert.equal(await validateLandedSyntax({ path: "config.yml", before: "", after: "a: [1" }), undefined);
  assert.equal(await validateLandedSyntax({ path: "schema.cue", before: "", after: "#A: {" }), undefined);
  assert.equal(await validateLandedSyntax({ path: "source.zig", before: "", after: "const x =" }), undefined);
});

test("write lands malformed code and appends advisory syntax diagnostics", async () => {
  const cwd = await fixture();
  const path = join(cwd, "broken.ts");
  const result = (await executeWrite({ cwd, path, content: "export const value = ;\n" })).text;
  assert.match(result, /Created/);
  assert.match(result, /Syntax check found/);
  assert.equal(await readFile(path, "utf8"), "export const value = ;\n");
});

test("edit refuses syntax-breaking replacements atomically by default and allows explicit ALLOW SYNTAX override", async () => {
  const cwd = await fixture();
  const path = join(cwd, "edited.ts");
  await writeFile(path, "export const value = 1;\nexport const kept = 2;\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const match = HEADER_RE.exec(read);
  assert.ok(match);
  const refused = await applyPatch({ cwd, patch: `[${match[1]}#${match[2]}]\nREPLACE 1:\n+export const value = ;` });
  assert.equal(refused.details.status, "error");
  assert.match(refused.text, /syntax_regression_refused/);
  assert.match(refused.text, new RegExp(`#${match[2]}\\]`));
  assert.match(refused.text, /2:export const kept = 2;/);
  assert.equal(await readFile(path, "utf8"), "export const value = 1;\nexport const kept = 2;\n");

  const allowed = await applyPatch({ cwd, patch: `[${match[1]}#${match[2]}]\nALLOW SYNTAX\nREPLACE 1:\n+export const value = ;` });
  assert.equal(allowed.details.status, "success");
  assert.match(allowed.text, /Syntax check found/);
  assert.equal(await readFile(path, "utf8"), "export const value = ;\nexport const kept = 2;\n");
});

test("post-commit cancellation reports unavailable without changing landed bytes", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await validateLandedSyntax({ path: "sample.ts", before: "const x = 1;\n", after: "const x = ;\n", signal: controller.signal });
  assert.equal(result?.status, "unavailable");
  assert.match(result?.text ?? "", /cancelled/);
});

test("syntax budget is inclusive at 2 MiB and rejects one byte over without invoking the worker", async () => {
  for (const [bytes, expectedCalls, status] of [[SYNTAX_PARSE_BUDGET_BYTES, 2, undefined], [SYNTAX_PARSE_BUDGET_BYTES + 1, 0, "unavailable"]]) {
    let calls = 0;
    const resolver = async () => { calls++; return cleanResult(); };
    const text = " ".repeat(bytes);
    const result = await validateLandedSyntax({ path: "boundary.ts", before: text, after: `${text.slice(0, -1)}x`, resolveDiagnostics: resolver });
    assert.equal(calls, expectedCalls);
    assert.equal(result?.status, status);
  }
});

test("timeout and grammar failure remain unavailable after write lands", async () => {
  const cwd = await fixture();
  for (const name of ["timeout.ts", "grammar.ts"]) {
    const path = join(cwd, name);
    const result = (await executeWrite({ cwd, path, content: "export const broken = ;\n", syntaxResolver: async () => undefined })).text;
    assert.match(result, /worker timeout or grammar load failure/);
    assert.equal(await readFile(path, "utf8"), "export const broken = ;\n");
  }
});

test("cancellation during worker execution is unavailable and does not alter landed bytes", async () => {
  const cwd = await fixture();
  const path = join(cwd, "cancelled.ts");
  const controller = new AbortController();
  let started = 0;
  const resolver = ({ signal }) => new Promise(resolve => {
    started++;
    signal.addEventListener("abort", () => resolve(undefined), { once: true });
    if (started === 2) queueMicrotask(() => controller.abort());
  });
  const result = (await executeWrite({ cwd, path, content: "export const broken = ;\n", signal: controller.signal, syntaxResolver: resolver })).text;
  assert.equal(started, 2);
  assert.match(result, /cancelled/);
  assert.equal(await readFile(path, "utf8"), "export const broken = ;\n");
});

test("diagnostic rendering caps at five while structured details retain bounded worker diagnostics", async () => {
  let call = 0;
  const diagnostics = Array.from({ length: 10 }, (_, index) => diagnostic(index + 1));
  const result = await validateLandedSyntax({
    path: "many.ts",
    before: "const ok = 1;\n",
    after: "const broken = ;\n",
    resolveDiagnostics: async () => call++ === 0 ? cleanResult() : { diagnostics, parseMs: 0 },
  });
  assert.equal(result?.diagnostics.length, 10);
  assert.equal((result?.text.match(/many\.ts:/g) ?? []).length, 5);
  assert.match(result?.text ?? "", /5 more/);
});

test("worsened diagnostics outside the changed output are reported without false attribution", async () => {
  let call = 0;
  const before = { diagnostics: [diagnostic(20)], parseMs: 0 };
  const after = { diagnostics: [diagnostic(20), diagnostic(30)], parseMs: 0 };
  const result = await validateLandedSyntax({ path: "far.ts", before: "const a = 1;\n", after: "const a = 2;\n", resolveDiagnostics: async () => call++ === 0 ? before : after });
  assert.equal(result?.status, "worsened");
  assert.match(result?.text ?? "", /none intersect/);
});

test("edit and write validate once per final landed path", async () => {
  const cwd = await fixture();
  const resolverCalls = [];
  const resolver = async input => { resolverCalls.push(input.path); return cleanResult(); };

  const composed = join(cwd, "composed.ts");
  await writeFile(composed, "const a = 1;\nconst b = 2;\n");
  const composedHeader = await readHeader(cwd, composed, "1-2");
  await applyPatch({ cwd, patch: `${composedHeader}\nREPLACE 1:\n+const a = 3;\n${composedHeader}\nREPLACE 2:\n+const b = 4;`, syntaxResolver: resolver });
  assert.equal(resolverCalls.splice(0).length, 2, "same-file composition performs one before/after syntax comparison");

  const multi = await readHeader(cwd, composed, "1-2");
  await applyPatch({ cwd, patch: `${multi}\nREPLACE 1:\n+const a = 5;\nREPLACE 2:\n+const b = 6;`, syntaxResolver: resolver });
  assert.equal(resolverCalls.splice(0).length, 1, "multi-operation edit reuses the previous result");

  await executeWrite({ cwd, path: composed, content: "const a = 7;\n", overwrite: true, syntaxResolver: resolver });
  assert.equal(resolverCalls.splice(0).length, 1, "overwrite reuses the previous result");

  const moveHeader = await readHeader(cwd, composed, "1");
  await applyPatch({ cwd, patch: `${moveHeader}\nMOVE FILE TO moved.ts`, syntaxResolver: resolver });
  assert.equal(resolverCalls.splice(0).length, 0, "move with unchanged content needs no syntax comparison");
});

test("partial calls validate only landed paths (with ALLOW PARTIAL; atomic rollback by default)", async () => {
  const cwd = await fixture();
  const good = join(cwd, "good.ts");
  const bad = join(cwd, "bad.ts");
  await writeFile(good, "const good = 1;\n");
  await writeFile(bad, "const bad = 1;\n");
  const goodHeader = await readHeader(cwd, good);
  const patch = `${goodHeader}\nREPLACE 1:\n+const good = 2;\n[${bad}#DEADBEEF]\nREPLACE 1:\n+const bad = 2;`;
  const atomic = await applyPatch({ cwd, patch, syntaxResolver: async () => cleanResult() });
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(good, "utf8"), "const good = 1;\n");
  assert.equal(await readFile(bad, "utf8"), "const bad = 1;\n");
  let calls = 0;
  const result = await applyPatch({ cwd, patch: `ALLOW PARTIAL\n${patch}`, syntaxResolver: async () => { calls++; return cleanResult(); } });
  assert.equal(result.details.status, "partial");
  assert.equal(calls, 2);
  assert.equal(await readFile(good, "utf8"), "const good = 2;\n");
  assert.equal(await readFile(bad, "utf8"), "const bad = 1;\n");
});

test("bundled syntax worker cold/warm probe stays local and reuses one worker", async t => {
  await shutdownStructuralBlockResolver();
  const text = "export const value: number = 1;\n";
  const coldStarted = performance.now();
  const cold = await resolveSyntaxDiagnostics({ path: "probe.ts", text });
  const coldWallMs = performance.now() - coldStarted;
  const warmStarted = performance.now();
  const warm = await resolveSyntaxDiagnostics({ path: "probe.ts", text });
  const warmWallMs = performance.now() - warmStarted;
  assert.ok(cold && warm);
  assert.equal(warm.workerPid, cold.workerPid);
  assert.deepEqual(cold.diagnostics, []);
  assert.deepEqual(warm.diagnostics, []);
  t.diagnostic(`bundled syntax cold=${coldWallMs.toFixed(3)}ms warm=${warmWallMs.toFixed(3)}ms worker=${cold.workerPid}`);
});
