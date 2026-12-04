import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { applyPatch as applyPatchResult } from "../src/core/patch-apply.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { normalizeSummaryResult } from "../src/core/summary-normalize.ts";
import { renderSmartSummaryWithMetadata } from "../src/core/summary-renderer.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import { computeTag, SnapshotStore, snapshots } from "../src/core/snapshot-store.ts";
import { editParams } from "../src/tools/edit.ts";
import { executeWrite } from "../src/core/write-core.ts";
import { withLocalFileMutationQueues } from "../src/core/mutation-queue.ts";
const applyPatch = async params => (await applyPatchResult(params)).text;

const HEADER_RE = /^\[(.+)#([0-9A-F]{8})\]/m;
const execFileP = promisify(execFile);

async function fixture() {
  return mkdtemp(join(tmpdir(), "pi-nav-hashline-"));
}

function header(text) {
  const match = HEADER_RE.exec(text.replace(/^.* → (?=\[)/gm, ""));
  assert.ok(match, `missing hashline header:\n${text}`);
  return match[0];
}

test("edit exposes only the current hashline input, optional verify, and optional cwd contract", () => {
  assert.deepEqual(Object.keys(editParams.properties), ["input", "verify", "cwd"]);
});

test("public edit hashes use exactly eight hex digits and reject four-hex legacy input", async () => {
  const cwd = await fixture();
  const path = join(cwd, "eight.txt");
  await writeFile(path, "one\n");
  const read = (await renderRead({ cwd, path: `${path}:1-1` })).text;
  assert.match(read, HEADER_RE);
  await assert.rejects(applyPatch({ cwd, patch: `[${path}#${header(read).slice(-5, -1)}]\nREPLACE 1:\n+ONE` }), /eight-hex hash/);
});


test("eight-hex collisions fail closed and relocation preserves one exact digest", () => {
  const store = new SnapshotStore({ maxVersionsPerPath: 4 });
  const first = store.record("/tmp/collision.txt", "collision-64285\n", [1]);
  const second = store.record("/tmp/collision.txt", "collision-112346\n", [1]);
  assert.equal(first.tag, "EEC82692");
  assert.equal(second.tag, first.tag);
  assert.equal(store.byTag("/tmp/collision.txt", first.tag), undefined);
  assert.equal(store.findByTag(first.tag).length, 2);
  const destination = store.record("/tmp/destination.txt", "occupied\n", [1]);
  assert.equal(store.relocate("/tmp/collision.txt", "/tmp/destination.txt", first.digest), false);
  store.invalidate(destination.canonicalPath);
  assert.equal(store.relocate("/tmp/collision.txt", "/tmp/moved.txt", first.digest), true);
  assert.equal(store.byTag("/tmp/collision.txt", first.tag), undefined);
  assert.equal(store.byTag("/tmp/moved.txt", first.tag)?.digest, first.digest);
});

test("whole-file write authorship supports a natural follow-up edit without rereading", async () => {
  const cwd = await fixture();
  const path = join(cwd, "written.txt");
  const content = `${Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
  const written = (await executeWrite({ cwd, path, content })).text;
  const edited = await applyPatch({ cwd, patch: `${header(written)}\nREPLACE 50:\n+LINE 50` });
  assert.match(edited, HEADER_RE);
  assert.match(await readFile(path, "utf8"), /^LINE 50$/m);
});

test("one multi-range read authorizes distant same-file operations in one edit", async () => {
  const cwd = await fixture();
  const path = join(cwd, "multi.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\nfive\nsix\n");

  const read = (await renderRead({ cwd, path: `${path}:1-2,5-6` })).text;
  assert.match(read, /^\[.*#\w{8}\]\n1:one\n2:two\n…\n5:five\n6:six/m);
  const edited = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 2:\n+TWO\nINSERT AFTER 5:\n+five-and-a-half` });

  assert.match(edited, HEADER_RE);
  assert.equal(await readFile(path, "utf8"), "one\nTWO\nthree\nfour\nfive\nfive-and-a-half\nsix\n");
});

test("multi-file validation holds an invalid operation while a valid file still lands", async () => {
  const cwd = await fixture();
  const a = join(cwd, "a.txt");
  const b = join(cwd, "b.txt");
  await writeFile(a, "a1\na2\n");
  await writeFile(b, "b1\nb2\n");
  const aRead = (await renderRead({ cwd, path: `${a}:1-2` })).text;
  const bRead = (await renderRead({ cwd, path: `${b}:1-2` })).text;

  const result = await applyPatch({ cwd, patch: `${header(aRead)}\nREPLACE 1:\n+A1\n${header(bRead)}\nREPLACE 99:\n+B99` });
  assert.match(result, /REPLACE 99 → REJECTED: .*outside the file \(2 rows\)/);
  assert.equal(await readFile(a, "utf8"), "A1\na2\n");
  assert.equal(await readFile(b, "utf8"), "b1\nb2\n");
});

test("multi-file commit failure preserves an earlier independently landed file", async () => {
  const cwd = await fixture();
  const a = join(cwd, "rollback-a.txt");
  const b = join(cwd, "rollback-b.txt");
  await writeFile(a, "a1\n");
  await writeFile(b, "b1\n");
  const aRead = (await renderRead({ cwd, path: `${a}:1` })).text;
  const bRead = (await renderRead({ cwd, path: `${b}:1` })).text;
  await chmod(b, 0o444);
  let result;
  try {
    result = await applyPatch({ cwd, patch: `${header(aRead)}\nREPLACE 1:\n+A1\n${header(bRead)}\nREPLACE 1:\n+B1` });
  } finally {
    await chmod(b, 0o644);
  }
  assert.match(result, /Needs attention/);
  assert.match(result, /commit_failed/);
  assert.equal(await readFile(a, "utf8"), "A1\n");
  assert.equal(await readFile(b, "utf8"), "b1\n");
});

test("atomic content replacement preserves mode and macOS extended attributes without staging debris", { skip: process.platform !== "darwin" }, async () => {
  const cwd = await fixture();
  const path = join(cwd, "metadata.txt");
  await writeFile(path, "before\n");
  await chmod(path, 0o640);
  await execFileP("/usr/bin/xattr", ["-w", "com.pi.navigation-test", "preserved", path]);
  const read = (await renderRead({ cwd, path: `${path}:1-1` })).text;
  await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1:\n+after` });
  assert.equal((await stat(path)).mode & 0o777, 0o640);
  const attribute = await execFileP("/usr/bin/xattr", ["-p", "com.pi.navigation-test", path]);
  assert.equal(attribute.stdout.trim(), "preserved");
  assert.deepEqual((await readdir(cwd)).filter(name => name.includes(".pi-edit-")), []);
});

test("DELETE FILE requires an exact current hash and removes the snapshot", async () => {
  const cwd = await fixture();
  const path = join(cwd, "delete-me.txt");
  await writeFile(path, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${path}:1-1` })).text;
  const result = await applyPatch({ cwd, patch: `${header(read)}\nDELETE FILE` });
  assert.match(result, /Deleted file .*delete-me\.txt \(verified hash #[0-9A-F]{8}\)/);
  await assert.rejects(access(path), /ENOENT/);
  await writeFile(path, "replacement\n");
  assert.match(await applyPatch({ cwd, patch: `${header(read)}\nDELETE FILE` }), /unknown_hash|whole-file operations require the exact current hash/);
  assert.equal(await readFile(path, "utf8"), "replacement\n");
});

