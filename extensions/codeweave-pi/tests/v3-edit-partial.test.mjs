import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyPatch as applyPatchResult } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { registerEditTool } from "../src/tools/edit.ts";
const applyPatch = async params => (await applyPatchResult(params)).text;

const HEADER_RE = /^\[(.+)#([0-9A-F]{8})\]/m;
const fixture = () => mkdtemp(join(tmpdir(), "pi-nav-edit-partial-"));
function header(text) {
  const match = HEADER_RE.exec(text.replace(/^.* → (?=\[)/gm, ""));
  assert.ok(match);
  return match[0];
}

test("a malformed middle same-path section rolls back atomically by default and preserves surrounding sections with ALLOW PARTIAL", async () => {
  const cwd = await fixture();
  const path = join(cwd, "same.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const read = (await renderRead({ cwd, path: `${path}:1-1,3-3` })).text;
  const h = header(read);
  const patch = `${h}\nREPLACE 1:\n+ONE\n${h}\nREPLACE nope:\n+TWO\n${h}\nREPLACE 3:\n+THREE`;
  const atomic = await applyPatchResult({ cwd, patch });
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(path, "utf8"), "one\ntwo\nthree\n");
  const result = await applyPatch({ cwd, patch: `ALLOW PARTIAL\n${patch}` });
  assert.match(result, /failed .*same\.txt: section; /);
  assert.equal(await readFile(path, "utf8"), "ONE\ntwo\nTHREE\n");
});

test("a malformed file section rolls back atomically by default and allows a valid later file with ALLOW PARTIAL", async () => {
  const cwd = await fixture();
  const bad = join(cwd, "bad.txt");
  const good = join(cwd, "good.txt");
  await writeFile(bad, "bad\n");
  await writeFile(good, "good\n");
  const badRead = (await renderRead({ cwd, path: `${bad}:1` })).text;
  const goodRead = (await renderRead({ cwd, path: `${good}:1` })).text;
  const patch = `${header(badRead)}\nREPLACE X:\n+BAD\n${header(goodRead)}\nREPLACE 1:\n+GOOD`;
  const atomic = await applyPatchResult({ cwd, patch });
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(bad, "utf8"), "bad\n");
  assert.equal(await readFile(good, "utf8"), "good\n");
  const result = await applyPatch({ cwd, patch: `ALLOW PARTIAL\n${patch}` });
  assert.match(result, /failed .*bad\.txt: section; /);
  assert.equal(result.split("\n").find(row => row.startsWith("failed "))?.split("bad.txt").length, 2, "the failure line names its path once");
  assert.equal(await readFile(bad, "utf8"), "bad\n");
  assert.equal(await readFile(good, "utf8"), "GOOD\n");
});

test("a malformed header-like line remains call-fatal and writes nothing", async () => {
  const cwd = await fixture();
  const path = join(cwd, "fatal.txt");
  await writeFile(path, "one\n");
  const read = (await renderRead({ cwd, path: `${path}:1` })).text;
  await assert.rejects(applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1:\n+ONE\n[broken#1234]\nREPLACE 1:\n+BROKEN` }), /syntax_error.*no files were written/s);
  assert.equal(await readFile(path, "utf8"), "one\n");
});

test("an unknown same-path hash rolls back atomically by default and lands current section with ALLOW PARTIAL", async () => {
  const cwd = await fixture();
  const path = join(cwd, "hashes.txt");
  await writeFile(path, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const patch = `[${path}#DEADBEEF]\nREPLACE 1:\n+STALE\n${header(read)}\nREPLACE 2:\n+TWO`;
  const atomic = await applyPatchResult({ cwd, patch });
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(path, "utf8"), "one\ntwo\n");
  const result = await applyPatch({ cwd, patch: `ALLOW PARTIAL\n${patch}` });
  assert.match(result, /failed .*hashes\.txt: section; /);
  assert.equal(await readFile(path, "utf8"), "one\nTWO\n");
});

test("same-path whole-file conflicts roll back atomically by default and preserve unrelated valid file with ALLOW PARTIAL", async () => {
  const cwd = await fixture();
  const conflicted = join(cwd, "conflicted.txt");
  const good = join(cwd, "good.txt");
  await writeFile(conflicted, "keep\n");
  await writeFile(good, "good\n");
  const conflictRead = (await renderRead({ cwd, path: `${conflicted}:1` })).text;
  const goodRead = (await renderRead({ cwd, path: `${good}:1` })).text;
  const h = header(conflictRead);
  const patch = `${h}\nDELETE FILE\n${h}\nREPLACE 1:\n+CHANGE\n${header(goodRead)}\nREPLACE 1:\n+GOOD`;
  const atomic = await applyPatchResult({ cwd, patch });
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(conflicted, "utf8"), "keep\n");
  assert.equal(await readFile(good, "utf8"), "good\n");
  const result = await applyPatch({ cwd, patch: `ALLOW PARTIAL\n${patch}` });
  assert.match(result, /whole-file operations cannot be combined/);
  assert.equal(await readFile(conflicted, "utf8"), "keep\n");
  assert.equal(await readFile(good, "utf8"), "GOOD\n");
});

test("structured partial details report only landed and refreshable paths with ALLOW PARTIAL (and atomic rollback by default)", async () => {
  const cwd = await fixture();
  const good = join(cwd, "structured-good.txt");
  const stale = join(cwd, "structured-stale.txt");
  await writeFile(good, "good\n");
  await writeFile(stale, "one\ntwo\n");
  const goodRead = (await renderRead({ cwd, path: `${good}:1` })).text;
  const patch = `${header(goodRead)}\nREPLACE 1:\n+GOOD\n[${stale}#DEADBEEF]\nREPLACE 2:\n+TWO`;
  const atomic = await applyPatchResult({ cwd, patch });
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(good, "utf8"), "good\n");
  const result = await applyPatchResult({ cwd, patch: `ALLOW PARTIAL\n${patch}` });
  assert.equal(result.details.status, "partial");
  assert.deepEqual(result.details.changedPaths, [good]);
  assert.deepEqual(result.details.refreshPaths, [good]);
  assert.equal(result.details.residuals.length, 0);
  assert.equal(result.details.files.find(file => file.path === good)?.status, "landed");
  assert.equal(result.details.files.find(file => file.path === stale)?.status, "failed");
  assert.match(result.text, /Needs attention/);
});

test("cancellation before commit lands nothing and reports exact cancelled files", async () => {
  const cwd = await fixture();
  const a = join(cwd, "cancel-a.txt");
  const b = join(cwd, "cancel-b.txt");
  await writeFile(a, "a\n");
  await writeFile(b, "b\n");
  const aRead = (await renderRead({ cwd, path: `${a}:1` })).text;
  const bRead = (await renderRead({ cwd, path: `${b}:1` })).text;
  const controller = new AbortController();
  controller.abort();
  const result = await applyPatchResult({ cwd, signal: controller.signal, patch: `${header(aRead)}\nREPLACE 1:\n+A\n${header(bRead)}\nREPLACE 1:\n+B` });
  assert.equal(result.details.cancelled, true);
  assert.equal(result.details.status, "error");
  assert.deepEqual(result.details.changedPaths, []);
  assert.deepEqual(result.details.files.map(file => file.status), ["cancelled", "cancelled"]);
  assert.equal(await readFile(a, "utf8"), "a\n");
  assert.equal(await readFile(b, "utf8"), "b\n");
});

test("a unique basename plus eight-hex session snapshot recovers one missing authored path", async () => {
  const cwd = await fixture();
  const actualDir = join(cwd, "src");
  await mkdir(actualDir);
  const actual = join(actualDir, "unique.txt");
  await writeFile(actual, "one\n");
  const read = (await renderRead({ cwd, path: `${actual}:1` })).text;
  const tag = HEADER_RE.exec(read)?.[2];
  assert.ok(tag);
  const result = await applyPatch({ cwd, patch: `[missing/unique.txt#${tag}]\nREPLACE 1:\n+ONE` });
  assert.match(result, /Recovered missing authored path missing\/unique\.txt/);
  assert.equal(await readFile(actual, "utf8"), "ONE\n");
});

test("missing-path recovery refuses ambiguous basename and tag matches", async () => {
  const cwd = await fixture();
  await mkdir(join(cwd, "a"));
  await mkdir(join(cwd, "b"));
  const first = join(cwd, "a", "same.txt");
  const second = join(cwd, "b", "same.txt");
  await writeFile(first, "same\n");
  await writeFile(second, "same\n");
  const firstRead = (await renderRead({ cwd, path: `${first}:1` })).text;
  await renderRead({ cwd, path: `${second}:1` });
  const tag = HEADER_RE.exec(firstRead)?.[2];
  assert.ok(tag);
  const result = await applyPatch({ cwd, patch: `[missing/same.txt#${tag}]\nREPLACE 1:\n+CHANGED` });
  assert.match(result, /file_not_found/);
  assert.equal(await readFile(first, "utf8"), "same\n");
  assert.equal(await readFile(second, "utf8"), "same\n");
});

test("deleting the synthetic trailing split row is a visible no-op", async () => {
  const cwd = await fixture();
  const path = join(cwd, "phantom.txt");
  await writeFile(path, "one\n");
  const read = (await renderRead({ cwd, path: `${path}:1` })).text;
  const result = await applyPatch({ cwd, patch: `${header(read)}\nDELETE 2` });
  assert.match(result, /synthetic trailing split row/);
  assert.equal(await readFile(path, "utf8"), "one\n");
});

test("original-coordinate composition preserves boundary inserts, aliases, and final coordinates", async t => {
  // Ledger fragments in final-position order: narrowed source → final rows, with
  // a shift rule only where the cumulative shift for unchanged old rows changes.
  const cases = [
    ["replace-before","REPLACE 3:\n+NEW\nINSERT BEFORE 3:\n+INS","A\nB\nINS\nNEW\nD\n",["INSERT BEFORE 3 → 3\n","REPLACE 3 → 4; old 4+ shifted +1\n"]],
    ["before-replace","INSERT BEFORE 3:\n+INS\nREPLACE 3:\n+NEW","A\nB\nINS\nNEW\nD\n",["INSERT BEFORE 3 → 3\n","REPLACE 3 → 4; old 4+ shifted +1\n"]],
    ["replace-after-alias","REPLACE 3:\n+NEW\nINSERT AFTER 2:\n+INS","A\nB\nINS\nNEW\nD\n",["INSERT AFTER 2 → 3\n","REPLACE 3 → 4; old 4+ shifted +1\n"]],
    ["after-alias-replace","INSERT AFTER 2:\n+INS\nREPLACE 3:\n+NEW","A\nB\nINS\nNEW\nD\n",["INSERT AFTER 2 → 3\n","REPLACE 3 → 4; old 4+ shifted +1\n"]],
    ["wide-context","REPLACE 1..4:\n+A\n+B\n+NEW\n+D\nINSERT BEFORE 2:\n+INS","A\nINS\nB\nNEW\nD\n",["REPLACE 1..4 → 1, 3..5\n","INSERT BEFORE 2 → 2; old 2+ shifted +1\n"]],
    ["delete-boundary","DELETE 3\nINSERT BEFORE 3:\n+INS","A\nB\nINS\nD\n",["INSERT BEFORE 3 → 3\n","DELETE 3 → removed at 4\n"]],
    ["equal-inserts","INSERT BEFORE 3:\n+FIRST\nINSERT AFTER 2:\n+SECOND","A\nB\nFIRST\nSECOND\nC\nD\n",["INSERT BEFORE 3 → 3\n","INSERT AFTER 2 → 4; old 3+ shifted +2\n"]],
    ["head-tail-multiline","REPLACE 1:\n+NEW1\n+NEW2\nINSERT AT START:\n+HEAD\nINSERT AT END:\n+TAIL1\n+TAIL2","HEAD\nNEW1\nNEW2\nB\nC\nD\nTAIL1\nTAIL2\n",["INSERT AT START → 1\n","REPLACE 1 → 2..3; old 2+ shifted +2\n","INSERT AT END → 7..8\n"]],
    ["wide-context-reversed","INSERT BEFORE 2:\n+INS\nREPLACE 1..4:\n+A\n+B\n+NEW\n+D","A\nINS\nB\nNEW\nD\n",["REPLACE 1..4 → 1, 3..5\n","INSERT BEFORE 2 → 2; old 2+ shifted +1\n"]],
    ["delete-before-reversed","INSERT BEFORE 3:\n+INS\nDELETE 3","A\nB\nINS\nD\n",["INSERT BEFORE 3 → 3\n","DELETE 3 → removed at 4\n"]],
    ["delete-after-boundary","DELETE 3\nINSERT AFTER 3:\n+INS","A\nB\nINS\nD\n",["DELETE 3 → removed at 3\n","INSERT AFTER 3 → 3\n"]],
    ["replace-after-boundary","REPLACE 3:\n+NEW1\n+NEW2\nINSERT AFTER 3:\n+INS","A\nB\nNEW1\nNEW2\nINS\nD\n",["REPLACE 3 → 3..4\n","INSERT AFTER 3 → 5; old 4+ shifted +2\n"]],
    ["tail-alias","INSERT AT END:\n+FIRST\nINSERT AFTER 4:\n+SECOND","A\nB\nC\nD\nFIRST\nSECOND\n",["INSERT AT END → 5\n","INSERT AFTER 4 → 6\n"]],
    ["head-alias","INSERT AT START:\n+FIRST\nINSERT BEFORE 1:\n+SECOND","FIRST\nSECOND\nA\nB\nC\nD\n",["INSERT AT START → 1\n","INSERT BEFORE 1 → 2; old 1+ shifted +2\n"]],
  ];
  for (const [name, operations, expected, coordinates] of cases) {
    await t.test(name, async () => {
      const cwd = await fixture();
      const path = join(cwd, `${name}.txt`);
      await writeFile(path, "A\nB\nC\nD\n");
      const read = await renderRead({ cwd, path: `${path}:1-4` });
      const result = await applyPatchResult({ cwd, patch: `${header(read.text)}\n${operations}` });
      assert.equal(result.details.status, "success", name);
      assert.equal(await readFile(path, "utf8"), expected, name);
      const positions = coordinates.map(coordinate => result.text.indexOf(coordinate));
      assert.ok(positions.every((position, index) => position >= 0 && position > (positions[index - 1] ?? -1)), `${name}: ${coordinates.join("")}\n${result.text}`);
      const followUp = await applyPatchResult({ cwd, patch: `${header(result.text)}\nREPLACE 3:\n+FOLLOWUP` });
      assert.equal(followUp.details.status, "success", `${name}: final-coordinate authority`);
      assert.equal((await readFile(path, "utf8")).split("\n")[2], "FOLLOWUP", name);
    });
  }
});

test("same-path sections compose narrow islands rather than wider authored context", async () => {
  const cwd = await fixture();
  const path = join(cwd, "wide-sections.txt");
  await writeFile(path, "A\nB\nC\nD\n");
  const h = header((await renderRead({ cwd, path: `${path}:1-4` })).text);
  const result = await applyPatchResult({ cwd, patch: `${h}\nREPLACE 1..4:\n+A\n+B\n+NEW\n+D\n${h}\nINSERT BEFORE 2:\n+INS` });
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "A\nINS\nB\nNEW\nD\n");
  assert.match(result.text, /REPLACE 1\.\.4 → 1, 3\.\.5\n.*INSERT BEFORE 2 → 2; old 2\+ shifted \+1\n/s);
});

