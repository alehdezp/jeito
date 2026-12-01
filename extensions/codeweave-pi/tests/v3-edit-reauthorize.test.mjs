import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyPatch } from "../src/core/patch-apply.ts";
import { computeDigest, computeTag, snapshots, SnapshotStore } from "../src/core/snapshot-store.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { compactAuthorityRecord, registerEditTool } from "../src/tools/edit.ts";
import { registerWriteTool } from "../src/tools/write.ts";

async function fixture(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-reauth-")));
  t.after(async () => { snapshots.clear(); await rm(cwd, { recursive: true, force: true }); });
  return cwd;
}

function pressure(cwd) {
  for (let i = 0; i < 205; i++) snapshots.record(join(cwd, `cache-${i}`), "other\n", [1]);
}

function branchTools(cwd) {
  const tools = new Map();
  const pi = { registerTool(tool) { tools.set(tool.name, tool); } };
  registerReadTool(pi);
  registerEditTool(pi);
  registerWriteTool(pi);
  const entries = [];
  const ctx = { cwd, sessionManager: { getSessionId: () => cwd, getCwd: () => cwd, getBranch: () => entries, buildContextEntries: () => [] } };
  const remember = (toolName, result) => entries.push({ type: "message", message: { role: "toolResult", toolName, ...result } });
  return { tools, entries, ctx, remember };
}

test("cache eviction still authorizes matching current [path#HASH] edits atomically without HELD: unseen", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const read = await renderRead({ cwd, path: `${path}:1-1` });
  assert.deepEqual([...snapshots.byTag(path, read.tag).seenLines], [1]);
  pressure(cwd);
  assert.equal(snapshots.byTag(path, read.tag), undefined, "full text really was evicted");
  const applied = await applyPatch({ cwd, patch: `[${path}#${read.tag}]\nREPLACE 2:\n+TWO` });
  assert.equal(applied.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "one\nTWO\nthree\n");
});

test("compact authority survives text-byte eviction, respects full digest, and invalidates with its owner", () => {
  const store = new SnapshotStore({ maxPaths: 1, maxBytes: 4096 });
  const content = `first\n${"x".repeat(5000)}\nlast\n`;
  const blocks = [{ start: 1, end: 3, kind: "function", label: "fixture" }];
  const before = store.record("/fixture/a", content, [1, 3], blocks);
  store.record("/fixture/b", "second\n", [1]);
  assert.equal(store.byTag("/fixture/a", before.tag), undefined);
  assert.equal(store.restore("/fixture/a", "changed\n"), undefined);
  const restored = store.restore("/fixture/a", content);
  assert.deepEqual([...restored.seenLines], [1, 3]);
  assert.deepEqual(restored.blocks, blocks);
  store.record("/fixture/b", "second\n", [1]);
  const reread = store.record("/fixture/a", content, [2]);
  assert.deepEqual([...reread.seenLines].sort(), [1, 2, 3], "a partial reread must union, not erase, retained authority");
  assert.deepEqual(reread.blocks, blocks);
  store.invalidate("/fixture/a");
  assert.equal(store.restore("/fixture/a", content), undefined);
  store.clear();
  assert.equal(store.restore("/fixture/b", "second\n"), undefined);
});

test("existing active-branch read receipts recover authority without another read after memory loss", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const { tools, ctx, remember } = branchTools(cwd);
  const read = await tools.get("read").execute("read-1", { path: "doc.txt:2-2" }, undefined, undefined, ctx);
  remember("read", { ...read, isError: false });
  snapshots.clear();
  const result = await tools.get("edit").execute("edit-1", { input: `[doc.txt#${read.details.tag}]\nREPLACE 2:\n+TWO` }, undefined, undefined, ctx);
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "one\nTWO\nthree\n");
});

