import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mock, test } from "node:test";

let answer;
let calls = [];
mock.module(new URL("../src/core/lsp-validation.ts", import.meta.url).href, { exports: {
  validateLspPaths: async input => {
    calls.push(input);
    input.onProgress?.({ phase: "checking", completed: 2, total: 3 });
    if (answer instanceof Error) throw answer;
    return answer;
  },
} });
const { registerLspValidateTool } = await import("../src/tools/lsp-validate.ts");
const { referenceTokenCount } = await import("../src/core/harness-result.ts");

function registered() {
  let tool;
  registerLspValidateTool({ registerTool(value) { tool = value; } });
  return tool;
}
const file = (path, status, diagnostics = [], note) => ({ path, status, diagnostics, ...(note ? { note } : {}) });
const fixture = (files, text = "unbounded core text") => { answer = { root: "/fixture", files, text }; calls = []; };
const bounded = reply => assert.ok(referenceTokenCount(reply.content.map(part => part.text).join("\n")) <= 4_000);
const noisy = (seed, repeats) => createHash("sha512").update(seed).digest("hex").repeat(repeats);

test("ordinary registered verdict text is unchanged when it fits, including call normalization and progress", async () => {
  const tool = registered();
  const text = "LSP validation:\nClean: /fixture/one.ts\nUnsupported: /fixture/other.txt — No primary server candidate.";
  fixture([file("/fixture/one.ts", "clean"), file("/fixture/other.txt", "unsupported", [], "No primary server candidate.")], text);
  const updates = [];
  const reply = await tool.execute("ordinary", { paths: "one.ts", limit: "3" }, undefined, item => updates.push(item), { cwd: "/fixture" });
  bounded(reply);
  assert.equal(reply.content[0].text, `${text}\n\nCall normalization: scalar paths → one-item paths array; lsp_validate limit numeric string → 3.`);
  assert.deepEqual(calls[0].paths, ["one.ts"]);
  assert.deepEqual(updates.map(item => item.content[0].text), ["LSP validation: checking files (2/3)."]);
  bounded(updates[0]);
  assert.equal(reply.details.files[1].status, "unsupported");
});

test("pressure retains whole file and diagnostic units with honest coverage and mixed verdicts", async () => {
  const tool = registered();
  const diagnostics = Array.from({ length: 80 }, (_, i) => ({ severity: 1, message: `error-${i} ${noisy(String(i), 2)}`, range: { start: { line: i, character: 4 } } }));
  const files = [file("/fixture/problems.ts", "diagnostics", diagnostics), file("/fixture/clean.ts", "clean"), file("/fixture/unknown.ts", "unconfirmed", [], "Diagnostics timed out."), file("/fixture/none.txt", "unsupported", [], "No server."), file("/fixture/broken.ts", "unavailable", [], "Server launch failure."), file("/fixture/missing.ts", "skipped", [], "Path does not exist.")];
  fixture(files, `LSP validation:\n${noisy("core", 1000)}`);
  const reply = await tool.execute("pressure", { paths: [...files.map(f => f.path), files[0].path], limit: "100" }, undefined, undefined, { cwd: "/fixture" });
  bounded(reply);
  const text = reply.content[0].text;
  assert.match(text, /diagnostics=1 clean=1 unconfirmed=1 unsupported=1 unavailable=1 skipped=1/);
  for (const f of files) assert.match(text, new RegExp(f.path.replaceAll(".", "\\.")));
  const coverage = /Coverage: (\d+) files shown; (\d+) files omitted .*? (\d+) diagnostics shown; (\d+) diagnostics omitted; (\d+) diagnostic messages withheld/.exec(text);
  assert.ok(coverage, text);
  assert.equal(Number(coverage[1]) + Number(coverage[2]), files.length);
  assert.equal(Number(coverage[3]) + Number(coverage[4]), diagnostics.length);
  assert.ok(Number(coverage[4]) > 0);
  assert.match(text, /do not rerun the unchanged validation/i);
  assert.doesNotMatch(text, /every diagnostic is shown/i);
  assert.match(text, /Call normalization: removed duplicate paths; lsp_validate limit numeric string → 100/);
  assert.deepEqual(calls[0].paths, files.map(f => f.path));
  assert.equal(calls.length, 1);
});