test("stale multi-island authored replacement retains distinct execution associations", async () => {
  const cwd = await fixture();
  const path = join(cwd, "stale-islands.txt");
  await writeFile(path, "A\nB\nC\nD\nE\n");
  const h = header((await renderRead({ cwd, path: `${path}:1-5` })).text);
  await writeFile(path, "EXTERNAL\nA\nB\nC\nD\nE\n");
  const result = await applyPatchResult({ cwd, patch: `${h}\nREPLACE 1..5:\n+AA\n+B\n+CC\n+D\n+EE` });
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "EXTERNAL\nAA\nB\nCC\nD\nEE\n");
  assert.deepEqual(result.details.files[0].changes.map(change => change.island.operationIndex), [0, 0, 0]);
  const accepted = result.details.files[0].changes.filter(change => change.status === "accepted");
  assert.equal(accepted.length, 3);
  assert.equal(new Set(accepted.map(change => change.island.executionId)).size, 3);
  assert.deepEqual(accepted.map(change => change.island.islandLineage), [[0, 0], [1, 0], [2, 0]]);
  assert.deepEqual(accepted.map(change => change.coordinates), [[{ start: 2, end: 2 }], [{ start: 4, end: 4 }], [{ start: 6, end: 6 }]]);
  assert.match(result.text, /REPLACE 1\.\.5 → 2\.\.6\n/);
});