test("session switch retains cached text for shifted remaps while stale hashes reject cleanly", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const { tools, entries: branchA } = branchTools(cwd);
  const session = entries => ({ cwd, sessionManager: { getSessionId: () => "s", getCwd: () => cwd, getBranch: () => entries, buildContextEntries: () => [] } });
  const read = await tools.get("read").execute("read-1", { path: "doc.txt:2-2" }, undefined, undefined, session(branchA));
  branchA.push({ type: "message", id: "r1", message: { role: "toolResult", toolName: "read", content: read.content, details: read.details, isError: false } });
  snapshots.forgetAuthority();
  assert.ok(snapshots.byTag(path, read.details.tag), "cached text survives for old-hash remaps");
  const wrongHash = await tools.get("edit").execute("edit-bad", { input: `[doc.txt#DEADBEEF]\nREPLACE 2:\n+NO` }, undefined, undefined, session([]));
  assert.equal(wrongHash.details.status, "error");
  assert.equal(await readFile(path, "utf8"), "one\ntwo\nthree\n");
  const back = await tools.get("edit").execute("edit-2", { input: `[doc.txt#${read.details.tag}]\nREPLACE 2:\n+TWO` }, undefined, undefined, session(branchA));
  assert.equal(back.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "one\nTWO\nthree\n");
});

test("matching current [path#HASH] authorizes edits directly while mismatched hashes reject without mutating disk", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "doc.txt");
  const text = "one\ntwo\n";
  await writeFile(path, text);
  const bad = await applyPatch({ cwd, patch: `[${path}#DEADBEEF]\nREPLACE 2:\n+NOPE` });
  assert.equal(bad.details.status, "error");
  assert.match(bad.text, /unknown_hash/);
  assert.equal(await readFile(path, "utf8"), text);

  const ok = await applyPatch({ cwd, patch: `[${path}#${computeTag(text)}]\nREPLACE 2:\n+TWO` });
  assert.equal(ok.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "one\nTWO\n");
});

test("raw extraction never mints an edit hash, snapshot, or cold authority record", async t => {
  const cwd = await fixture(t);
  const { tools, ctx } = branchTools(cwd);
  const source = "2:two\ntwo\n[fake.txt#ABCDEF12]\nlast\n";
  await writeFile(join(cwd, "raw.log"), source);
  const read = await tools.get("read").execute("raw", { path: "raw.log::raw" }, undefined, undefined, ctx);
  assert.equal(read.content[0].text, source);
  assert.equal(read.details.tag, undefined);
  assert.equal(snapshots.byTag(join(cwd, "raw.log"), computeTag(source)), undefined);
  assert.equal(compactAuthorityRecord("read", false, read.details), undefined);
});

test("mixed numbered/raw batch preserves numbered tag/textSpan and omits raw from cold authority", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  const source = "one\nRaw full file lines 1-3; full-file edit authority. data\nthree\n";
  await writeFile(join(cwd, "trap.log"), source);
  const read = await tools.get("read").execute("mixed", { paths: ["trap.log:1-1", "trap.log:raw"] }, undefined, undefined, ctx);
  assert.ok(read.details.files[0].textSpan);
  assert.equal(read.details.files[1].textSpan, undefined);
  assert.equal(read.details.files[1].tag, undefined);
  const compact = compactAuthorityRecord("read", false, read.details);
  assert.equal(compact.details.files.length, 1, "raw sibling omitted from compact authority record");
  remember("read", read);
  snapshots.clear();
  const result = await tools.get("edit").execute("known", { input: `[trap.log#${read.details.files[0].tag}]\nREPLACE 1:\n+ONE` }, undefined, undefined, ctx);
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(join(cwd, "trap.log"), "utf8"), source.replace("one\n", "ONE\n"));
});

