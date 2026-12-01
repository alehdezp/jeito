import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyPatch } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";

const HEADER_RE = /^\[(.+)#([0-9A-F]{8})\]/m;
const fixture = () => mkdtemp(join(tmpdir(), "pi-edit-reject-preview-"));

async function certify(cwd, path) {
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  return HEADER_RE.exec(read)[0];
}

test("stale unremappable edits fail cleanly with [path#CURRENT_HASH] and live lines, never silently applied", async () => {
  const cwd = await fixture();
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const header = await certify(cwd, path);
  await writeFile(path, "one\nTWO-changed\nthree\n");
  const result = await applyPatch({ cwd, patch: `${header}\nREPLACE 2:\n+REPLACED`, sessionId: "stale-fail" });
  const message = String(result.text);
  assert.equal(result.details.status, "error");
  assert.equal(result.details.files[0].status, "failed");
  assert.match(message, /stale_hash/);
  assert.match(message, /2:TWO-changed/);
  assert.doesNotMatch(message, /HELD:|RETRY 1/);
  const after = await readFile(path, "utf8");
  assert.equal(after, "one\nTWO-changed\nthree\n", "stale edit must not apply");
  // The returned [path#CURRENT_HASH] authorizes immediate retry in 1 turn.
  const current = /^\[[^\]\n]+#[0-9A-F]{8}\](?=\n1:one\n2:TWO-changed)/m.exec(message);
  assert.ok(current, message);
  const retry = await applyPatch({ cwd, patch: `${current[0]}\nREPLACE 2:\n+REPLACED`, sessionId: "stale-fail" });
  assert.equal(retry.details.status, "success", retry.text);
  assert.equal(await readFile(path, "utf8"), "one\nREPLACED\nthree\n");
});

test("a matching [path#HASH] lands directly even after session restart with zero HELD: unseen", async () => {
  const cwd = await fixture();
  const path = join(cwd, "doc.txt");
  const content = "one\ntwo\nthree\n";
  await writeFile(path, content);
  // Post-restart simulation: tag minted from bytes, no session snapshot recorded.
  const { computeTag } = await import("../src/core/snapshot-store.ts");
  const { normalizeForSnapshot } = await import("../src/core/text-normalize.ts");
  const header = `[${path}#${computeTag(normalizeForSnapshot(content))}]`;
  const result = await applyPatch({ cwd, patch: `${header}\nREPLACE 2:\n+TWO`, sessionId: "restart-direct" });
  assert.equal(result.details.status, "success");
  assert.equal(result.details.files[0].status, "landed");
  assert.equal(await readFile(path, "utf8"), "one\nTWO\nthree\n");
});

test("unknown hash rejection embeds fresh [path#CURRENT_HASH] live preview and retry guidance", async () => {
  const cwd = await fixture();
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const result = await applyPatch({ cwd, patch: `[${path}#deadbeef]\nREPLACE 2:\n+TWO`, sessionId: "reject-unknown" });
  assert.equal(result.details.status, "error");
  const message = String(result.text);
  assert.match(message, /unknown_hash/);
  assert.match(message, /hash #DEADBEEF does not match current file #[0-9A-F]{8}/);
  assert.match(message, /2:two/);
  assert.match(message, /Retry using \[.*doc\.txt#[0-9A-F]{8}\] and the current line numbers above\./);
});