test("registered edit executes boundary composition and certifies final-coordinate continuation", async () => {
  const cwd = await fixture();
  const path = join(cwd, "registered.txt");
  await writeFile(path, "A\nB\nC\nD\n");
  const h = header((await renderRead({ cwd, path: `${path}:1-4` })).text);
  let edit;
  registerEditTool({ registerTool(tool) { edit = tool; } });
  const ctx = { cwd, sessionManager: { getSessionId: () => cwd, getBranch: () => [] } };
  const result = await edit.execute("compose", { input: `${h}\nREPLACE 3:\n+NEW\nINSERT BEFORE 3:\n+INS` }, undefined, undefined, ctx);
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "A\nB\nINS\nNEW\nD\n");
  const text = result.content[0].text;
  assert.match(text, /INSERT BEFORE 3 → 3\n.*REPLACE 3 → 4; old 4\+ shifted \+1\n/s);
  const followUp = await edit.execute("continue", { input: `${header(text)}\nREPLACE 4:\n+FOLLOWUP` }, undefined, undefined, ctx);
  assert.equal(followUp.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "A\nB\nINS\nFOLLOWUP\nD\n");
});

test("wide unchanged context lands cleanly and grants full #NEW_HASH follow-up authority", async () => {
  const cwd = await fixture();
  const path = join(cwd, "wide-authority.txt");
  const lines = Array.from({ length: 24 }, (_, index) => `row ${index + 1}`);
  await writeFile(path, `${lines.join("\n")}\n`);
  // Partial-island seenLines safety: unseen lines 1 & 4..24 refuse until read; full read grants full authority.
  const partialH = header((await renderRead({ cwd, path: `${path}:2-3` })).text);
  const body = [...lines];
  body[2] = "NEW";
  const refusedUnseen = await applyPatchResult({ cwd, patch: `${partialH}\nREPLACE 1..24:\n${body.map(line => `+${line}`).join("\n")}` });
  assert.equal(refusedUnseen.details.status, "error");
  const h = header((await renderRead({ cwd, path: `${path}:1-24` })).text);
  const result = await applyPatchResult({ cwd, patch: `${h}\nREPLACE 1..24:\n${body.map(line => `+${line}`).join("\n")}\nINSERT BEFORE 2:\n+INS` });
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(path, "utf8"), `${[lines[0], "INS", lines[1], "NEW", ...lines.slice(3)].join("\n")}\n`);
  const followUp = await applyPatchResult({ cwd, patch: `${header(result.text)}\nREPLACE 22:\n+UPDATED_22` });
  assert.equal(followUp.details.files[0].status, "landed");
  assert.equal((await readFile(path, "utf8")).split("\n")[21], "UPDATED_22");
});