test("raw extraction preserves earlier numbered authority (warm and cold)", async t => {
  for (const cold of [false, true]) await t.test(cold ? "cold" : "warm", async t => {
    const cwd = await fixture(t);
    const { tools, ctx, remember } = branchTools(cwd);
    const source = "one\ntwo\nthree\n";
    await writeFile(join(cwd, "known.log"), source);
    const numbered = await tools.get("read").execute("numbered", { path: "known.log:1-1" }, undefined, undefined, ctx);
    remember("read", numbered);
    const raw = await tools.get("read").execute("raw", { path: "known.log:raw" }, undefined, undefined, ctx);
    assert.equal(raw.details.tag, undefined);
    remember("read", raw);
    if (cold) snapshots.clear();
    const result = await tools.get("edit").execute("known-edit", { input: `[known.log#${numbered.details.tag}]\nREPLACE 1:\n+ONE\nREPLACE 3:\n+THREE` }, undefined, undefined, ctx);
    assert.equal(result.details.status, "success");
    assert.equal(await readFile(join(cwd, "known.log"), "utf8"), "ONE\ntwo\nTHREE\n");
  });
});

test("post-edit displayed rows recover after memory loss at their final shifted coordinates", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\u2028part\u2029end\nthree\n");
  const { tools, ctx, remember } = branchTools(cwd);
  const read = await tools.get("read").execute("read", { path: "doc.txt:1-3" }, undefined, undefined, ctx);
  remember("read", read);
  const first = await tools.get("edit").execute("first", { input: `[doc.txt#${read.details.tag}]\nINSERT BEFORE 1:\n+header` }, undefined, undefined, ctx);
  assert.equal(first.details.status, "success");
  assert.match(first.content[0].text, /3:two\u2028part\u2029end/);
  remember("edit", first);
  snapshots.clear();
  const next = await tools.get("edit").execute("next", { input: `[doc.txt#${first.details.files[0].hash}]\nREPLACE 3:\n+TWO` }, undefined, undefined, ctx);
  assert.equal(next.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "header\none\nTWO\nthree\n");
});

test("displayed write-create rows recover on the active branch after memory loss", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  const created = await tools.get("write").execute("create", { path: "doc.txt", content: "one\ntwo\nthree\n" }, undefined, undefined, ctx);
  remember("write", created);
  snapshots.clear();
  const result = await tools.get("edit").execute("next", { input: `[doc.txt#${created.details.files[0].hash}]\nREPLACE 2:\n+TWO` }, undefined, undefined, ctx);
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(join(cwd, "doc.txt"), "utf8"), "one\nTWO\nthree\n");
});

test("old-hash tolerance still rebases an unchanged anchor past earlier line insertions", async t => {
  const cwd = await fixture(t);
  const path = join(cwd, "doc.txt");
  await writeFile(path, "one\ntwo\nthree\n");
  const { tools, ctx } = branchTools(cwd);
  const read = await tools.get("read").execute("read", { path: "doc.txt:1-3" }, undefined, undefined, ctx);
  const first = await tools.get("edit").execute("first", { input: `[doc.txt#${read.details.tag}]\nINSERT BEFORE 1:\n+header` }, undefined, undefined, ctx);
  assert.equal(first.details.status, "success");
  const next = await tools.get("edit").execute("old-anchor", { input: `[doc.txt#${read.details.tag}]\nREPLACE 2:\n+TWO` }, undefined, undefined, ctx);
  assert.equal(next.details.status, "success");
  assert.match(next.content[0].text, /Recovered an older in-session hash/);
  assert.equal(await readFile(path, "utf8"), "header\none\nTWO\nthree\n");
});

