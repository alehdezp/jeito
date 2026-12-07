import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { resolveFrameRead } from "../src/core/frame-read.ts";
import { canonicalExistingPath } from "../src/core/path-resolve.ts";
import { computeTag, snapshots } from "../src/core/snapshot-store.ts";
import { registerEditTool } from "../src/tools/edit.ts";
import { registerGrepTool } from "../src/tools/grep.ts";
import { registerReadTool } from "../src/tools/read.ts";
import { registerWriteTool } from "../src/tools/write.ts";

function makeTempDir(prefix) {
  return canonicalExistingPath(mkdtempSync(join(tmpdir(), prefix)));
}

function initGitRepo(root) {
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
}

function makeHarness(cwd) {
  const tools = new Map();
  const pi = {
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
  };
  registerGrepTool(pi, { splitRefs: true });
  registerReadTool(pi);
  registerWriteTool(pi);
  registerEditTool(pi);
  const entries = [];
  const ctx = {
    cwd,
    sessionManager: {
      getSessionId: () => `piano-tune-${cwd}`,
      getCwd: () => cwd,
      getBranch: () => entries,
      buildContextEntries: () => [],
    },
  };
  const remember = (toolName, result) => {
    entries.push({
      type: "message",
      id: `m-${entries.length + 1}`,
      message: { role: "toolResult", toolName, content: result.content, details: result.details, isError: Boolean(result.isError) },
    });
  };
  return { tools, entries, ctx, remember };
}

