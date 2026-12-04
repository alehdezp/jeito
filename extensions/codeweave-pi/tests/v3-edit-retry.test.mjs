import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyPatch } from "../src/core/patch-apply.ts";
import { clearEditSession, recordNoChangeAttempt, resetNoChangeAttempts } from "../src/core/edit-retry.ts";
import { renderRead } from "../src/core/read-renderer.ts";

const HEADER_RE = /^\[(.+)#([0-9A-F]{8})\]/m;
const fixture = () => mkdtemp(join(tmpdir(), "pi-nav-edit-retry-"));
function header(text) {
  const match = HEADER_RE.exec(text.replace(/^.* → (?=\[)/gm, ""));
  assert.ok(match);
  return match[0];
}

test("RETRY ceremony is retired and multi-operation edits under matching [path#HASH] land atomically in 1 turn", async () => {
  const cwd = await fixture();
  const path = join(cwd, "direct.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  // Partial-island seenLines guard: editing unseen line 2 after reading only 1,3 refuses safely.
  const partialRead = (await renderRead({ cwd, path: `${path}:1-1,3-3` })).text;
  const blocked = await applyPatch({ cwd, patch: `${header(partialRead)}\nREPLACE 1:\n+ONE\nREPLACE 2:\n+TWO\nREPLACE 3:\n+THREE` });
  assert.equal(blocked.details.status, "error");
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const landed = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1:\n+ONE\nREPLACE 2:\n+TWO\nREPLACE 3:\n+THREE` });
  assert.equal(landed.details.status, "success");
  assert.deepEqual(landed.details.residuals, []);
  assert.deepEqual(landed.details.retry, { available: false, count: 0 });
  assert.equal(await readFile(path, "utf8"), "ONE\nTWO\nTHREE\n");
  await assert.rejects(() => applyPatch({ cwd, patch: "RETRY" }), /syntax_error/);
});

test("no-change attempt tracker stops a third identical no-op and resets cleanly", async () => {
  const cwd = await fixture();
  const path = join(cwd, "noop.txt");
  await writeFile(path, "alpha\nbeta\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const h = header(read);
  const noop = `${h}\nREPLACE 1:\n+alpha`;
  assert.equal((await applyPatch({ cwd, patch: noop })).details.status, "success");
  assert.equal((await applyPatch({ cwd, patch: noop })).details.status, "success");
  const third = await applyPatch({ cwd, patch: noop });
  assert.equal(third.details.status, "error");
  assert.equal(third.details.files[0].status, "failed");
  assert.match(third.text, /repeated_no_change/);
  clearEditSession(cwd);
  assert.equal((await applyPatch({ cwd, patch: noop })).details.status, "success");
  resetNoChangeAttempts(cwd, path);
  assert.equal(recordNoChangeAttempt("s1", "p1"), 1);
  assert.equal(recordNoChangeAttempt("s1", "p1"), 2);
  clearEditSession("s1");
  assert.equal(recordNoChangeAttempt("s1", "p1"), 1);
});