test("a partial mutation batch preserves confirmed source for its landed file (ALLOW PARTIAL; atomic by default)", async t => {
  const cwd = await fixture(t);
  await writeFile(join(cwd, "doc.txt"), "one\ntwo\nthree\n");
  const { tools, ctx, remember } = branchTools(cwd);
  const read = await tools.get("read").execute("read", { path: "doc.txt:1-3" }, undefined, undefined, ctx);
  const patch = `[doc.txt#${read.details.tag}]\nREPLACE 2:\n+TWO\n[missing.txt#DEADBEEF]\nREPLACE 1:\n+BAD`;
  const atomic = await tools.get("edit").execute("atomic", { input: patch }, undefined, undefined, ctx);
  assert.equal(atomic.details.status, "error");
  assert.equal(await readFile(join(cwd, "doc.txt"), "utf8"), "one\ntwo\nthree\n");
  const first = await tools.get("edit").execute("partial", { input: `ALLOW PARTIAL\n${patch}` }, undefined, undefined, ctx);
  assert.equal(first.details.status, "partial");
  const landed = first.details.files.find(file => file.path === "doc.txt");
  assert.equal(landed.effect, "landed");
  remember("edit", { ...first, isError: true });
  snapshots.clear();
  const next = await tools.get("edit").execute("next", { input: `[doc.txt#${landed.hash}]\nREPLACE 2:\n+TWICE` }, undefined, undefined, ctx);
  assert.equal(next.details.status, "success");
  assert.equal(await readFile(join(cwd, "doc.txt"), "utf8"), "one\nTWICE\nthree\n");
});

const rows = (count, name = index => `row${index}`) => Array.from({ length: count }, (_, index) => `${name(index + 1)}\n`).join("");
const withoutPreviewRows = result => {
  for (const file of result.details.files) delete file.seen;
  return result;
};

async function coldChain(t, name, source, selector, edits, transform = result => result, warm = false) {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  await writeFile(join(cwd, name), source);
  const read = await tools.get("read").execute("read", { path: `${name}:${selector}` }, undefined, undefined, ctx);
  remember("read", read);
  let hash = read.details.tag;
  for (const [index, body] of edits.entries()) {
    const result = await tools.get("edit").execute(`edit-${index}`, { input: `[${name}#${hash}]\n${body}` }, undefined, undefined, ctx);
    assert.equal(result.details.files[0].effect, "landed");
    assert.equal(result.details.files[0].beforeHash, hash);
    remember("edit", transform(structuredClone(result)));
    hash = result.details.files[0].hash;
  }
  if (!warm) snapshots.clear();
  const path = join(cwd, name);
  return { path, hash, edit: (id, body) => tools.get("edit").execute(id, { input: `[${name}#${hash}]\n${body}` }, undefined, undefined, ctx) };
}

test("cold recovery advances delivered rows through recorded edit coordinates", async t => {
  const markdown = `# Title\n\n${rows(28, index => `p${index + 2}`)}`;
  const code = `function x() {\n  if (ready) {\n    run();\n  }\n}\nafter();\n${rows(20)}`;
  for (const { name, file = "doc.txt", source = rows(30), edits, transform, granted } of [
    { name: "read rows outside the final preview", edits: ["REPLACE 3:\n+THREE"], granted: [[20, "row20"]] },
    { name: "cumulative shifts across two edits", edits: ["INSERT BEFORE 2:\n+a\n+b", "DELETE 6"], granted: [[21, "row20"]] },
    { name: "narrowed Markdown replace advances unchanged rows and grants written ones", file: "doc.md", source: markdown, edits: ["REPLACE 10..15:\n+N1\n+N2\n+p12\n+p13\n+p14\n+p15\n+N7\n+N8"], transform: withoutPreviewRows, granted: [[10, "N1"], [12, "p12"], [27, "p25"]] },
    { name: "repaired island", file: "doc.js", source: code, edits: ["INSERT AFTER 3:\n+next();"], granted: [[27, "row20"]] },
  ]) await t.test(name, async t => {
    const chain = await coldChain(t, file, source, "1-30", edits, transform);
    const before = await readFile(chain.path, "utf8");
    const lines = before.split("\n");
    for (const [line, was] of granted) assert.equal(lines[line - 1], was);
    const result = await chain.edit("granted", granted.map(([line]) => `REPLACE ${line}:\n+COLD`).join("\n"));
    assert.equal(result.details.status, "success");
    for (const [line] of granted) lines[line - 1] = "COLD";
    assert.equal(await readFile(chain.path, "utf8"), lines.join("\n"));
  });
});