test("MOVE FILE preserves bytes, hash authority, and supports an immediate edit at the destination", async () => {
  const cwd = await fixture();
  await mkdir(join(cwd, "moved"));
  const source = join(cwd, "source.txt");
  const destination = join(cwd, "moved", "destination.txt");
  await writeFile(source, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${source}:1-2` })).text;
  const originalHash = HEADER_RE.exec(read)?.[2];
  const moved = await applyPatch({ cwd, patch: `${header(read)}\nMOVE FILE TO moved/destination.txt` });
  assert.match(moved, new RegExp(`^\\[moved/destination\\.txt#${originalHash}\\]`, "m"));
  await assert.rejects(access(source), /ENOENT/);
  assert.equal(await readFile(destination, "utf8"), "one\ntwo\n");
  const edited = await applyPatch({ cwd, patch: `${header(moved)}\nREPLACE 2:\n+TWO` });
  assert.match(edited, HEADER_RE);
  assert.equal(await readFile(destination, "utf8"), "one\nTWO\n");
});

test("whole-file operations reject destination, symlink, and mixed-operation hazards", async () => {
  const cwd = await fixture();
  const source = join(cwd, "hazard.txt");
  const existing = join(cwd, "EXISTING.txt");
  await writeFile(source, "safe\n");
  await writeFile(existing, "occupied\n");
  const read = (await renderRead({ cwd, path: `${source}:1` })).text;
  assert.match(await applyPatch({ cwd, patch: `${header(read)}\nMOVE FILE TO existing.txt` }), /casefold_collision|destination_exists/);
  assert.match(await applyPatch({ cwd, patch: `${header(read)}\nDELETE FILE\nREPLACE 1:\n+unsafe` }), /whole-file operation must be the only operation|must be the only operation/);
  const link = join(cwd, "link.txt");
  await symlink(source, link);
  const linkRead = (await renderRead({ cwd, path: `${link}:1` })).text;
  assert.match(await applyPatch({ cwd, patch: `${header(linkRead)}\nDELETE FILE` }), /symlink_source/);
  assert.equal(await readFile(source, "utf8"), "safe\n");
});

test("MOVE FILE accepts an explicit destination outside the session root", async () => {
  const cwd = await fixture();
  const source = join(cwd, "external-move.txt");
  const destination = join(cwd, "..", `external-move-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  await writeFile(source, "outside\n");
  const read = (await renderRead({ cwd, path: `${source}:1` })).text;
  const moved = await applyPatch({ cwd, patch: `${header(read)}\nMOVE FILE TO ${destination}` });
  assert.match(moved, /Moved/);
  assert.equal(await readFile(destination, "utf8"), "outside\n");
  await rm(destination, { force: true });
});

test("mixed DELETE FILE and content commit failure keeps the independent deletion landed", async () => {
  const cwd = await fixture();
  const deleted = join(cwd, "rollback-delete.txt");
  const blocked = join(cwd, "rollback-blocked.txt");
  await writeFile(deleted, "restore me\n");
  await writeFile(blocked, "blocked\n");
  const deleteRead = (await renderRead({ cwd, path: `${deleted}:1` })).text;
  const blockedRead = (await renderRead({ cwd, path: `${blocked}:1` })).text;
  await chmod(blocked, 0o444);
  let result;
  try {
    result = await applyPatch({ cwd, patch: `${header(deleteRead)}\nDELETE FILE\n${header(blockedRead)}\nREPLACE 1:\n+BLOCKED` });
  } finally {
    await chmod(blocked, 0o644);
  }
  assert.match(result, /Needs attention/);
  await assert.rejects(access(deleted), /ENOENT/);
  assert.equal(await readFile(blocked, "utf8"), "blocked\n");
});

test("overlapping multi-path mutation queues serialize without path-order deadlock", async () => {
  const events = [];
  const first = withLocalFileMutationQueues(["/tmp/b", "/tmp/a"], async () => {
    events.push("first:start");
    await new Promise(resolve => setTimeout(resolve, 25));
    events.push("first:end");
  });
  const second = withLocalFileMutationQueues(["/tmp/a", "/tmp/b"], async () => {
    events.push("second:start");
    events.push("second:end");
  });
  await Promise.all([first, second]);
  assert.deepEqual(events, ["first:start", "first:end", "second:start", "second:end"]);
});

test("matching current [path#HASH] lands edits on any line directly in 1 turn with zero HELD: unseen", async () => {
  const cwd = await fixture();
  const path = join(cwd, "seen.txt");
  await writeFile(path, "l1\nl2\nl3\nl4\nl5\n");
  // Partial-island seenLines guard: unseen line 4 refuses on :1-2; full read authorizes line 4 directly in 1 turn.
  const partialRead = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const blocked = await applyPatch({ cwd, patch: `${header(partialRead)}\nREPLACE 4:\n+L4` });
  assert.match(blocked, /Refused mutation across unseen lines 4/);
  const read = (await renderRead({ cwd, path: `${path}:1-5` })).text;
  const input = `${header(read)}\nREPLACE 4:\n+L4`;

  const landed = await applyPatch({ cwd, patch: input });
  assert.doesNotMatch(landed, /HELD:|Held:|RETRY/);
  assert.match(landed, HEADER_RE);
  assert.equal(await readFile(path, "utf8"), "l1\nl2\nl3\nL4\nl5\n");
});

test("stale same-line anchors recover when an earlier edit changed another region", async () => {
  const cwd = await fixture();
  const path = join(cwd, "chain.txt");
  await writeFile(path, "l1\nl2\nl3\nl4\nl5\nl6\n");
  const read = (await renderRead({ cwd, path: `${path}:1-6` })).text;
  const oldHeader = header(read);
  await applyPatch({ cwd, patch: `${oldHeader}\nREPLACE 2:\n+L2` });

  const recovered = await applyPatch({ cwd, patch: `${oldHeader}\nREPLACE 5:\n+L5` });
  assert.equal(await readFile(path, "utf8"), "l1\nL2\nl3\nl4\nL5\nl6\n");
});

test("stale original insert anchor remaps after an earlier insert shifts the observed line", async () => {
  const cwd = await fixture();
  const path = join(cwd, "insert-shift.txt");
  await writeFile(path, "l1\nl2\nl3\nl4\nl5\nl6\n");
  const read = (await renderRead({ cwd, path: `${path}:1-6` })).text;
  const oldHeader = header(read);
  await applyPatch({ cwd, patch: `${oldHeader}\nINSERT BEFORE 1:\n+prepended` });

  const recovered = await applyPatch({ cwd, patch: `${oldHeader}\nINSERT AFTER 5:\n+after-l5` });
  assert.equal(await readFile(path, "utf8"), "prepended\nl1\nl2\nl3\nl4\nl5\nafter-l5\nl6\n");
});

test("stale anchors remap one proven uniform line shift", async () => {
  const cwd = await fixture();
  const path = join(cwd, "shift.txt");
  await writeFile(path, "l1\nl2\nl3\nl4\nl5\nl6\n");
  const read = (await renderRead({ cwd, path: `${path}:1-6` })).text;
  const oldHeader = header(read);
  await applyPatch({ cwd, patch: `${oldHeader}\nINSERT AFTER 2:\n+inserted` });

  await applyPatch({ cwd, patch: `${oldHeader}\nREPLACE 5:\n+L5` });
  assert.equal(await readFile(path, "utf8"), "l1\nl2\ninserted\nl3\nl4\nL5\nl6\n");
});
test("stale recovery remaps shifted lines and records full #NEW_HASH authority for follow-ups", async () => {
  const cwd = await fixture();
  const path = join(cwd, "shifted-provenance.txt");
  const original = `${Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
  await writeFile(path, original);
  const read = (await renderRead({ cwd, path: `${path}:80-80,90-90` })).text;
  const oldHeader = header(read);
  await writeFile(path, `external header\n${original}`);

  const recovered = await applyPatch({ cwd, patch: `${oldHeader}\nREPLACE 90:\n+LINE 90` });
  assert.match(await readFile(path, "utf8"), /^LINE 90$/m);
  const followUp = await applyPatch({ cwd, patch: `${header(recovered)}\nREPLACE 81:\n+LINE 80 UPDATED` });
  assert.match(followUp, /REPLACE 81 → 81/);
  assert.match(await readFile(path, "utf8"), /^LINE 80 UPDATED$/m);
});

test("stale recovery fails cleanly on an anchor changed by an earlier edit with fresh [path#CURRENT_HASH] window", async () => {
  const cwd = await fixture();
  const path = join(cwd, "conflict.txt");
  await writeFile(path, "l1\nl2\nl3\n");
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const oldHeader = header(read);
  await applyPatch({ cwd, patch: `${oldHeader}\nREPLACE 2:\n+FIRST` });
  const failed = await applyPatchResult({ cwd, patch: `${oldHeader}\nREPLACE 2:\n+SECOND` });
  assert.equal(failed.details.status, "error");
  assert.equal(failed.details.files[0].status, "failed");
  assert.match(failed.text, /stale_hash/);
  const currentTag = computeTag("l1\nFIRST\nl3\n");
  assert.match(failed.text, new RegExp(`#${currentTag}\\]`));
  assert.match(failed.text, /2:FIRST/);
  assert.doesNotMatch(failed.text, /HELD:|RETRY 1/);
  assert.equal(await readFile(path, "utf8"), "l1\nFIRST\nl3\n");
});

test("structural summaries preserve source rows, elisions, and grouped range guidance", () => {
  const lines = Array.from({ length: 40 }, (_, index) => index === 4 ? "export function work() {" : index === 29 ? "}" : `line ${index + 1}`);
  const text = normalizeSummaryResult({ cwd: "/tmp", absolutePath: "/tmp/demo.ts", displayPath: "demo.ts", kind: "file", lines, text: lines.join("\n"), extension: ".ts" }, {
    title: "source summary",
    totalLines: 40,
    entries: [{ label: "function work", start: 5, end: 30, kind: "function" }],
  });
  assert.match(text, /1:line 1/);
  assert.match(text, /5:export function work/);
  assert.match(text, /30:}/);
  assert.match(text, /…/);
  assert.match(text, /demo\.ts:\d+\.\.\d+(?:,\d+\.\.\d+)?/);
});

test("fresh edit output supports a shifted follow-up edit without another read", async () => {
  const cwd = await fixture();
  const path = join(cwd, "follow-up.txt");
  await writeFile(path, "l1\nl2\nl3\nl4\nl5\nl6\n");
  const read = (await renderRead({ cwd, path: `${path}:1-6` })).text;
  const first = await applyPatch({ cwd, patch: `${header(read)}\nINSERT AFTER 2:\n+inserted` });
  assert.match(first, /INSERT AFTER 2 → 3; old 3\+ shifted \+1\n/, "the ledger states where the previously read old row 5 moved");

  const second = await applyPatch({ cwd, patch: `${header(first)}\nREPLACE 6:\n+L5` });
  assert.match(second, HEADER_RE);
  assert.equal(await readFile(path, "utf8"), "l1\nl2\ninserted\nl3\nl4\nL5\nl6\n");
});

test("multi-hunk edit results expose every post-edit coordinate for reread-free continuation", async () => {
  const cwd = await fixture();
  const path = join(cwd, "post-coordinates.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\nfive\nsix\n");
  const read = (await renderRead({ cwd, path: `${path}:1-6` })).text;
  const first = await applyPatch({ cwd, patch: `${header(read)}\nINSERT AFTER 2:\n+inserted\nREPLACE 5:\n+FIVE\nDELETE 3..4` });
  assert.match(first, /INSERT AFTER 2 → 3\n  DELETE 3\.\.4 → removed at 4\n  REPLACE 5 → 4; old 6\+ shifted -1\n/);
  assert.match(first, /\n3:inserted\n4:FIVE\n5:six\nEOF after 5$/);
  await applyPatch({ cwd, patch: `${header(first)}\nREPLACE 4:\n+FIVE AGAIN` });
  assert.equal(await readFile(path, "utf8"), "one\ntwo\ninserted\nFIVE AGAIN\nsix\n");
});

test("fresh edit hashes grant full #NEW_HASH authority for immediate follow-up edits", async () => {
  const cwd = await fixture();
  const path = join(cwd, "post-edit-unseen.txt");
  await writeFile(path, `${Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const first = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 2:\n+LINE 2` });
  const second = await applyPatch({ cwd, patch: `${header(first)}\nREPLACE 50:\n+LINE 50` });
  assert.doesNotMatch(second, /HELD:|Held:|RETRY/);
  assert.match(await readFile(path, "utf8"), /^LINE 50$/m);
});

test("current DELETE and INSERT edge operations compose under one original-line hash", async () => {
  const cwd = await fixture();
  const path = join(cwd, "ops.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\n");
  const read = (await renderRead({ cwd, path: `${path}:1-4` })).text;
  await applyPatch({ cwd, patch: `${header(read)}\nINSERT AT START:\n+zero\nDELETE 2..3\nINSERT AT END:\n+five` });
  assert.equal(await readFile(path, "utf8"), "zero\none\nfour\nfive\n");
});

test("repeated same-path sections compose when their hashes agree", async () => {
  const cwd = await fixture();
  const path = join(cwd, "merged.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const h = header(read);
  const edited = await applyPatch({ cwd, patch: `${h}\nREPLACE 1:\n+ONE\n${h}\nREPLACE 3:\n+THREE` });
  assert.match(edited, /Composed 2 same-path sections/);
  assert.equal(await readFile(path, "utf8"), "ONE\ntwo\nTHREE\n");
});

test("many operations under a matching [path#HASH] land atomically in one turn without unseen-cap holds", async () => {
  const cwd = await fixture();
  const path = join(cwd, "wide-unseen.txt");
  await writeFile(path, `${Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-100` })).text;
  const deletes = Array.from({ length: 41 }, (_, index) => `DELETE ${50 + index}`).join("\n");
  const landed = await applyPatch({ cwd, patch: `${header(read)}\n${deletes}` });
  assert.doesNotMatch(landed, /HELD:|Held:|RETRY/);
  const after = await readFile(path, "utf8");
  assert.doesNotMatch(after, /line 50\n/);
  assert.doesNotMatch(after, /line 90\n/);
  assert.equal(after.split("\n").length, 60);
});

test("full numbered read authorizes every displayed row without another read", async () => {
  const cwd = await fixture();
  const path = join(cwd, "raw-only.txt");
  const text = Array.from({ length: 150 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  await writeFile(path, text);
  const canonical = canonicalExistingPath(path);
  snapshots.invalidate(canonical);
  const raw = (await renderRead({ cwd, path: `${path}:full` })).text;
  assert.match(raw, HEADER_RE);
  assert.match(raw, /150:line 150/);
  assert.equal(snapshots.byTag(canonical, computeTag(text)).seenLines.size, 150);
  await applyPatch({ cwd, patch: `${header(raw)}\nREPLACE 150:\n+LAST` });
  assert.equal(await readFile(path, "utf8"), text.replace("line 150\n", "LAST\n"));
});

test("raw ranges extract only requested text with workspace hash tag and without minting a snapshot", async () => {
  const cwd = await fixture();
  const path = join(cwd, "raw-ranges.txt");
  const text = "one\ntwo\nthree\nfour\nfive\n";
  await writeFile(path, text);
  const raw = await renderRead({ cwd, path: `${path}:2-2,4-4:raw` });
  assert.equal(raw.text, "two\nfour\n");
  assert.equal(raw.tag, computeTag(text));
  assert.equal(snapshots.byTag(canonicalExistingPath(path), computeTag(text)), undefined);
  const bogus = await applyPatchResult({ cwd, patch: `[${path}#00000000]\nREPLACE 2:\n+TWO` });
  assert.equal(bogus.details.status, "error");
  assert.match(bogus.text, /unknown_hash/);
  assert.equal(await readFile(path, "utf8"), text);
});

test("oh-my-pi operation syntax is rejected in favor of the single natural language", async () => {
  const cwd = await fixture();
  const path = join(cwd, "canonical.txt");
  await writeFile(path, "one\n");
  const read = (await renderRead({ cwd, path: `${path}:1` })).text;
  assert.match(await applyPatch({ cwd, patch: `${header(read)}\nSWAP 1.=1:\n+ONE` }), /SWAP\/DEL\/INS syntax is not supported/);
  assert.match(await applyPatch({ cwd, patch: `${header(read)}\nDEL 1` }), /SWAP\/DEL\/INS syntax is not supported/);
  assert.match(await applyPatch({ cwd, patch: `${header(read)}\nINS.POST 1:\n+ONE` }), /SWAP\/DEL\/INS syntax is not supported/);
});

test("body-row recovery is explicit in the successful edit result", async () => {
  const cwd = await fixture();
  const path = join(cwd, "body-recovery.txt");
  await writeFile(path, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const numbered = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1:\n1:ONE` });
  assert.match(numbered, /Normalized 1 pasted LINE:TEXT body row/);
  const bare = await applyPatch({ cwd, patch: `${header(numbered)}\nREPLACE 2:\nTWO` });
  assert.match(bare, /Accepted 1 body row\(s\) without the canonical \+TEXT prefix/);
  assert.equal(await readFile(path, "utf8"), "ONE\nTWO\n");
});

test("validated structural summaries retain exact snapshot block spans", async () => {
  const cwd = await fixture();
  const path = join(cwd, "blocks.ts");
  const lines = Array.from({ length: 130 }, (_, index) => index === 9 ? "export function work() {" : index === 119 ? "}" : `// line ${index + 1}`);
  const provider = {
    name: "fixture-structural",
    priority: 1,
    canHandle: () => true,
    async summarize() {
      return { title: "source summary", totalLines: lines.length, entries: [{ start: 10, end: 120, label: "fn work()", kind: "function", confidence: "medium" }] };
    },
  };
  const rendered = await renderSmartSummaryWithMetadata({ cwd, absolutePath: path, displayPath: path, normalized: `${lines.join("\n")}\n`, lines, kind: "file" }, { providers: [provider] });
  assert.deepEqual(rendered?.blocks, [{ start: 10, end: 120, kind: "function", label: "function work", parser: "pi-nav-native", grammar: "typescript", grammarVersion: "native" }]);
  assert.match(rendered?.text ?? "", /Certified whole-block anchors: line 10 function work → 10\.\.120/);
});

test("tree-sitter certification replaces an incorrect heuristic span with the exact syntax boundary", async () => {
  const cwd = await fixture();
  const path = join(cwd, "bad-block.ts");
  const lines = ["// before", "function bad() {", "  return 1;", "}", "// not part of function", "// claimed end"];
  const provider = {
    name: "fixture-bad-structural",
    priority: 1,
    canHandle: () => true,
    async summarize() {
      return { title: "source summary", totalLines: lines.length, entries: [{ start: 2, end: 6, label: "fn bad()", kind: "function", confidence: "high" }] };
    },
  };
  const rendered = await renderSmartSummaryWithMetadata({ cwd, absolutePath: path, displayPath: path, normalized: `${lines.join("\n")}\n`, lines, kind: "file" }, { providers: [provider] });
  assert.deepEqual(rendered?.blocks, [{ start: 2, end: 4, kind: "function", label: "function bad", parser: "pi-nav-native", grammar: "typescript", grammarVersion: "native" }]);
});

test("full exact code reads certify deterministic blocks without a structural reread", async () => {
  const cwd = await fixture();
  const path = join(cwd, "exact-block.ts");
  await writeFile(path, "const before = 1;\nfunction work() {\n  return 1;\n}\nconst after = 2;\n");
  const read = await renderRead({ cwd, path: "exact-block.ts" });
  const tag = HEADER_RE.exec(read.text)?.[2];
  assert.ok(tag);
  const result = await applyPatch({ cwd, patch: `[exact-block.ts#${tag}]\nDELETE BLOCK AT 2` });
  assert.match(result, /Resolved DELETE BLOCK AT 2 to original lines 2\.\.4/);
  assert.equal(await readFile(path, "utf8"), "const before = 1;\nconst after = 2;\n");
});

test("natural block operations resolve only from exact snapshot metadata", async () => {
  const cwd = await fixture();
  const path = join(cwd, "block-ops.ts");
  const text = "function one() {\n  return 1;\n}\n\nfunction two() {\n  return 2;\n}\n";
  await writeFile(path, text);
  const canonical = canonicalExistingPath(path);
  const snapshot = snapshots.record(canonical, text, [1, 3, 5, 7], [
    { start: 1, end: 3, kind: "function", label: "fn one()" },
    { start: 5, end: 7, kind: "function", label: "fn two()" },
  ]);
  const result = await applyPatch({ cwd, patch: `[${path}#${snapshot.tag}]\nREPLACE BLOCK AT 1:\n+function one() { return 10; }\nINSERT AFTER BLOCK AT 5:\n+const afterTwo = true;` });
  assert.match(result, /Resolved REPLACE BLOCK AT 1 to original lines 1\.\.3/);
  assert.match(result, /Resolved INSERT AFTER BLOCK AT 5 to original lines 5\.\.7/);
  assert.equal(await readFile(path, "utf8"), "function one() { return 10; }\n\nfunction two() {\n  return 2;\n}\nconst afterTwo = true;\n");
});

test("fresh edit hashes retain unaffected certified blocks at their shifted coordinates", async () => {
  const cwd = await fixture();
  const path = join(cwd, "block-continuation.ts");
  const text = "function one() {\n  return 1;\n}\n\nfunction two() {\n  return 2;\n}\n";
  await writeFile(path, text);
  const canonical = canonicalExistingPath(path);
  const snapshot = snapshots.record(canonical, text, [1, 3, 5, 7], [
    { start: 1, end: 3, kind: "function", label: "fn one()" },
    { start: 5, end: 7, kind: "function", label: "fn two()" },
  ]);
  const first = await applyPatch({ cwd, patch: `[${path}#${snapshot.tag}]\nINSERT AT START:\n+// banner` });
  const second = await applyPatch({ cwd, patch: `${header(first)}\nDELETE BLOCK AT 6` });
  assert.match(second, /Resolved DELETE BLOCK AT 6 to original lines 6\.\.8/);
  assert.equal(await readFile(path, "utf8"), "// banner\nfunction one() {\n  return 1;\n}\n\n");
});

test("DELETE BLOCK AT removes one certified whole construct without reading its interior", async () => {
  const cwd = await fixture();
  const path = join(cwd, "delete-block.ts");
  const text = "const before = 1;\nfunction legacy() {\n  const hidden = 1;\n  return hidden;\n}\nconst after = 2;\n";
  await writeFile(path, text);
  const canonical = canonicalExistingPath(path);
  const snapshot = snapshots.record(canonical, text, [1, 2, 5, 6], [{ start: 2, end: 5, kind: "function", label: "fn legacy()" }]);
  const result = await applyPatch({ cwd, patch: `[${path}#${snapshot.tag}]\nDELETE BLOCK AT 2` });
  assert.match(result, /Resolved DELETE BLOCK AT 2 to original lines 2\.\.5/);
  assert.equal(await readFile(path, "utf8"), "const before = 1;\nconst after = 2;\n");
});

test("block operations resolve live via native outline on block starts and fail closed on non-block anchors", async () => {
  const cwd = await fixture();
  const path = join(cwd, "no-block.ts");
  await writeFile(path, "function maybe() {\n  return 1;\n}\nconst after = 2;\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const nonBlock = await applyPatchResult({ cwd, patch: `${header(read)}\nDELETE BLOCK AT 2` });
  assert.equal(nonBlock.details.status, "error");
  assert.match(nonBlock.text, /block_unavailable/);
  assert.match(await readFile(path, "utf8"), /function maybe/);
  const resolved = await applyPatch({ cwd, patch: `${header(read)}\nDELETE BLOCK AT 1` });
  assert.match(resolved, /Resolved DELETE BLOCK AT 1 to original lines 1\.\.3/);
  assert.equal(await readFile(path, "utf8"), "const after = 2;\n");
});

function numberedFixtureLines(count) {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`);
}

test("edit-enhancement baseline: unchanged unseen rows already permit a broad equal-length replacement", async () => {
  const cwd = await fixture();
  const path = join(cwd, "broad-unchanged.txt");
  const lines = numberedFixtureLines(100);
  await writeFile(path, `${lines.join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-100` })).text;
  const desired = [...lines];
  desired[0] = "LINE 1";
  desired[99] = "LINE 100";
  await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1..100:\n${desired.map(line => `+${line}`).join("\n")}` });
  assert.equal(await readFile(path, "utf8"), `${desired.join("\n")}\n`);
});

test("edit-enhancement v3: broad replacement under matching [path#HASH] lands directly in 1 turn", async () => {
  const cwd = await fixture();
  const path = join(cwd, "broad-unsafe.txt");
  const lines = numberedFixtureLines(100);
  await writeFile(path, `${lines.join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-100` })).text;
  const desired = [...lines];
  desired[0] = "LINE 1";
  desired[49] = "MIDDLE CHANGED";
  desired[99] = "LINE 100";
  const edited = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1..100:\n${desired.map(line => `+${line}`).join("\n")}` });
  assert.doesNotMatch(edited, /HELD:|Held:/);
  assert.equal(await readFile(path, "utf8"), `${desired.join("\n")}\n`);
});

test("edit-enhancement v3: 100 operations under matching [path#HASH] land atomically in 1 turn", async () => {
  const cwd = await fixture();
  const path = join(cwd, "many-operations.txt");
  const lines = numberedFixtureLines(100);
  await writeFile(path, `${lines.join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-100` })).text;
  const operations = lines.map((_, index) => `REPLACE ${index + 1}:\n+LINE ${index + 1}`).join("\n");
  const edited = await applyPatch({ cwd, patch: `${header(read)}\n${operations}` });
  assert.doesNotMatch(edited, /HELD:|Held:/);
  const landed = lines.map((_, index) => `LINE ${index + 1}`);
  assert.equal(await readFile(path, "utf8"), `${landed.join("\n")}\n`);
});

test("edit-enhancement baseline: separated equal-length changes reach the exact authored target", async () => {
  const cwd = await fixture();
  const path = join(cwd, "separated.txt");
  const lines = numberedFixtureLines(12);
  await writeFile(path, `${lines.join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-12` })).text;
  const desired = [...lines];
  desired[1] = "TWO";
  desired[6] = "SEVEN";
  desired[10] = "ELEVEN";
  await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1..12:\n${desired.map(line => `+${line}`).join("\n")}` });
  assert.equal(await readFile(path, "utf8"), `${desired.join("\n")}\n`);
});

test("edit-enhancement baseline: changed-length unique anchors currently apply as one broad replacement", async () => {
  const cwd = await fixture();
  const path = join(cwd, "changed-length-unique.txt");
  const lines = ["start", "alpha", "middle", "omega", "end"];
  await writeFile(path, `${lines.join("\n")}\n`);
  const read = (await renderRead({ cwd, path: `${path}:1-5` })).text;
  const desired = ["START", "alpha", "inserted", "middle", "omega", "END"];
  await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1..5:\n${desired.map(line => `+${line}`).join("\n")}` });
  assert.equal(await readFile(path, "utf8"), `${desired.join("\n")}\n`);
});

test("edit-enhancement v3: duplicate and crossing changed-length bodies land cleanly under matching [path#HASH]", async () => {
  for (const [name, lines, desired] of [
    ["duplicate", ["start", "same", "middle", "same", "end"], ["START", "same", "inserted", "middle", "same", "END"]],
    ["crossing", ["start", "alpha", "middle", "omega", "end"], ["START", "omega", "middle", "alpha", "END"]],
  ]) {
    const cwd = await fixture();
    const path = join(cwd, `${name}-anchors.txt`);
    await writeFile(path, `${lines.join("\n")}\n`);
    const read = (await renderRead({ cwd, path: `${path}:1-5` })).text;
    const edited = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1..5:\n${desired.map(line => `+${line}`).join("\n")}` });
    assert.doesNotMatch(edited, /HELD:|Held:/);
    assert.equal(await readFile(path, "utf8"), `${desired.join("\n")}\n`);
  }
});

