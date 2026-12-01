import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { applyPatch } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import { executeWrite } from "../src/core/write-core.ts";

// edit and write never author bytes the caller did not: Markdown `updated`,
// `created` and README wrappers are the author's duty, never the tools'.
const current = text => text.replace(/^.* → (?=\[)/gm, "");
const header = text => current(text).match(/^\[[^\]\n]+#[0-9A-F]{8}\]/m)?.[0];
const tag = text => current(text).match(/^\[[^\]\n]+#([0-9A-F]{8})\]/m)?.[1];
async function fixture(t, content, name = "doc.md") {
  const cwd = await mkdtemp(join(tmpdir(), "markdown-authored-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, name);
  await mkdir(dirname(path), { recursive: true });
  if (content !== undefined) await writeFile(path, content);
  return { cwd, path };
}
async function edit(f, patch, range = "1-") {
  const read = await renderRead({ cwd: f.cwd, path: `${f.path}:${range}` });
  return applyPatch({ cwd: f.cwd, patch: `${header(read.text)}\nREPLACE ${patch}` });
}
async function assertDisk(f, result, expected) {
  const disk = await readFile(f.path, "utf8");
  assert.equal(disk, expected);
  assert.equal(tag(result.text), computeTag(disk));
  assert.equal("metadata" in result.details.files[0], false);
}

test("write creates new Markdown byte-identical, with no frontmatter or README wrapper", async t => {
  for (const [name, content] of [[".pi/goals/g/goal.md", "# Goal\n"], ["README.md", "# Project\nBody\n"], ["doc.md", ""]]) {
    const f = await fixture(t, undefined, name);
    const result = await executeWrite({ ...f, content });
    await assertDisk(f, result, content);
    const rows = content ? content.split("\n").slice(0, -1) : [];
    assert.deepEqual(result.details.files[0].delta.writtenRows, rows.map((text, index) => ({ line: index + 1, text })));
    assert.deepEqual(result.details.files[0].changes[0].coordinates, rows.length ? [{ start: 1, end: rows.length }] : undefined);
  }
});

test("write keeps supplied updated/created, BOM and CRLF verbatim on create and overwrite", async t => {
  const f = await fixture(t, undefined);
  const first = '﻿---\r\ncreated: 1999-01-01\r\nupdated: "1999-01-01 00Z"\r\n---\r\nBody\r\n';
  await assertDisk(f, await executeWrite({ ...f, content: first }), first);
  await assertDisk(f, await executeWrite({ ...f, overwrite: true, content: "New body\n" }), "New body\n");
  assert.match((await executeWrite({ ...f, overwrite: true, content: "New body\n" })).text, /No content changes/);
});

test("Markdown starting with a --- rule, or with unparsable YAML, edits and writes fine", async t => {
  for (const content of ["---\n# Title\nBody\n", "---\nupdated: a\nupdated: b\n---\nBody\n", "---\nupdated: [a\n"]) {
    const f = await fixture(t, content);
    const rows = content.split("\n");
    const last = rows.length - 1;
    const result = await edit(f, `${last}:\n+Changed`);
    assert.equal(result.details.status, "success", result.text);
    const expected = [...rows.slice(0, last - 1), "Changed", ""].join("\n");
    await assertDisk(f, result, expected);
    const overwrite = expected + "more\n";
    await assertDisk(f, await executeWrite({ ...f, overwrite: true, content: overwrite }), overwrite);
  }
});

test("REPLACE spanning updated: in frontmatter lands verbatim beside a body edit", async t => {
  const f = await fixture(t, '---\ntitle: Doc\nupdated: "old"\n---\nBody\n');
  const read = await renderRead({ cwd: f.cwd, path: f.path });
  const result = await applyPatch({ cwd: f.cwd, patch: `${header(read.text)}\nREPLACE 2..3:\n+title: New\n+updated: "1999-01-01 00Z"\nREPLACE 5:\n+Changed` });
  assert.equal(result.details.status, "success", result.text);
  assert.ok(result.details.files[0].changes.every(change => change.status === "accepted"));
  await assertDisk(f, result, '---\ntitle: New\nupdated: "1999-01-01 00Z"\n---\nChanged\n');
  const inserted = await fixture(t, "---\ntitle: Doc\n---\nBody\n");
  const insert = await applyPatch({ cwd: inserted.cwd, patch: `${header((await renderRead({ cwd: inserted.cwd, path: inserted.path })).text)}\nINSERT BEFORE 3:\n+'updated': mine` });
  await assertDisk(inserted, insert, "---\ntitle: Doc\n'updated': mine\n---\nBody\n");
});

test("README edits never add, convert or remove a wrapper", async t => {
  for (const content of ["# Doc\nBody\n", '---\ntitle: Doc\n---\n# Doc\nBody\n', '<!--\n---\nupdated: "old"\n---\n-->\n# Doc\nBody\n']) {
    const f = await fixture(t, content, "README.md");
    const rows = content.split("\n");
    const result = await edit(f, `${rows.length - 1}:\n+Changed`);
    await assertDisk(f, result, [...rows.slice(0, -2), "Changed", ""].join("\n"));
  }
});

test("the ledger reports only authored islands; final coordinates equal source coordinates", async t => {
  const f = await fixture(t, "# Goal\nBody\nUnchanged\n");
  const result = await edit(f, "2:\n+Changed");
  await assertDisk(f, result, "# Goal\nChanged\nUnchanged\n");
  assert.doesNotMatch(result.text, /metadata:/);
  assert.match(result.text, /\n  REPLACE 2 → 2\n/);
  assert.deepEqual(result.details.files[0].changes[0].coordinates, [{ start: 2, end: 2 }]);
  const follow = await applyPatch({ cwd: f.cwd, patch: `${header(result.text)}\nREPLACE 3:\n+Still authorized` });
  assert.equal(follow.details.status, "success");
});

test("a distant Markdown edit previews and grants exactly its own rows", async t => {
  const f = await fixture(t, Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  const result = await edit(f, "40:\n+Changed", "40-40");
  assert.match(result.text, /\n  REPLACE 40 → 40\n\n\[.*\]\n38:line 38\n39:line 39\n40:Changed\n41:line 41\n42:line 42$/);
  const state = snapshots.byTag(canonicalExistingPath(f.path), tag(result.text));
  assert.deepEqual([...state.seenLines].sort((a, b) => a - b), [38, 39, 40, 41, 42]);
  const held = await applyPatch({ cwd: f.cwd, patch: `${header(result.text)}\nREPLACE 10:\n+Unauthorized` });
  assert.notEqual(held.details.status, "success");
});

test("boundary operation markers keep source rows and continuation authority", async t => {
  for (const name of ["doc.md", "README.md"]) {
    const f = await fixture(t, "A\nB\nC\nD\n", name);
    const read = await renderRead({ cwd: f.cwd, path: f.path });
    const result = await applyPatch({ cwd: f.cwd, patch: `${header(read.text)}\nREPLACE 3:\n+NEW\nINSERT BEFORE 3:\n+INS` });
    assert.equal(result.details.status, "success");
    await assertDisk(f, result, "A\nB\nINS\nNEW\nD\n");
    assert.ok(result.text.includes("INSERT BEFORE 3 → 3\n  REPLACE 3 → 4; old 4+ shifted +1\n"), result.text);
    const followUp = await applyPatch({ cwd: f.cwd, patch: `${header(result.text)}\nREPLACE 4:\n+FOLLOWUP` });
    assert.equal(followUp.details.status, "success");
    assert.equal((await readFile(f.path, "utf8")).split("\n")[3], "FOLLOWUP");
  }
});

test("no-op, unseen, cancelled and failed edits leave Markdown untouched", async t => {
  const content = "# Doc\nBody\n" + "unseen\n".repeat(50);
  const f = await fixture(t, content);
  assert.equal((await edit(f, "2:\n+Body")).details.files[0].status, "skipped");
  assert.equal(await readFile(f.path, "utf8"), content);
  // Use a new path and narrow read so the full read above grants no authority.
  const hidden = await fixture(t, content);
  const held = await edit(hidden, "40:\n+No authority", "1-2");
  assert.notEqual(held.details.status, "success");
  assert.equal(await readFile(hidden.path, "utf8"), content);
  const read = await renderRead({ cwd: f.cwd, path: f.path });
  const cancelled = await applyPatch({ cwd: f.cwd, patch: `${header(read.text)}\nREPLACE 2:\n+Changed`, signal: AbortSignal.abort() });
  assert.ok(cancelled.details.cancelled);
  assert.equal(await readFile(f.path, "utf8"), content);
  await chmod(f.path, 0o444);
  const failed = await edit(f, "2:\n+Changed");
  await chmod(f.path, 0o644);
  assert.equal(failed.details.status, "error");
  assert.equal(await readFile(f.path, "utf8"), content);
});

test("same-path sections compose and a held change retries after an independent edit", async t => {
  const f = await fixture(t, "one\ntwo\nthree\n");
  const h = header((await renderRead({ cwd: f.cwd, path: `${f.path}:1-3` })).text);
  const result = await applyPatch({ cwd: f.cwd, patch: `${h}\nREPLACE 1:\n+ONE\n${h}\nREPLACE 3:\n+THREE` });
  assert.equal(result.details.status, "success");
  await assertDisk(f, result, "ONE\ntwo\nTHREE\n");
  const g = await fixture(t, Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  const partial = await applyPatch({ cwd: g.cwd, patch: `${header((await renderRead({ cwd: g.cwd, path: `${g.path}:1-1` })).text)}\nREPLACE 1:\n+ONE\nREPLACE 40:\n+FORTY` });
  assert.equal(partial.details.status, "partial");
  assert.equal(partial.details.residuals.length, 1, partial.text);
  assert.equal((await applyPatch({ cwd: g.cwd, patch: "RETRY" })).details.status, "success");
  assert.match(await readFile(g.path, "utf8"), /^FORTY$/m);
});

test("dependency paths and symlink targets receive exactly the authored bytes", async t => {
  const f = await fixture(t, "Body\n", "node_modules/pkg/doc.md");
  await edit(f, "1:\n+Changed");
  assert.equal(await readFile(f.path, "utf8"), "Changed\n");
  const alias = join(f.cwd, "alias.md");
  await symlink(f.path, alias);
  await executeWrite({ cwd: f.cwd, path: alias, content: "Rewritten\n", overwrite: true });
  assert.equal(await readFile(f.path, "utf8"), "Rewritten\n");
});