test("cold recovery after external change accepts fresh post-edit #NEW_HASH and rejects old pre-change hash", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  const path = join(cwd, "doc.txt");
  await writeFile(path, rows(30));
  const read = await tools.get("read").execute("read", { path: "doc.txt:1-30" }, undefined, undefined, ctx);
  remember("read", read);
  await writeFile(path, rows(30).replace("row1\n", "ROW1\n"));
  const edited = await tools.get("edit").execute("stale", { input: `[doc.txt#${read.details.tag}]\nREPLACE 3:\n+THREE` }, undefined, undefined, ctx);
  assert.equal(edited.details.files[0].effect, "landed");
  assert.notEqual(edited.details.files[0].beforeHash, read.details.tag);
  remember("edit", edited);
  snapshots.clear();
  // Old hash is now unknown after memory loss and external drift -> rejects cleanly
  const stale = await tools.get("edit").execute("old", { input: `[doc.txt#${read.details.tag}]\nREPLACE 20:\n+NO` }, undefined, undefined, ctx);
  assert.equal(stale.details.status, "error");
  assert.equal(stale.isError, true);
  // Fresh #NEW_HASH from the landed edit succeeds cleanly
  const fresh = await tools.get("edit").execute("fresh", { input: `[doc.txt#${edited.details.files[0].hash}]\nREPLACE 20:\n+COLD` }, undefined, undefined, ctx);
  assert.equal(fresh.details.status, "success");
  assert.equal((await readFile(path, "utf8")).split("\n")[19], "COLD");
});

test("cold recovery after full file read edits sampled rows cleanly without receipt overflow", async t => {
  for (const source of ["src/core/mutation-result.ts", "docs/setup.md"]) await t.test(source, async t => {
    const cwd = await fixture(t);
    const { tools, ctx, remember } = branchTools(cwd);
    const name = source.split("/").at(-1);
    const content = await readFile(source, "utf8");
    await writeFile(join(cwd, name), content);
    const read = await tools.get("read").execute("read", { path: name }, undefined, undefined, ctx);
    remember("read", read);
    const warm = [...snapshots.head(join(cwd, name)).seenLines].sort((a, b) => a - b);
    assert.ok(warm.length > 0);
    // Sample rows across start, middle, and end so the edit stays well within the 4000-token receipt cap.
    const sample = [...new Set([warm[0], warm[Math.floor(warm.length / 2)], warm.at(-1)])];
    snapshots.clear();
    const result = await tools.get("edit").execute("cold", { input: `[${name}#${read.details.tag}]\n${sample.map(line => `REPLACE ${line}:\n+// COLD ${line}`).join("\n")}` }, undefined, undefined, ctx);
    assert.equal(result.details.status, "success");
    assert.equal(result.details.files[0].effect, "landed");
  });
});

test("cold recovery carries read blocks and live outline resolution through a confirmed edit", async t => {
  const source = "function one() {\n  return 1;\n}\n\nfunction two() {\n  return 2;\n}\n";
  const chain = await coldChain(t, "block.ts", source, "1-7", ["INSERT AT START:\n+// banner"]);
  const result = await chain.edit("block", "DELETE BLOCK AT 6");
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(chain.path, "utf8"), "// banner\nfunction one() {\n  return 1;\n}\n\n");
});

test("cold recovery follows a confirmed move to its destination and invalidates source", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  await writeFile(join(cwd, "from.txt"), "one\ntwo\nthree\n");
  const read = await tools.get("read").execute("read", { path: "from.txt:1-3" }, undefined, undefined, ctx);
  remember("read", read);
  const moved = await tools.get("edit").execute("move", { input: `[from.txt#${read.details.tag}]\nMOVE FILE TO to.txt` }, undefined, undefined, ctx);
  assert.equal(moved.details.files[0].effect, "landed");
  remember("edit", moved);
  snapshots.clear();
  const oldSrc = await tools.get("edit").execute("old-src", { input: `[from.txt#${read.details.tag}]\nREPLACE 2:\n+NO` }, undefined, undefined, ctx);
  assert.equal(oldSrc.details.status, "error");
  const result = await tools.get("edit").execute("after-move", { input: `[to.txt#${moved.details.files[0].hash}]\nREPLACE 2:\n+TWO` }, undefined, undefined, ctx);
  assert.equal(result.details.status, "success");
  assert.equal(await readFile(join(cwd, "to.txt"), "utf8"), "one\nTWO\nthree\n");
});