test("edit-enhancement v3: multiple same-path sections compose atomically under one matching [path#HASH]", async () => {
  const cwd = await fixture();
  const path = join(cwd, "same-path-partial.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const h = header(read);
  const input = `${h}\nREPLACE 1:\n+ONE\n${h}\nREPLACE 2:\n+TWO\n${h}\nREPLACE 3:\n+THREE`;
  const landed = await applyPatch({ cwd, patch: input });
  assert.doesNotMatch(landed, /HELD:|Held:/);
  assert.equal(await readFile(path, "utf8"), "ONE\nTWO\nTHREE\n");
});

test("edit-enhancement baseline: repeating an insert after a lost response converges without duplication", async () => {
  const cwd = await fixture();
  const path = join(cwd, "lost-response.txt");
  await writeFile(path, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const first = await applyPatch({ cwd, patch: `${header(read)}\nINSERT AFTER 2:\n+tail` });
  await applyPatch({ cwd, patch: `${header(first)}\nINSERT AFTER 2:\n+tail` });
  assert.equal(await readFile(path, "utf8"), "one\ntwo\ntail\n");
});

test("edit-enhancement no-op guard stops a third identical already-satisfied attempt", async () => {
  const cwd = await fixture();
  const path = join(cwd, "no-op-loop.txt");
  await writeFile(path, "one\n");
  const read = (await renderRead({ cwd, path: `${path}:1` })).text;
  const input = `${header(read)}\nREPLACE 1:\n+one`;
  assert.match(await applyPatch({ cwd, patch: input }), /REPLACE 1 → unchanged/);
  assert.match(await applyPatch({ cwd, patch: input }), /REPLACE 1 → unchanged/);
  const third = await applyPatchResult({ cwd, patch: input });
  assert.equal(third.details.status, "error");
  assert.equal(third.details.files[0].status, "failed");
  assert.match(third.text, /repeated_no_change/);
});

test("edit-enhancement conflict groups reject every overlapping member and preserve unrelated islands", async () => {
  const cwd = await fixture();
  const path = join(cwd, "island-conflict.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\n");
  const read = (await renderRead({ cwd, path: `${path}:1-4` })).text;
  const result = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1..2:\n+ONE\n+TWO-A\nREPLACE 2..3:\n+TWO-B\n+THREE\nREPLACE 4:\n+FOUR` });
  assert.equal((result.match(/→ REJECTED:/g) ?? []).length, 2);
  assert.equal(await readFile(path, "utf8"), "one\ntwo\nthree\nFOUR\n");
});

test("edit-enhancement bounds rejection preserves a valid sibling operation", async () => {
  const cwd = await fixture();
  const path = join(cwd, "bounds-sibling.txt");
  await writeFile(path, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const result = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1:\n+ONE\nREPLACE 99:\n+OUTSIDE` });
  assert.match(result, /REPLACE 99 → REJECTED: .*outside the file \(2 rows\)/);
  assert.equal(await readFile(path, "utf8"), "ONE\ntwo\n");
});