test("1. L3 grep finds literal symbol past the old 10,000 CandidateCap cliff in a 12,000+-file monorepo", async (t) => {
  const root = makeTempDir("piano-nav-12k-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);

  // Create 121 alphabetical directories * 100 files = 12,100 files (>12,200 entries)
  // BEFORE `public/app/` alphabetically (reproducing Grafana's layout).
  for (let d = 0; d < 121; d++) {
    const dir = join(root, `a_${String(d).padStart(3, "0")}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 100; f++) {
      writeFileSync(join(dir, `f_${String(f).padStart(2, "0")}.ts`), `export const n_${d}_${f} = ${d * 100 + f};\n`);
    }
  }
  mkdirSync(join(root, "public", "app", "viz"), { recursive: true });
  writeFileSync(
    join(root, "public", "app", "viz", "VisualizationSelectPaneTab.tsx"),
    [
      "export function VisualizationSelectPaneTab() {",
      '  return <div data-testid="VisualizationSelectPaneTab" />;',
      "}",
      "",
    ].join("\n"),
  );

  const { tools, ctx } = makeHarness(root);
  const res = await tools.get("grep").execute(
    "g-12k",
    { pattern: "VisualizationSelectPaneTab", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const text = res.content[0].text;
  assert.equal(res.structuredContent.ok, true, text);
  assert.equal(res.structuredContent.complete, true, `expected complete scan past 10k entries:\n${text}`);
  assert.equal(res.structuredContent.textFilesComplete, true, text);
  assert.ok(res.structuredContent.totalMatches >= 2, `expected >=2 matches in public/app/viz, got ${res.structuredContent.totalMatches}:\n${text}`);
  assert.match(text, /public\/app\/viz\/VisualizationSelectPaneTab\.tsx/);
  assert.match(text, /\[EXHAUSTIVE\]/);
  assert.doesNotMatch(text, /CandidateCap|Partial coverage/);
});

test("2. L3 grep reports honest exhaustive text coverage with binary .protoset fixtures and keeps [PARTIAL] for oversized text", async (t) => {
  const root = makeTempDir("piano-nav-binary-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);

  mkdirSync(join(root, "core"), { recursive: true });
  mkdirSync(join(root, "testdata"), { recursive: true });
  writeFileSync(
    join(root, "core", "engine.go"),
    [
      "package core",
      "",
      "func RunEngine(id string) error {",
      "\treturn nil",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "core", "runner.go"),
    [
      "package core",
      "",
      "func Execute() error {",
      '\treturn RunEngine("default")',
      "}",
      "",
    ].join("\n"),
  );
  // Real NUL-byte binary protobuf fixtures (not in any image extension allowlist!)
  writeFileSync(join(root, "testdata", "test.protoset"), Buffer.from([0x0a, 0x12, 0x00, 0x52, 0x75, 0x6e, 0x00, 0xff, 0x01]));
  writeFileSync(join(root, "testdata", "extra.pb"), Buffer.from([0x08, 0x96, 0x01, 0x00, 0x00, 0x42]));

  const { tools, ctx } = makeHarness(root);

  // 2a. Positive search over Go repo with binary fixtures
  const hitRes = await tools.get("grep").execute(
    "g-bin-hit",
    { pattern: "RunEngine", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const hitText = hitRes.content[0].text;
  assert.equal(hitRes.structuredContent.complete, true, hitText);
  assert.equal(hitRes.structuredContent.textFilesComplete, true, hitText);
  assert.equal(hitRes.structuredContent.totalMatches, 2, hitText);
  assert.match(hitText, /\[EXHAUSTIVE over text files · 2 binary skipped\]/, hitText);
  assert.doesNotMatch(hitText, /Partial coverage; scoped absence not established/, hitText);
  assert.doesNotMatch(hitText, /^Exceptional:.*test\.protoset/m, hitText);
  assert.doesNotMatch(hitText, /^Target:.*· Partial ·/m, hitText);

  // 2b. Zero-match absence check still proves complete text coverage
  const zeroRes = await tools.get("grep").execute(
    "g-bin-zero",
    { pattern: "DefinitelyAbsentSymbol_9981", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const zeroText = zeroRes.content[0].text;
  assert.equal(zeroRes.structuredContent.complete, true, zeroText);
  assert.equal(zeroRes.structuredContent.textFilesComplete, true, zeroText);
  assert.equal(zeroRes.structuredContent.totalMatches, 0, zeroText);
  assert.match(zeroText, /\[EXHAUSTIVE over text files · 2 binary skipped\]/, zeroText);
  assert.doesNotMatch(zeroText, /Partial coverage; scoped absence not established/, zeroText);

  // 2c. Explicit target on the binary file still reports binary_nul honestly
  const explicitBin = await tools.get("grep").execute(
    "g-bin-explicit",
    { pattern: "Run", paths: ["testdata/test.protoset"], output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  assert.match(explicitBin.content[0].text, /binary_nul/, explicitBin.content[0].text);

  // 2d. Epistemic honesty: adding an oversized (>4 MiB) text file keeps [PARTIAL]!
  writeFileSync(join(root, "core", "huge_generated.go"), `package core\n// ${"a".repeat(4 * 1024 * 1024 + 512)}\n`);
  const partialRes = await tools.get("grep").execute(
    "g-oversized-text",
    { pattern: "RunEngine", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const partialText = partialRes.content[0].text;
  assert.equal(partialRes.structuredContent.complete, false, partialText);
  assert.equal(partialRes.structuredContent.textFilesComplete, false, `textFilesComplete must be false when oversized text file is skipped:\n${partialText}`);
  assert.match(partialText, /\[PARTIAL\]/, partialText);
  assert.match(partialText, /Partial coverage; scoped absence not established/, partialText);

  // 2e. Epistemic honesty: invalid_utf8 alongside binary_nul also keeps textFilesComplete === false!
  rmSync(join(root, "core", "huge_generated.go"), { force: true });
  writeFileSync(join(root, "core", "bad_utf8.go"), Buffer.from([0x70, 0x61, 0x63, 0x6b, 0x61, 0x67, 0x65, 0x20, 0xff, 0xfe, 0x0a]));
  const invalidUtf8Res = await tools.get("grep").execute(
    "g-invalid-utf8",
    { pattern: "RunEngine", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const invalidUtf8Text = invalidUtf8Res.content[0].text;
  assert.equal(invalidUtf8Res.structuredContent.complete, false, invalidUtf8Text);
  assert.equal(invalidUtf8Res.structuredContent.textFilesComplete, false, `textFilesComplete must be false when invalid_utf8 file is skipped:\n${invalidUtf8Text}`);
  assert.match(invalidUtf8Text, /\[PARTIAL\]/, invalidUtf8Text);
  rmSync(join(root, "core", "bad_utf8.go"), { force: true });

  // 2f. Mixed directory + explicit binary file preserves explicit binary skip visibility!
  const mixedExplicitBin = await tools.get("grep").execute(
    "g-mixed-explicit-bin",
    { pattern: "RunEngine", paths: ["core", "testdata/test.protoset"], output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const mixedText = mixedExplicitBin.content[0].text;
  assert.equal(mixedExplicitBin.structuredContent.complete, false, mixedText);
  assert.match(mixedText, /test\.protoset/, mixedText);
  assert.match(mixedText, /binary_nul/, mixedText);

  // 2g. Mixed directory (with incidental binary fixture) + explicit text file stays clean exhaustive over text!
  writeFileSync(join(root, "core", "incidental.pb"), Buffer.from([0x08, 0x01, 0x00, 0x00, 0x42]));
  const mixedExplicitText = await tools.get("grep").execute(
    "g-mixed-explicit-text",
    { pattern: "RunEngine", paths: ["core", "core/runner.go"], output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  const mixedExplicitTextOut = mixedExplicitText.content[0].text;
  assert.equal(mixedExplicitText.structuredContent.complete, true, mixedExplicitTextOut);
  assert.equal(mixedExplicitText.structuredContent.textFilesComplete, true, mixedExplicitTextOut);
  assert.match(mixedExplicitTextOut, /\[EXHAUSTIVE over text files · 1 binary skipped\]/, mixedExplicitTextOut);
});

test("3. L3 SnapshotStore.reearn preserves full-file authority after --session resume + sparse grep -> edit", async (t) => {
  const root = makeTempDir("piano-nav-reearn-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);

  const { tools, ctx, remember } = makeHarness(root);
  const filePath = join(root, "cli.py");

  // Session 1: write 558 lines
  const initialLines = Array.from({ length: 558 }, (_, i) => {
    const ln = i + 1;
    if (ln === 400) return "TARGET_ANCHOR_LINE_400 = 'keep-me'";
    return `LINE_${ln} = ${ln}`;
  });
  const writeRes = await tools.get("write").execute(
    "w-1",
    { path: "cli.py", content: `${initialLines.join("\n")}\n` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(writeRes.details.status, "success");
  remember("write", writeRes);

  // Session 1: edit expands file from 558 -> 616 lines (+58 lines after line 550)
  const hashAfterWrite = writeRes.details.files[0].hash;
  const addedLines = Array.from({ length: 58 }, (_, i) => `+EXTRA_${i + 1} = ${i + 1}`).join("\n");
  const edit1 = await tools.get("edit").execute(
    "e-1",
    { input: `[cli.py#${hashAfterWrite}]\nINSERT AFTER 550:\n${addedLines}` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(edit1.details.status, "success", edit1.content[0].text);
  remember("edit", edit1);
  const hash616 = edit1.details.files[0].hash;
  assert.equal(readFileSync(filePath, "utf8").trimEnd().split("\n").length, 616);

  // Simulate `--session` resume: fresh empty SnapshotStore in a new process!
  snapshots.clear();

  // Post-resume grep runs BEFORE edit -> creates warm sparse Snapshot with ONLY lines around 400!
  const grepRes = await tools.get("grep").execute(
    "g-resume",
    { pattern: "TARGET_ANCHOR_LINE_400", output: "matches" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(grepRes.structuredContent.totalMatches, 1, grepRes.content[0].text);
  const warmAfterGrep = snapshots.byTag(filePath, hash616);
  assert.ok(warmAfterGrep, "grep must warm SnapshotStore with sparse island");
  assert.ok(warmAfterGrep.seenLines && !warmAfterGrep.seenLines.has(10), "grep snapshot must initially be sparse (missing line 10)");

  // Post-resume edit mutates lines 5..56 (completely outside grep's line-400 island!)
  const replacementBlock = Array.from({ length: 52 }, (_, i) => `+UPDATED_${i + 5} = ${(i + 5) * 10}`).join("\n");
  const edit2 = await tools.get("edit").execute(
    "e-2",
    { input: `[cli.py#${hash616}]\nREPLACE 5..56:\n${replacementBlock}` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(edit2.details.status, "success", `edit after resume+grep must succeed on Try 1:\n${edit2.content[0].text}`);
  const finalText = readFileSync(filePath, "utf8");
  assert.match(finalText, /UPDATED_5 = 50/);
  assert.match(finalText, /UPDATED_56 = 560/);
  assert.match(finalText, /TARGET_ANCHOR_LINE_400 = 'keep-me'/);

  // Same-session guard: full-file read followed by sparse grep must NEVER downgrade full-file authority
  snapshots.clear();
  const fullRead = await tools.get("read").execute("r-full", { path: "cli.py:full" }, undefined, undefined, ctx);
  assert.ok(fullRead.details.tag);
  await tools.get("grep").execute("g-after-full", { pattern: "TARGET_ANCHOR_LINE_400", output: "matches" }, undefined, undefined, ctx);
  const hashCurrent = computeTag(readFileSync(filePath, "utf8"));
  const edit3 = await tools.get("edit").execute(
    "e-3",
    { input: `[cli.py#${hashCurrent}]\nREPLACE 2:\n+LINE_2 = 222` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(edit3.details.status, "success", `edit after full read + grep must keep full authority:\n${edit3.content[0].text}`);
});

test("4. L3 multi-range read({ paths }) degrades gracefully inside 40 KB with valid #HASH and omitted-tail selectors", async (t) => {
  const root = makeTempDir("piano-nav-multirange-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);

  mkdirSync(join(root, "core"), { recursive: true });
  // ~800 lines, ~85 bytes/line (~68 KB total) so 4 ranges of 150 lines (~52 KB) cross the 40 KB batch cap!
  const goLines = Array.from({ length: 800 }, (_, i) => {
    const ln = i + 1;
    if (ln === 1) return "package core";
    return `func TestEngineCase_${String(ln).padStart(4, "0")}() { _ = "payload_${"x".repeat(42)}_${ln}" }`;
  });
  const goContent = `${goLines.join("\n")}\n`;
  const goFile = join(root, "core", "engine_test.go");
  const goCopy = join(root, "core", "engine_test_copy.go");
  const helperFile = join(root, "core", "helper.go");
  writeFileSync(goFile, goContent);
  writeFileSync(goCopy, goContent.replaceAll("TestEngineCase_", "TestEngineCopy_"));
  writeFileSync(helperFile, "package core\n\nfunc Helper() string {\n\treturn \"ok\"\n}\n");

  const { tools, ctx } = makeHarness(root);

  // 4a. Multi-range batch on one file crossing 40 KB delivers fitting earlier ranges (NEVER 0 lines!)
  const multiSingle = await tools.get("read").execute(
    "r-multi-1",
    {
      paths: [
        "core/engine_test.go:1..150",
        "core/engine_test.go:180..330",
        "core/engine_test.go:360..510",
        "core/engine_test.go:540..690",
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  const text4a = multiSingle.content[0].text;
  assert.ok(Buffer.byteLength(text4a, "utf8") <= 40 * 1024 + 512, `expected <=40KB batch output, got ${Buffer.byteLength(text4a, "utf8")}B`);
  assert.match(text4a, /\[core\/engine_test\.go#([0-9A-F]{8})\]/, `expected valid [path#HASH]:\n${text4a.slice(0, 400)}`);
  assert.match(text4a, /^1:package core$/m, "earlier range 1..150 must be delivered");
  assert.match(text4a, /^150:func TestEngineCase_0150/m, "full first range 1..150 must be delivered");
  assert.match(text4a, /continue:\s*read\("core\/engine_test\.go:[^"]+"\)/, `expected continuation selector for omitted tail:\n${text4a.slice(-400)}`);
  assert.doesNotMatch(text4a, /shown=0/, text4a);

  const hash4a = text4a.match(/\[core\/engine_test\.go#([0-9A-F]{8})\]/)[1];
  const snap4a = snapshots.byTag(goFile, hash4a);
  assert.ok(snap4a?.seenLines?.has(1), "delivered line 1 must earn SnapshotStore authority");
  assert.ok(snap4a?.seenLines?.has(150), "delivered line 150 must earn SnapshotStore authority");
  assert.ok(!snap4a?.seenLines?.has(690), "undelivered tail line 690 must NOT earn SnapshotStore authority");

  // Confirm delivered line is immediately editable with the minted #HASH
  const edit4a = await tools.get("edit").execute(
    "e-4a",
    { input: `[core/engine_test.go#${hash4a}]\nREPLACE 2:\n+func TestEngineCase_0002() { _ = "edited" }` },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(edit4a.details.status, "success", edit4a.content[0].text);

  // Restore original content before 4b/4c
  writeFileSync(goFile, goContent);
  snapshots.clear();

  // 4b. Multi-range large file + small sibling: BOTH helper.go (whole) and fitting ranges of engine_test.go arrive!
  const multiWithSibling = await tools.get("read").execute(
    "r-multi-2",
    {
      paths: [
        "core/engine_test.go:1..150",
        "core/engine_test.go:180..330",
        "core/engine_test.go:360..510",
        "core/engine_test.go:540..690",
        "core/helper.go:1..5",
      ],
    },
    undefined,
    undefined,
    ctx,
  );
  const text4b = multiWithSibling.content[0].text;
  assert.ok(Buffer.byteLength(text4b, "utf8") <= 40 * 1024 + 512);
  assert.match(text4b, /\[core\/engine_test\.go#[0-9A-F]{8}\]/);
  assert.match(text4b, /\[core\/helper\.go#[0-9A-F]{8}\]/);
  assert.match(text4b, /func Helper\(\) string/);
  assert.match(text4b, /continue:\s*read\("core\/engine_test\.go:[^"]+"\)/);
  // Two-pass batch streaming (fitReadText -> finishPublicBatch) must preserve the entire omitted tail (including 540..690).
  const deliveredMatch4b = text4b.match(/Delivered ranges ([0-9.,]+) of \d+/);
  const contMatch4b = text4b.match(/continue:\s*read\("core\/engine_test\.go:([^"]+)"\)/);
  assert.ok(deliveredMatch4b && contMatch4b, `expected delivered ranges + continuation in 4b:\n${text4b}`);
  const expandRanges = (spec) => {
    const out = [];
    for (const part of spec.split(",")) {
      const [s, e] = part.split("..").map(Number);
      for (let ln = s; ln <= (Number.isFinite(e) ? e : s); ln++) out.push(ln);
    }
    return out;
  };
  const expected4b = expandRanges("1..150,180..330,360..510,540..690");
  const actual4b = [...expandRanges(deliveredMatch4b[1]), ...expandRanges(contMatch4b[1])].sort((a, b) => a - b);
  assert.deepEqual(actual4b, expected4b, "delivered U continue must exactly partition requested multi-range lines across two-pass batch streaming");

  // 4b-bis: Explicit two-pass sibling push (a.ts ~53KB + b.ts ~53KB) must never drop 673..800 from continue!
  const make850 = (name) => Array.from({ length: 850 }, (_, i) => `export const ${name}_${i + 1} = "${"x".repeat(60)}_${i + 1}";`).join("\n") + "\n";
  writeFileSync(join(root, "core", "a.ts"), make850("a"));
  writeFileSync(join(root, "core", "b.ts"), make850("b"));
  snapshots.clear();
  const twoPassBatch = await tools.get("read").execute(
    "r-multi-2pass",
    { paths: ["core/a.ts:1..200,500..800", "core/b.ts:1..350,550..800"] },
    undefined,
    undefined,
    ctx,
  );
  const text2p = twoPassBatch.content[0].text;
  const del2p = text2p.match(/Delivered ranges ([0-9.,]+) of 850/);
  const cont2p = text2p.match(/continue:\s*read\("core\/a\.ts:([^"]+)"\)/);
  assert.ok(del2p && cont2p, `expected exact ranges on two-pass batch:\n${text2p}`);
  const actual2p = [...expandRanges(del2p[1]), ...expandRanges(cont2p[1])].sort((a, b) => a - b);
  assert.deepEqual(actual2p, expandRanges("1..200,500..800"), "two-pass batch streaming must never drop lines 673..800");

  // 4c. All-oversized single-range batch rescues first file instead of dropping all groups to shown=0!
  snapshots.clear();
  const allOversized = await tools.get("read").execute(
    "r-multi-3",
    { paths: ["core/engine_test.go:1..700", "core/engine_test_copy.go:1..700"] },
    undefined,
    undefined,
    ctx,
  );
  const text4c = allOversized.content[0].text;
  assert.ok(Buffer.byteLength(text4c, "utf8") <= 40 * 1024 + 512);
  assert.match(text4c, /\[core\/engine_test\.go#[0-9A-F]{8}\]/);
  assert.match(text4c, /^1:package core$/m);
  assert.match(text4c, /Omitted groups — retry separately:\n- core\/engine_test_copy\.go:1\.\.700/);
  assert.doesNotMatch(text4c, /shown=0/);
});

test("5. L3 multi-range read continuation never claims unrequested gaps were delivered or omits non-contiguous tail bounds", async (t) => {
  const root = makeTempDir("piano-nav-gap-continuation-");
  t.after(() => {
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
  });
  initGitRepo(root);
  mkdirSync(join(root, "core"), { recursive: true });

  // Case 5a: 800-line file where `1..200,500..800` delivers `1..200` + prefix of `500..800`
  // (~98B/line -> 200 lines ≈ 20 KB, plus ~190 lines of 500..800 ≈ 39 KB < 40 KB cap!)
  const gapLinesA = Array.from({ length: 800 }, (_, i) => {
    const ln = i + 1;
    if (ln === 1) return "package core";
    const tag = ln >= 201 && ln <= 499 ? "GAP_NEVER_DELIVERED" : "REQ";
    return `func CaseA_${tag}_${String(ln).padStart(4, "0")}() { _ = "${"z".repeat(48)}_${ln}" }`;
  });
  writeFileSync(join(root, "core", "gap_a.go"), `${gapLinesA.join("\n")}\n`);

  // Case 5b: 800-line file where `1..350` fills ~38 KB (entire first range fits, zero lines of `550..800` fit!)
  const gapLinesB = Array.from({ length: 800 }, (_, i) => {
    const ln = i + 1;
    if (ln === 1) return "package core";
    const tag = ln >= 351 && ln <= 549 ? "UNREQUESTED_GAP_SYM" : "REQ";
    const pad = ln === 550 ? "y".repeat(2500) : "y".repeat(70);
    return `func CaseB_${tag}_${String(ln).padStart(4, "0")}() { _ = "${pad}_${ln}" }`;
  });
  writeFileSync(join(root, "core", "gap_b.go"), `${gapLinesB.join("\n")}\n`);

  const { tools, ctx } = makeHarness(root);

  // 5a: `1..200,500..800` -> delivered has 2 intervals, omitted has 1 interval (`(last+1)..800`)
  const res5a = await tools.get("read").execute(
    "r-gap-5a",
    { paths: ["core/gap_a.go:1..200", "core/gap_a.go:500..800"] },
    undefined,
    undefined,
    ctx,
  );
  const text5a = res5a.content[0].text;
  assert.match(
    text5a,
    /Delivered ranges 1\.\.200,500\.\.(\d+) of 800 \(\[#[0-9A-F]{8}\]\); omitted tail — continue: read\("core\/gap_a\.go:(\d+)\.\.800"\)/,
    `expected exact delivered ranges & omitted tail:\n${text5a.slice(-500)}`,
  );
  const m5a = text5a.match(/Delivered ranges 1\.\.200,500\.\.(\d+) of 800 \(\[#[0-9A-F]{8}\]\); omitted tail — continue: read\("core\/gap_a\.go:(\d+)\.\.800"\)/);
  assert.equal(Number(m5a[2]), Number(m5a[1]) + 1, "continuation start must be lastDelivered + 1");
  assert.doesNotMatch(text5a, /Delivered lines 1\.\./, text5a.slice(-500));
  assert.doesNotMatch(text5a, /GAP_NEVER_DELIVERED/, "unrequested gap lines/symbols must never appear");

  // 5b: `1..350,550..800` -> delivered has 1 interval (`1..350`), omitted has 1 interval (`550..800`, non-contiguous!)
  const res5b = await tools.get("read").execute(
    "r-gap-5b",
    { paths: ["core/gap_b.go:1..350", "core/gap_b.go:550..800"] },
    undefined,
    undefined,
    ctx,
  );
  const text5b = res5b.content[0].text;
  assert.match(
    text5b,
    /Delivered ranges 1\.\.350 of 800 \(\[#[0-9A-F]{8}\]\); omitted tail — continue: read\("core\/gap_b\.go:550\.\.800"\)/,
    `expected exact non-contiguous continuation 550..800 (never 351..800!):\n${text5b.slice(-500)}`,
  );
  assert.doesNotMatch(text5b, /351\.\.800/, "continuation must NEVER include unrequested gap 351..549");
  assert.doesNotMatch(text5b, /UNREQUESTED_GAP_SYM/, "remaining symbols must NEVER leak unrequested gap symbols");
});

test("6. L3 frame-read streams bounded :start..end, :-N, and grep on >4 MiB external frames while refusing unbounded dumps", async (t) => {
  const root = makeTempDir("piano-nav-large-frame-");
  const stateHome = makeTempDir("piano-nav-large-frame-state-");
  const prevNavHome = process.env.JEITO_NAVIGATION_HOME;
  process.env.JEITO_NAVIGATION_HOME = stateHome;
  t.after(() => {
    if (prevNavHome === undefined) delete process.env.JEITO_NAVIGATION_HOME;
    else process.env.JEITO_NAVIGATION_HOME = prevNavHome;
    snapshots.clear();
    rmSync(root, { recursive: true, force: true });
    rmSync(stateHome, { recursive: true, force: true });
  });
  initGitRepo(root);

  const sessionId = `piano-tune-${root}`;
  const sanitizedSession = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  const frameDir = join(stateHome, "frames", sanitizedSession);
  mkdirSync(frameDir, { recursive: true });

  // Build a >5 MiB bash lean-ctx tee log file (60,000 lines * ~92B ≈ 5.5 MiB)
  const externalLogPath = join(root, "bash-tee-run-5.log");
  const logLines = new Array(60_000);
  for (let i = 0; i < 60_000; i++) {
    const ln = i + 1;
    if (ln === 7) {
      logLines[i] = `line ${ln}: auth header Bearer sk_live_secret_token_9876543210abcdef`;
    } else if (ln === 45_000) {
      logLines[i] = `line ${ln}: FATAL_DEEP_SENTINEL connection refused on shard-7`;
    } else if (ln === 45_001) {
      logLines[i] = `line ${ln}: stack trace Bearer ghp_anotherSecretToken1234567890`;
    } else {
      logLines[i] = `line ${String(ln).padStart(5, "0")}: worker tick ok payload=${"a".repeat(52)}`;
    }
  }
  writeFileSync(externalLogPath, `${logLines.join("\n")}\n`, "utf8");

  const dbPath = join(frameDir, "frames.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS frames (
      canonical_id TEXT PRIMARY KEY,
      meta_json TEXT NOT NULL,
      aliases TEXT,
      created_ms INTEGER NOT NULL
    );
  `);
  const meta = {
    canonicalId: "sh:5",
    format: "text",
    storage: "external",
    externalPath: externalLogPath,
    bytes: Buffer.byteLength(`${logLines.join("\n")}\n`, "utf8"),
  };
  db.prepare("INSERT INTO frames (canonical_id, meta_json, aliases, created_ms) VALUES (?, ?, ?, ?)")
    .run("sh:5", JSON.stringify(meta), JSON.stringify(["frame:sh:5"]), Date.now());
  db.close();

  const { tools, ctx } = makeHarness(root);

  // 6a. Bounded line range on >4 MiB external frame succeeds, redacts secrets, and mints NO edit hash!
  const headSlice = await tools.get("read").execute(
    "r-frame-head",
    { path: "frame:sh:5:1..20" },
    undefined,
    undefined,
    ctx,
  );
  const headText = headSlice.content[0].text;
  assert.equal(headSlice.isError, undefined, headText);
  assert.equal(headSlice.structuredContent.ok, true, headText);
  assert.equal(headSlice.structuredContent.complete, true, headText);
  assert.match(headText, /^1:line 00001: worker tick ok/m, headText);
  assert.match(headText, /^20:line 00020: worker tick ok/m, headText);
  assert.match(headText, /\[REDACTED name=bearer/, "secrets must be redacted on streamed large frame slice");
  assert.doesNotMatch(headText, /sk_live_secret_token_9876543210abcdef/);
  assert.doesNotMatch(headText, /#[0-9A-F]{8}\]/, "read-only frames must never mint edit #HASH");

  // 6b. Tail selector :-10 on >4 MiB external frame succeeds with true 1-based line numbers
  const tailSlice = await tools.get("read").execute(
    "r-frame-tail",
    { path: "frame:sh:5:-10" },
    undefined,
    undefined,
    ctx,
  );
  const tailText = tailSlice.content[0].text;
  assert.equal(tailSlice.isError, undefined, tailText);
  assert.match(tailText, /^59991:line 59991:/m, tailText);
  assert.match(tailText, /^60000:line 60000:/m, tailText);

  // 6c. Oversized requested range on >4 MiB external frame bounds output cleanly to <=40 KB with continuation!
  const wideSlice = await tools.get("read").execute(
    "r-frame-wide",
    { path: "frame:sh:5:1..50000" },
    undefined,
    undefined,
    ctx,
  );
  const wideText = wideSlice.content[0].text;
  assert.equal(wideSlice.isError, undefined, wideText);
  assert.equal(wideSlice.structuredContent.complete, false, wideText);
  assert.ok(Buffer.byteLength(wideText, "utf8") <= 40 * 1024 + 512, `expected <=40KB, got ${Buffer.byteLength(wideText, "utf8")}B`);
  assert.match(wideText, /continue:\s*read\("sh:5:\d+\.\.50000"\)/, wideText.slice(-300));

  // 6d. Inline grep and param grep on >4 MiB external frame find deep sentinel with context & redaction
  const grepSlice = await tools.get("read").execute(
    "r-frame-grep",
    { path: "frame:sh:5", grep: "FATAL_DEEP_SENTINEL", context: 2 },
    undefined,
    undefined,
    ctx,
  );
  const grepText = grepSlice.content[0].text;
  assert.equal(grepSlice.isError, undefined, grepText);
  assert.equal(grepSlice.structuredContent.ok, true, grepText);
  assert.match(grepText, /1 match/, grepText);
  assert.match(grepText, /^44998:line 44998:/m, grepText);
  assert.match(grepText, /^45000:line 45000: FATAL_DEEP_SENTINEL/m, grepText);
  assert.match(grepText, /^45001:line 45001: stack trace Bearer \[REDACTED name=bearer/m, grepText);
  assert.doesNotMatch(grepText, /ghp_anotherSecretToken1234567890/);

  const inlineGrep = resolveFrameRead({
    rawPath: "frame:sh:5?/FATAL_DEEP_SENTINEL/",
    cwd: root,
    sessionId,
    stateHome,
  });
  assert.equal(inlineGrep?.kind, "handled");
  assert.match(inlineGrep?.text ?? "", /45000:line 45000: FATAL_DEEP_SENTINEL/);

  // 6d-bis. High-density grep on >4 MiB file (overlapping matches merged into 1 window) stays honest: complete === false + omitted count!
  const floodGrep = resolveFrameRead({
    rawPath: "frame:sh:5?/worker tick ok/",
    cwd: root,
    sessionId,
    stateHome,
  });
  assert.equal(floodGrep?.kind, "handled");
  assert.equal(floodGrep?.complete, false, "merged-window 40 KB cap must set complete=false");
  assert.ok(Buffer.byteLength(floodGrep?.text ?? "", "utf8") <= 40 * 1024 + 512);
  assert.match(floodGrep?.text ?? "", /more matches omitted for 40 KB cap/, floodGrep?.text?.slice(-250));

  // 6e. Unbounded whole-frame dump on >4 MiB external frame STILL refuses at the 4 MB ceiling!
  const unbounded = await tools.get("read").execute(
    "r-frame-unbounded",
    { path: "frame:sh:5" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(unbounded.isError, true, unbounded.content[0].text);
  assert.match(unbounded.content[0].text, /exceeds the 4 MB direct frame read ceiling/, unbounded.content[0].text);
  assert.match(unbounded.content[0].text, /read\("sh:5:1\.\.80"\)/, unbounded.content[0].text);
});