test("an indivisible path is omitted, a giant note/message is explicitly withheld, and smaller siblings progress", async () => {
  const tool = registered();
  const giantPath = `/fixture/${noisy("path", 300)}`;
  const giantNote = noisy("note", 300);
  const giantMessage = noisy("message", 300);
  fixture([
    file(giantPath, "unconfirmed", [], giantNote),
    file("/fixture/failure.ts", "unavailable", [], giantNote),
    file("/fixture/diag.ts", "diagnostics", [{ severity: 1, message: giantMessage, range: { start: { line: 6, character: 9 } } }]),
    file("/fixture/fine.ts", "clean"),
  ], `LSP validation:\n${giantPath}\n${giantNote}\n${giantMessage}`);
  const reply = await tool.execute("giants", { paths: ["failure.ts", "diag.ts", "fine.ts"] }, undefined, undefined, { cwd: "/fixture" });
  bounded(reply);
  const text = reply.content[0].text;
  assert.doesNotMatch(text, new RegExp(noisy("path", 2)));
  assert.match(text, /4 resolved files: diagnostics=1 clean=1 unconfirmed=1 unsupported=0 unavailable=1 skipped=0/);
  assert.match(text, /3 files shown; 1 files omitted/);
  assert.match(text, /Unavailable: \/fixture\/failure.ts — \[note omitted/);
  assert.match(text, /Diagnostics: \/fixture\/diag.ts\n  severity 1 at 7:10: \[message omitted/);
  assert.match(text, /Clean: \/fixture\/fine.ts/);
  assert.match(text, /1 diagnostics shown; 0 diagnostics omitted; 1 diagnostic messages withheld; 1 notes withheld/);
  assert.match(text, /A withheld message is indivisible; repeating the same file cannot reveal it/);
  assert.match(text, /do not rerun the unchanged validation/i);
  assert.equal(reply.details.files[0].status, "unconfirmed", "typed verdict is not rewritten as clean");
});

test("oversized invalid arguments and thrown reasons never bypass the registered reply bound", async () => {
  const tool = registered();
  fixture([], "No files resolved.");
  const invalid = await tool.execute("invalid", { paths: [], root: noisy("input", 300) }, undefined, undefined, { cwd: "/fixture" });
  bounded(invalid);
  assert.equal(invalid.details.validation.kind, "tool-call-validation");
  assert.match(invalid.content[0].text, /Execution: nothing ran/);
  assert.equal(calls.length, 0, "the invalid call never reached the mocked validator");
  answer = new Error(noisy("reason", 300));
  const failure = await tool.execute("error", { paths: ["one.ts"] }, undefined, undefined, { cwd: "/fixture" });
  bounded(failure);
  assert.match(failure.content[0].text, /LSP validation could not start/);
  assert.match(failure.content[0].text, /reason omitted: exceeds reply budget/);
  assert.match(failure.content[0].text, /No file was reported clean/);
  assert.doesNotMatch(failure.content[0].text, /retry the same focused validation/i);
  assert.equal(failure.details.failure.reason.includes(noisy("reason", 2)), false);
  answer = new Error("Invalid root");
  const small = await tool.execute("small-error", { paths: ["one.ts"] }, undefined, undefined, { cwd: "/fixture" });
  bounded(small);
  assert.match(small.content[0].text, /Reason: Invalid root/);
});

test("a normalization that alone crosses the ceiling is counted with the whole reply", async () => {
  const tool = registered();
  const prefix = "LSP validation:\nClean: /fixture/one.ts\n";
  const suffix = "\n\nCall normalization: scalar paths → one-item paths array.";
  let low = 0, high = 5_000;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (referenceTokenCount(prefix + "alpha ".repeat(middle)) <= 4_000) low = middle;
    else high = middle - 1;
  }
  const coreText = prefix + "alpha ".repeat(low);
  assert.ok(referenceTokenCount(coreText) <= 4_000);
  assert.ok(referenceTokenCount(coreText + suffix) > 4_000);
  fixture([file("/fixture/one.ts", "clean")], coreText);
  const reply = await tool.execute("wrapper", { paths: "one.ts" }, undefined, undefined, { cwd: "/fixture" });
  bounded(reply);
  assert.match(reply.content[0].text, /LSP validation \(bounded reply\)/);
  assert.match(reply.content[0].text, /Clean: \/fixture\/one.ts/);
  assert.match(reply.content[0].text, /Call normalization: scalar paths → one-item paths array/);
});

test("a moderately long note cannot displace short sibling file verdicts", async () => {
  const tool = registered();
  fixture([
    file("/fixture/first.ts", "unavailable", [], noisy("medium-note", 55)),
    file("/fixture/second.ts", "clean"),
    file("/fixture/third.ts", "diagnostics", [{ severity: 1, message: "small diagnostic" }]),
  ], `LSP validation:\n${noisy("core-medium", 500)}`);
  const reply = await tool.execute("medium-note", { paths: ["first.ts", "second.ts", "third.ts"] }, undefined, undefined, { cwd: "/fixture" });
  bounded(reply);
  assert.match(reply.content[0].text, /3 files shown; 0 files omitted/);
  assert.match(reply.content[0].text, /Unavailable: \/fixture\/first.ts/);
  assert.match(reply.content[0].text, /Clean: \/fixture\/second.ts/);
  assert.match(reply.content[0].text, /Diagnostics: \/fixture\/third.ts/);
});