test("DELETE FILE invalidates snapshot and subsequent edits fail cleanly with file_not_found", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  await writeFile(join(cwd, "bye.txt"), "one\ntwo\n");
  const read = await tools.get("read").execute("read", { path: "bye.txt:1-2" }, undefined, undefined, ctx);
  remember("read", read);
  const del = await tools.get("edit").execute("del", { input: `[bye.txt#${read.details.tag}]\nDELETE FILE` }, undefined, undefined, ctx);
  assert.equal(del.details.status, "success");
  assert.equal(snapshots.byTag(join(cwd, "bye.txt"), read.details.tag), undefined);
  const after = await tools.get("edit").execute("after-del", { input: `[bye.txt#${read.details.tag}]\nREPLACE 1:\n+NO` }, undefined, undefined, ctx);
  assert.equal(after.details.status, "error");
  assert.match(after.content[0].text, /file_not_found/);
});

test("cold equals warm for move destinations, separate block reads and malformed records", async t => {
  const textRows = Array.from({ length: 30 }, (_, i) => `row${i + 1}`).join("\n") + "\n";
  const blocks = "function one() {\n  return 1;\n}\n\nfunction two() {\n  return 2;\n}\n";
  const cases = [
    { name: "move", status: "success", run: async ({ cwd, read, edit }) => {
      for (const name of ["src.txt", "dst.txt"]) await writeFile(join(cwd, name), textRows);
      await read("dst.txt:20-20");
      await rm(join(cwd, "dst.txt"));
      await read("src.txt:1-1");
      assert.equal((await edit(`[src.txt#${computeTag(textRows)}]\nMOVE FILE TO dst.txt`)).details.files[0].effect, "landed");
      return `[dst.txt#${computeTag(textRows)}]\nREPLACE 20:\n+CHANGED`;
    } },
    { name: "blocks", status: "success", run: async ({ cwd, read }) => {
      await writeFile(join(cwd, "blocks.ts"), blocks);
      await read("blocks.ts:1-3");
      await read("blocks.ts:5-7");
      return `[blocks.ts#${computeTag(blocks)}]\nDELETE BLOCK AT 1`;
    } },
    { name: "malformed", status: "success", run: async ({ cwd, read, remember }) => {
      await writeFile(join(cwd, "doc.txt"), textRows);
      remember("read", { details: { files: [null] } });
      remember("read", { details: { path: "doc.txt", digest: computeDigest(textRows), intervals: [null] } });
      await read("doc.txt:1-1");
      return `[doc.txt#${computeTag(textRows)}]\nREPLACE 1:\n+CHANGED`;
    } },
  ];
  for (const { name, status, run } of cases) {
    for (const cold of [false, true]) {
      snapshots.clear();
      const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-edit-parity-")));
      t.after(() => rm(cwd, { recursive: true, force: true }));
      const { tools, ctx, remember } = branchTools(cwd);
      const call = (tool, params) => tools.get(tool).execute(name, params, undefined, undefined, ctx);
      const read = async path => remember("read", await call("read", { path }));
      const edit = async input => { const result = await call("edit", { input }); remember("edit", result); return result; };
      const input = await run({ cwd, read, edit, remember });
      if (cold) snapshots.clear();
      assert.equal((await call("edit", { input })).details.status, status, `${name} ${cold ? "cold" : "warm"}`);
    }
  }
  snapshots.clear();
});