test("edit-enhancement ambiguous repair rejects one operation without erasing a valid sibling", async () => {
  const cwd = await fixture();
  const path = join(cwd, "repair-sibling.txt");
  await writeFile(path, "before\nold\nafter\n");
  const read = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const result = await applyPatch({ cwd, patch: `${header(read)}\nREPLACE 1:\n+BEFORE\nREPLACE 2:\n+before\n+after` });
  assert.match(result, /REPLACE 2 → REJECTED: .*ambiguous_boundary_repair/);
  assert.equal(await readFile(path, "utf8"), "BEFORE\nold\nafter\n");
});

// Edit-result contract (refined-plan Examples A-H). The ledger names where
// each change landed and how unchanged old rows moved; the preview shows the
// seams; authority equals the complete rows the reply actually delivered.
async function landedEdit(name, content, range, ops, extra = {}) {
  const cwd = await fixture();
  const path = join(cwd, name);
  await writeFile(path, content);
  const read = (await renderRead({ cwd, path: `${path}:${range}` })).text;
  const patch = typeof ops === "function" ? ops(header(read)) : `${header(read)}\n${ops}`;
  const result = await applyPatchResult({ cwd, patch, ...extra });
  const text = result.text.replaceAll(`${cwd}/`, "");
  const [ledger, preview = ""] = text.split("\n\n");
  return { cwd, path, result, text, ledger: ledger.split("\n").slice(1).join("\n"), preview: preview.split("\n").slice(1).join("\n") };
}
const sixRows = "alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\n";
const seen = async path => [...snapshots.byContent(canonicalExistingPath(path), await readFile(path, "utf8")).seenLines].sort((a, b) => a - b);