// Random multi-file read/edit chains verifying V3 atomic [path#HASH] authority,
// full #NEW_HASH post-edit recording, cold survival, and stale-hash rejection across 40 seeds.
test("V3 [path#HASH] authority and cold survival hold across 40 random multi-file edit chains", async t => {
  const seeds = 40;
  for (let seed = 1; seed <= seeds; seed++) await t.test(`seed ${seed}`, async t => {
    let state = seed * 2654435761 >>> 0;
    const random = limit => { state = (state * 1664525 + 1013904223) >>> 0; return state % limit; };
    let fresh = 0;
    const unique = () => `s${seed}u${++fresh}`;
    const cwd = await fixture(t);
    const { tools, ctx, remember } = branchTools(cwd);
    const names = ["a.txt", "b.txt"];
    for (const name of names) await writeFile(join(cwd, name), Array.from({ length: 12 }, unique).join("\n") + "\n");
    for (const name of names) {
      const start = 1 + random(12), end = Math.min(12, start + random(6));
      const read = await tools.get("read").execute("read", { path: `${name}:${start}-${end}` }, undefined, undefined, ctx);
      remember("read", read);
    }
    for (let step = 0; step < 6; step++) {
      const sections = [];
      for (const name of names) {
        if (random(3) === 0) continue;
        const text = await readFile(join(cwd, name), "utf8");
        const count = text.split("\n").length - 1;
        const used = new Set(), operations = [];
        for (let index = 1 + random(3); index > 0; index--) {
          const line = 1 + random(count + 1);
          if (used.has(line)) continue;
          used.add(line);
          const kind = random(6);
          const body = unique();
          operations.push(line > count ? (kind % 2 ? `INSERT AT END:\n+${body}` : `INSERT AT START:\n+${body}`)
            : kind === 0 ? `DELETE ${line}` : kind === 1 ? `INSERT BEFORE ${line}:\n+${body}` : `REPLACE ${line}:\n+${body}`);
        }
        sections.push(`[${name}#${computeTag(text)}]\n${operations.join("\n")}`);
      }
      if (!sections.length) continue;
      const result = await tools.get("edit").execute(`edit-${step}`, { input: sections.join("\n") }, undefined, undefined, ctx);
      assert.equal(result.details.status, "success");
      assert.deepEqual(result.details.residuals, []);
      remember("edit", result);
    }
    snapshots.clear();
    for (const name of names) {
      const disk = await readFile(join(cwd, name), "utf8");
      const lines = disk.split("\n").slice(0, -1);
      // Stale/wrong hash rejects cleanly after cold clear
      const bad = await tools.get("edit").execute("bad", { input: `[${name}#00000000]\nREPLACE 1:\n+NO` }, undefined, undefined, ctx);
      assert.equal(bad.details.status, "error");
      assert.equal(await readFile(join(cwd, name), "utf8"), disk);
      // Matching current [path#HASH] lands cleanly across every row after cold clear
      const probe = await tools.get("edit").execute("probe", { input: `[${name}#${computeTag(disk)}]\n${lines.map((line, index) => `REPLACE ${index + 1}:\n+${line}!`).join("\n")}` }, undefined, undefined, ctx);
      assert.equal(probe.details.status, "success");
      assert.equal(probe.details.files[0].changes.length, lines.length);
      assert.equal(await readFile(join(cwd, name), "utf8"), lines.map(line => `${line}!`).join("\n") + "\n");
      snapshots.clear();
    }
  });
});

test("grep and docs_search seen rows recover cold for their matching digest and reject wrong hashes", async t => {
  for (const toolName of ["grep", "docs_search"]) await t.test(toolName, async t => {
    const cwd = await fixture(t);
    const { tools, ctx, remember } = branchTools(cwd);
    const path = join(cwd, "doc.txt"), source = "one\ntwo\nthree\n";
    await writeFile(path, source);
    const tag = computeTag(source);
    remember(toolName, { content: [{ type: "text", text: `[doc.txt#${tag}]\n2:two` }], details: { seen: [
      { canonicalPath: await realpath(path), tag, digest: computeDigest(source), intervals: [{ start: 2, end: 2 }] },
      { canonicalPath: await realpath(path), tag: "00000000", digest: "0".repeat(64), intervals: [{ start: 3, end: 3 }] },
    ] } });
    snapshots.clear();
    const wrong = await tools.get("edit").execute("wrong", { input: `[doc.txt#00000000]\nREPLACE 3:\n+NO` }, undefined, undefined, ctx);
    assert.equal(wrong.details.status, "error");
    snapshots.clear();
    const result = await tools.get("edit").execute("seen", { input: `[doc.txt#${tag}]\nREPLACE 2:\n+TWO` }, undefined, undefined, ctx);
    assert.equal(result.details.status, "success");
    assert.equal(await readFile(path, "utf8"), "one\nTWO\nthree\n");
  });
});

test("codemode nested reads and edits compact authority without raw records and recover cleanly cold", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  const path = join(cwd, "nested.txt");
  await writeFile(path, "one\ntwo\nthree\nfour\n");
  const read = await tools.get("read").execute("cm-1/1", { path: "nested.txt:1-2" }, undefined, undefined, ctx);
  const rawRead = await tools.get("read").execute("cm-1/2", { path: "nested.txt:raw" }, undefined, undefined, ctx);
  const edited = await tools.get("edit").execute("cm-1/3", { input: `[nested.txt#${read.details.tag}]\nINSERT BEFORE 1:\n+zero` }, undefined, undefined, ctx);
  assert.equal(edited.details.status, "success");
  const authority = [
    compactAuthorityRecord("read", false, read.details),
    compactAuthorityRecord("read", false, rawRead.details),
    compactAuthorityRecord("edit", false, edited.details),
  ].filter(Boolean);
  assert.equal(authority.length, 2, "raw read must be omitted from cold authority records");
  remember("codemode", { content: [{ type: "text", text: "Script completed" }], details: { codeweaveAuthority: authority }, isError: false });
  snapshots.clear();
  const ok = await tools.get("edit").execute("after-cm-seen", { input: `[nested.txt#${edited.details.files[0].hash}]\nREPLACE 3:\n+TWO\nREPLACE 4:\n+THREE` }, undefined, undefined, ctx);
  assert.equal(ok.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "zero\none\nTWO\nTHREE\nfour\n");
});

test("background codemode job completion recovers nested read authority cold", async t => {
  const cwd = await fixture(t);
  const { tools, ctx, remember } = branchTools(cwd);
  const path = join(cwd, "bg.txt");
  await writeFile(path, "alpha\nbeta\ngamma\n");
  const read = await tools.get("read").execute("cm-bg/1", { path: "bg.txt:2-2" }, undefined, undefined, ctx);
  const record = compactAuthorityRecord("read", false, read.details);
  remember("jobs", { content: [{ type: "text", text: "job-1 [completed]" }], details: { kind: "codemode", status: "completed", codeweaveAuthority: [record] }, isError: false });
  snapshots.clear();
  const ok = await tools.get("edit").execute("after-bg", { input: `[bg.txt#${read.details.tag}]\nREPLACE 2:\n+BETA` }, undefined, undefined, ctx);
  assert.equal(ok.details.status, "success");
  assert.equal(await readFile(path, "utf8"), "alpha\nBETA\ngamma\n");
});