test("edit result A: a growing replacement reports its final range, the shift below it, and both seams", async () => {
  const code = Array.from({ length: 60 }, (_, i) => i === 39 ? "function invalidate(key) {" : i === 40 ? "  drop(key);" : `line${i + 1}();`).join("\n") + "\n";
  const body = Array.from({ length: 18 }, (_, i) => `+step${String(i + 1).padStart(2, "0")}();`).join("\n");
  const { cwd, path, result, ledger, preview } = await landedEdit("cache.ts", code, "25-39", `REPLACE 25..39:\n${body}`);
  assert.match(result.text, /^\[[^\n]+#[0-9A-F]{8}\] → \[[^\n]+#[0-9A-F]{8}\]\n/);
  assert.equal(ledger, "  REPLACE 25..39 → 25..42; old 40+ shifted +3");
  assert.equal(preview.replace(/\n\[Symbols:[^\n]*\]$/, ""), "19:line19();\n20:line20();\n21:line21();\n22:line22();\n23:line23();\n24:line24();\n25:step01();\n26:step02();\n… lines 27..40 omitted …\n41:step17();\n42:step18();\n43:function invalidate(key) {\n44:  drop(key);\n45:line42();\n46:line43();\n47:line44();\n48:line45();");
  assert.deepEqual(result.details.files[0].changes[0].coordinates, [{ start: 25, end: 42 }]);
  assert.deepEqual(await seen(path), Array.from({ length: 63 }, (_, i) => i + 1), "full #NEW_HASH authority across all 63 landed rows");
  assert.doesNotMatch(result.text, /no advisory returned|Retry: no retained changes|Post-edit coordinates|Next edit|physical=/);
  const follow = await applyPatch({ cwd, patch: `${header(result.text)}\nREPLACE 43:\n+function invalidate(cacheKey) {` });
  assert.match(follow, /REPLACE 43 → 43\n/);
});

test("edit result B: each region carries the cumulative shift for the old rows below it", async () => {
  const code = Array.from({ length: 90 }, (_, i) => `line${i + 1}();`).join("\n") + "\n";
  const first = Array.from({ length: 14 }, (_, i) => `+a${i}();`).join("\n");
  const second = Array.from({ length: 10 }, (_, i) => `+b${i}();`).join("\n");
  const { ledger, preview } = await landedEdit("two.ts", code, "1-90", `REPLACE 25..30:\n${first}\nREPLACE 80..83:\n${second}`);
  assert.equal(ledger, "  REPLACE 25..30 → 25..38; old 31+ shifted +8\n  REPLACE 80..83 → 88..97; old 84+ shifted +14");
  assert.match(preview, /\n39:line31\(\);\n40:line32\(\);\n41:line33\(\);\n42:line34\(\);\n43:line35\(\);\n44:line36\(\);\n… lines 45\.\.81 omitted …\n82:line74\(\);\n83:line75\(\);\n84:line76\(\);\n85:line77\(\);\n86:line78\(\);\n87:line79\(\);\n88:b0\(\);\n/);
});

test("edit result C and D: deletions name their gap, EOF, and an emptied file", async () => {
  const middle = await landedEdit("list.txt", sixRows, "1-6", "DELETE 2..3");
  assert.equal(middle.ledger, "  DELETE 2..3 → removed at 2; old 4+ shifted -2");
  assert.equal(middle.preview, "1:alpha\n2:delta\n3:echo\n4:foxtrot\nEOF after 4");
  assert.deepEqual(middle.result.details.files[0].changes[0].coordinates, []);

  const filled = await landedEdit("filled.txt", sixRows, "1-6", "DELETE 2..3\nINSERT AFTER 3:\n+mid");
  assert.equal(filled.ledger, "  DELETE 2..3 → removed at 2\n  INSERT AFTER 3 → 2; old 4+ shifted -1", "an insert at the deleted range's far edge occupies the gap");

  const end = await landedEdit("eof.txt", sixRows, "1-6", "DELETE 5..6");
  assert.equal(end.ledger, "  DELETE 5..6 → removed at end");
  assert.equal(end.preview, "1:alpha\n2:bravo\n3:charlie\n4:delta\nEOF after 4");

  const all = await landedEdit("all.txt", sixRows, "1-6", "DELETE 1..6");
  assert.equal(await readFile(all.path, "utf8"), "", "deleting every row leaves an empty file, not a newline");
  assert.equal(all.ledger, "  DELETE 1..6 → removed at end");
  assert.equal(all.preview, "EOF after 0");
  const append = await applyPatch({ cwd: all.cwd, patch: `${header(all.text)}\nINSERT AT END:\n+again` });
  assert.match(append, /INSERT AT END → 1\n/);
  assert.match(await readFile(all.path, "utf8"), /^again\n?$/);
});

test("edit result: inserts, adjacent islands, and a return to zero print only changed shifts", async () => {
  const start = await landedEdit("start.txt", sixRows, "1-6", "INSERT BEFORE 1:\n+zero");
  assert.equal(start.ledger, "  INSERT BEFORE 1 → 1; old 1+ shifted +1");
  assert.equal(start.preview, "1:zero\n2:alpha\n3:bravo\n4:charlie\n5:delta\n6:echo\n7:foxtrot\nEOF after 7");

  const adjacent = await landedEdit("adj.txt", sixRows, "1-6", "REPLACE 2:\n+B1\n+B2\nDELETE 3");
  assert.equal(adjacent.ledger, "  REPLACE 2 → 2..3\n  DELETE 3 → removed at 4", "the net shift returns to zero, so no rule prints");
  assert.equal(adjacent.preview, "1:alpha\n2:B1\n3:B2\n4:delta\n5:echo\n6:foxtrot\nEOF after 6");

  const zero = await landedEdit("zero.txt", sixRows, "1-6", "INSERT AFTER 1:\n+x\nDELETE 4");
  assert.equal(zero.ledger, "  INSERT AFTER 1 → 2; old 2+ shifted +1\n  DELETE 4 → removed at 5; old 5+ shifted +0");
  const follow = await applyPatch({ cwd: zero.cwd, patch: `${header(zero.text)}\nREPLACE 5:\n+ECHO` });
  assert.match(follow, /REPLACE 5 → 5\n/);
  assert.equal(await readFile(zero.path, "utf8"), "alpha\nx\nbravo\ncharlie\nECHO\nfoxtrot\n");
});

test("edit result: printed rules, final ranges and gaps locate every row of seeded multi-region edits", async () => {
  let seed = 20261102;
  const random = limit => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % limit;
  for (let run = 0; run < 80; run++) {
    const old = Array.from({ length: 3 + random(20) }, (_, index) => `r${index + 1}`);
    // A consumer covers old rows start+1..end; an insert sits after row start (start === end).
    const ops = [];
    for (let index = 0, total = 1 + random(4); index < total; index++) {
      const body = Array.from({ length: random(4) }, (_, row) => `w${index}.${row}`);
      const start = random(old.length + 1);
      const op = random(3) && start < old.length ? { start, end: Math.min(old.length, start + 1 + random(3)), body } : { start, end: start, body: body.length ? body : [`w${index}`] };
      const inside = (point, range) => range.start < point && point < range.end;
      const clash = ops.some(other => op.start < op.end && other.start < other.end ? op.start < other.end && other.start < op.end : inside(op.start, other) || inside(other.start, op));
      if (!clash) ops.push(op);
    }
    let line = 1;
    const patch = ops.map(op => {
      op.input = ++line;
      line += op.body.length;
      const directive = op.start === op.end ? (op.start ? `INSERT AFTER ${op.start}:` : "INSERT AT START:") : op.body.length ? `REPLACE ${op.start + 1}..${op.end}:` : `DELETE ${op.start + 1}..${op.end}`;
      op.command = directive.replace(/:$/, "").replace(/(\d+)\.\.\1$/, "$1"); return [directive, ...op.body.map(row => `+${row}`)].join("\n");
    }).join("\n");
    const { result, ledger, path } = await landedEdit(`seed${run}.txt`, `${old.join("\n")}\n`, `1-${old.length}`, patch);
    const final = (await readFile(path, "utf8")).split("\n").slice(0, -1);
    const label = `${patch}\n${ledger}`;
    assert.equal(result.details.status, "success", label);
    const rules = [];
    const remaining = ledger.split("\n");
    for (const op of ops) {
      const index = remaining.findIndex(row => row.startsWith(`  ${op.command} → `));
      const entry = /^  .*? → (.*?)(?:; old (\d+)\+ shifted ([+-]\d+))?$/.exec(remaining.splice(index, 1)[0] ?? "");
      assert.ok(entry, label);
      if (entry[2]) rules.push([Number(entry[2]), Number(entry[3])]);
      // A deletion's gap is the first final row not derived from something
      // before it; an insert at its near edge precedes it, at its far edge follows.
      const before = old.slice(0, op.start).filter((_, row) => !ops.some(other => other.start < row + 1 && row + 1 <= other.end)).length
        + ops.filter(other => other !== op && (other.start === other.end ? other.start <= op.start : other.end <= op.start)).reduce((rows, other) => rows + other.body.length, 0);
      const rows = op.body.length ? entry[1].split(", ").flatMap(range => { const [a, b = a] = range.split("..").map(Number); return Array.from({ length: b - a + 1 }, (_, offset) => a + offset); }) : [];
      if (op.body.length) assert.deepEqual(rows.map(row => final[row - 1]), op.body, label);
      else assert.equal(entry[1], before + 1 > final.length ? "removed at end" : `removed at ${before + 1}`, label);
    }
    rules.sort((a, b) => a[0] - b[0]);
    old.forEach((text, index) => {
      if (ops.some(op => op.start < index + 1 && index + 1 <= op.end)) return;
      const shift = rules.filter(([from]) => from <= index + 1).at(-1)?.[1] ?? 0;
      assert.equal(final[index + shift], text, `old row ${index + 1}\n${label}`);
    });
  }
});

test("edit result E: a Markdown edit lands only authored rows; the ledger and preview stay on the authored island", async () => {
  const { cwd, path, ledger, preview, text } = await landedEdit("guide.md", "# Guide\nIntro\n\n## Rule\nUse A.\nTail\n", "1-6", "REPLACE 5:\n+Use B.");
  assert.equal(ledger, "  REPLACE 5 → 5");
  assert.equal(preview, "1:# Guide\n2:Intro\n3:\n4:## Rule\n5:Use B.\n6:Tail\nEOF after 6");
  assert.equal(await readFile(path, "utf8"), "# Guide\nIntro\n\n## Rule\nUse B.\nTail\n");
  const follow = await applyPatch({ cwd, patch: `${header(text)}\nREPLACE 6:\n+Tail revised.` });
  assert.match(follow, /REPLACE 6 → 6\n/);
});

test("edit result F: a repaired insert names where it landed and all valid operations under matching hash land", async () => {
  const repaired = await landedEdit("repair.ts", "function x() {\n  if (ready) {\n    run();\n  }\n}\nafter();\n", "1-6", "INSERT AFTER 3:\n+next();");
  assert.match(repaired.ledger, /^  INSERT AFTER 3 → 6 \(repaired: moved after 5, past 2 closing lines\); old 6\+ shifted \+1$/);
  assert.equal(repaired.preview.replace(/\n\[Symbols:[^\n]*\]$/, ""), "1:function x() {\n2:  if (ready) {\n3:    run();\n4:  }\n5:}\n6:next();\n7:after();\nEOF after 7");

  const rows = Array.from({ length: 20 }, (_, i) => `r${i + 1}`).join("\n") + "\n";
  const landed = await landedEdit("held.txt", rows, "1-20", "REPLACE 2:\n+R2\nREPLACE 15:\n+R15");
  assert.ok(landed.text.includes("\n  REPLACE 2 → 2\n  REPLACE 15 → 15\n"), landed.text);
  assert.doesNotMatch(landed.text, /HELD:|RETRY/);
  assert.match(landed.text, /\n1:r1\n2:R2\n3:r3\n4:r4\n/);
  const granted = await seen(landed.path);
  assert.equal(granted.length, 20, "full #NEW_HASH authority recorded for all 20 rows");
});

test("edit result G and heavy diagnostics: deduplicated diagnostics pack ahead of previews and collapse repeats", async () => {
  const big = Array.from({ length: 600 }, (_, i) => `const value${i + 1} = compute(${i + 1}); // padding padding padding`).join("\n") + "\n";
  const lspValidator = async input => ({ root: input.root, files: input.paths.map(file => ({ path: file, status: "diagnostics", diagnostics: [{ message: "error: something is wrong here\n".repeat(600) }] })), text: `LSP diagnostics:\n${"error: something is wrong here\n".repeat(600)}` });
  const { ledger, text } = await landedEdit("big.ts", big, "115-125", "REPLACE 121:\n+const value121 = fixed(121);\nCHECK LSP", { lspValidator });
  assert.equal(ledger.split("\n")[0], "  REPLACE 121 → 121");
  assert.match(text, /599× error: something is wrong here/, "repeated diagnostics must be collapsed and delivered rather than withheld");
  assert.match(text, /121:const value121 = fixed\(121\);/, "preview also fits cleanly under raised mutation budget");
  assert.ok(text.indexOf("599× error: something is wrong here") < text.indexOf("121:const value121 = fixed(121);"), "diagnostics must pack ahead of self-echo previews");
});

test("edit result H: a long changed row is a length marker that grants nothing", async () => {
  const long = `${"x".repeat(300)} mode: MODE_SAFE ${"y".repeat(300)}`;
  const { preview } = await landedEdit("settings.txt", `a\n${"x".repeat(300)} mode: MODE_FAST ${"y".repeat(300)}\nb\n`, "1-3", `REPLACE 2:\n+${long}`);
  assert.equal(preview, `1:a\n2| (${long.length} chars not shown)\n3:b\nEOF after 3`);
});

test("edit result: a rejected same-path section rolls back atomically by default and keeps its own row with ALLOW PARTIAL", async () => {
  const atomic = await landedEdit("same-atomic.txt", "one\ntwo\nthree\n", "1-1,3-3", h => `${h}\nREPLACE 1:\n+ONE\n${h}\nREPLACE nope:\n+TWO\n${h}\nREPLACE 3:\n+THREE`);
  assert.equal(atomic.result.details.status, "error");
  assert.equal(await readFile(atomic.path, "utf8"), "one\ntwo\nthree\n");
  const { ledger, text } = await landedEdit("same.txt", "one\ntwo\nthree\n", "1-1,3-3", h => `ALLOW PARTIAL\n${h}\nREPLACE 1:\n+ONE\n${h}\nREPLACE nope:\n+TWO\n${h}\nREPLACE 3:\n+THREE`);
  const rows = text.split("\n");
  assert.ok(rows.some(row => row.startsWith("failed same.txt: section; ") && row.includes("expected REPLACE")), text);
  assert.ok(rows.some(row => /^\[same\.txt#[0-9A-F]{8}\] → \[same\.txt#[0-9A-F]{8}\]$/.test(row)), text);
  assert.match(ledger, /  REPLACE 1 → 1\n  REPLACE 3 → 3\n/);
});

test("edit result: *** Abort anywhere rejects the whole input and writes nothing", async () => {
  const cwd = await fixture();
  const path = join(cwd, "abort.txt");
  await writeFile(path, "one\ntwo\n");
  const read = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  await assert.rejects(applyPatchResult({ cwd, patch: `${header(read)}\nREPLACE 1:\n+ONE\n*** Abort\n${header(read)}\nREPLACE 2:\n+TWO` }), /Line 4: \*\*\* Abort/);
  assert.equal(await readFile(path, "utf8"), "one\ntwo\n");
});

test("edit result: *** End Patch terminates the input and content after it is refused", async () => {
  const cwd = await fixture();
  const path = join(cwd, "end.txt");
  await writeFile(path, "one\ntwo\n");
  const first = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const landed = await applyPatch({ cwd, patch: `${header(first)}\nREPLACE 1:\n+ONE\n*** End Patch\n\n` });
  assert.match(landed, /\[.*end\.txt#[0-9A-F]{8}\] → \[.*end\.txt#[0-9A-F]{8}\]/);
  assert.equal(await readFile(path, "utf8"), "ONE\ntwo\n");
  const second = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  await assert.rejects(applyPatchResult({ cwd, patch: `${header(second)}\nREPLACE 2:\n+TWO\n*** End Patch\n${header(second)}\nREPLACE 2:\n+DROPPED` }), /Line 5: \*\*\* End Patch at line 4/);
  assert.equal(await readFile(path, "utf8"), "ONE\ntwo\n");
  // The + prefix writes the terminator as a literal row.
  await applyPatch({ cwd, patch: `${header(second)}\nREPLACE 2:\n+*** End Patch` });
  assert.equal(await readFile(path, "utf8"), "ONE\n*** End Patch\n");
});

test("edit result: a whitespace-only rewrite lands while an identical one is still no_change", async () => {
  const cwd = await fixture();
  const control = join(cwd, "control.txt");
  const target = join(cwd, "target.txt");
  await writeFile(control, "alpha\nfoo   \nomega\n");
  await writeFile(target, "alpha\nfoo   \nomega\n");
  const controlRead = (await renderRead({ cwd, path: `${control}:1-3` })).text;
  const unchanged = await applyPatchResult({ cwd, patch: `${header(controlRead)}\nREPLACE 2:\n+foo${" ".repeat(3)}` });
  assert.equal(unchanged.details.files[0].changes[0].reason, "no_change");
  assert.equal(await readFile(control, "utf8"), "alpha\nfoo   \nomega\n");
  const targetRead = (await renderRead({ cwd, path: `${target}:1-3` })).text;
  const landed = await applyPatchResult({ cwd, patch: `${header(targetRead)}\nREPLACE 2:\n+foo` });
  assert.equal(landed.details.files[0].status, "landed");
  assert.equal(await readFile(target, "utf8"), "alpha\nfoo\nomega\n");
});

test("edit result: bracketed body rows are file data, not section headers", async () => {
  const cwd = await fixture();
  const path = join(cwd, "Cargo.toml");
  await writeFile(path, "[package]\nname = \"x\"\n");
  const first = (await renderRead({ cwd, path: `${path}:1-2` })).text;
  const prefixed = await applyPatch({ cwd, patch: `${header(first)}\nINSERT AFTER 2:\n+[workspace]` });
  assert.doesNotMatch(prefixed, /section_failure/);
  assert.equal(await readFile(path, "utf8"), "[package]\nname = \"x\"\n[workspace]\n");
  const second = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const bare = await applyPatch({ cwd, patch: `${header(second)}\nINSERT AFTER 3:\n[dev-dependencies]\nmembers = []` });
  assert.doesNotMatch(bare, /section_failure/);
  assert.equal(await readFile(path, "utf8"), "[package]\nname = \"x\"\n[workspace]\n[dev-dependencies]\nmembers = []\n");
  const third = (await renderRead({ cwd, path: `${path}:1-3` })).text;
  const stray = await applyPatch({ cwd, patch: `${header(third)}\n[workspace]\nREPLACE 1:\n+[package]` });
  assert.match(stray, /failed .*Cargo\.toml: section; [^\n]*expected \[PATH#HASH\]/);
  assert.match(stray, /expected \[PATH#HASH\]/);
  assert.equal(await readFile(path, "utf8"), "[package]\nname = \"x\"\n[workspace]\n[dev-dependencies]\nmembers = []\n");
  // A mistyped header (trailing text or no `]`) must never become a row of the
  // previous file and carry the next operations into it.
  const fourth = (await renderRead({ cwd, path: `${path}:1-5` })).text;
  for (const typo of ["[other.txt#DEADBEEF] second file", "[other.txt#DEADBEEF"]) {
    await assert.rejects(applyPatchResult({ cwd, patch: `${header(fourth)}\nREPLACE 1:\n+[pkg]\n${typo}\nREPLACE 2:\n+name = "y"` }), /expected \[PATH#HASH\]/);
  }
  assert.equal(await readFile(path, "utf8"), "[package]\nname = \"x\"\n[workspace]\n[dev-dependencies]\nmembers = []\n");
  const linked = await applyPatch({ cwd, patch: `${header(fourth)}\nINSERT AFTER 5:\n[guide](#install)` });
  assert.doesNotMatch(linked, /section_failure/);
  assert.match(await readFile(path, "utf8"), /\n\[guide\]\(#install\)\n$/);
});
