import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { repairConcreteHunks } from "../src/core/edit-repair.ts";
import { applyPatch } from "../src/core/patch-apply.ts";
import { parsePatch } from "../src/core/patch-parser.ts";
import { computeTag } from "../src/core/snapshot-store.ts";
import { shutdownStructuralBlockResolver } from "../src/core/structural-block-resolver.ts";
import { validateLandedSyntax } from "../src/core/syntax-validation.ts";
import { editParams, registerEditTool } from "../src/tools/edit.ts";
import { runReplay } from "../../../scripts/eval/replay-failed-edits.mjs";

const WITHHELD_RE = /Supplemental detail withheld|diagnostics truncated to text budget|more distinct diagnostic line\(s\) omitted|preview withheld: text budget/i;

async function makeTempDir(prefix = "wave-a2-") {
  return mkdtemp(join(tmpdir(), prefix));
}

function makeFakePi() {
  const tools = new Map();
  return {
    tools,
    registerTool(def) {
      tools.set(def.name, def);
    },
  };
}

test.after(async () => {
  await shutdownStructuralBlockResolver();
});

test("(a) nested JSX <div>...</div> inserted above surviving </div> is never amputated", async () => {
  const cwd = await makeTempDir("wave-a2-jsx-closer-");
  try {
    const filePath = join(cwd, "Card.tsx");
    // Same-indent surviving </div> immediately below replaced line — the exact
    // shape where deleted edit-repair.ts:57-60 unconditionally chopped `</div>`.
    const before = [
      "export function Card() {",
      "  return (",
      "    <div className=\"outer\">",
      "    <span>old</span>",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n");
    await writeFile(filePath, before, "utf8");
    const tag = computeTag(before);

    // Direct repairConcreteHunks must NOT chop the balanced nested </div>.
    const repaired = repairConcreteHunks(before, [
      {
        kind: "replace",
        start: 4,
        end: 4,
        body: [
          "    <div className=\"inner\">",
          "      <span>new</span>",
          "    </div>",
        ],
        line: 2,
      },
    ]);
    assert.deepEqual(repaired.hunks[0].body, [
      "    <div className=\"inner\">",
      "      <span>new</span>",
      "    </div>",
    ]);
    assert.deepEqual(repaired.warnings, []);

    // End-to-end applyPatch must land cleanly with both </div> closers intact.
    const patch = [
      `[Card.tsx#${tag}]`,
      "REPLACE 4:",
      "+    <div className=\"inner\">",
      "+      <span>new</span>",
      "+    </div>",
    ].join("\n");
    const res = await applyPatch({ cwd, patch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(res.details.status, "success", res.text);
    const landed = await readFile(filePath, "utf8");
    assert.equal((landed.match(/<\/div>/g) ?? []).length, 2, landed);
    assert.match(landed, /<div className="inner">\n      <span>new<\/span>\n    <\/div>\n    <\/div>/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("(b) Tree-sitter candidate monotonicity defeats matchingTrailingPayload nested closer trap while still repairing real duplicate closers", async () => {
  const cwd = await makeTempDir("wave-a2-monotonicity-");
  try {
    // 1. Split-wrapper 2-hunk JSX edit: Hunk #1 opens <div>, Hunk #2 closes </div>
    //    right above surviving </div>. Regex balance() in edit-repair.ts:44-48 sees
    //    Hunk #2 alone as unbalanced and proposes amputating `</div>`!
    const splitPath = join(cwd, "SplitWrap.tsx");
    const splitBefore = [
      "export function SplitWrap() {",
      "  return (",
      "    <div className=\"outer\">",
      "      <header>Title</header>",
      "      <main>Body</main>",
      "      <footer>End</footer>",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n");
    await writeFile(splitPath, splitBefore, "utf8");
    const splitTag = computeTag(splitBefore);

    // Confirm edit-repair's raw heuristic DOES propose chopping `    </div>` here!
    const rawCandidate = repairConcreteHunks(splitBefore, [
      { kind: "replace", start: 4, end: 4, body: ["    <div className=\"wrap\">", "      <header>Title</header>"], line: 2 },
      { kind: "replace", start: 6, end: 6, body: ["      <footer>Updated</footer>", "    </div>"], line: 5 },
    ]);
    assert.equal(rawCandidate.hunks[1].body.length, 1, "raw edit-repair heuristic still proposes chopping Hunk #2 closer");

    // Tree-sitter candidate monotonicity in applyPatch MUST reject the destructive chop
    // because literalAfter parses with 0 errors whereas repairedAfter breaks JSX nesting!
    const splitPatch = [
      `[SplitWrap.tsx#${splitTag}]`,
      "REPLACE 4:",
      "+    <div className=\"wrap\">",
      "+      <header>Title</header>",
      "REPLACE 6:",
      "+      <footer>Updated</footer>",
      "+    </div>",
    ].join("\n");
    const splitRes = await applyPatch({ cwd, patch: splitPatch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(splitRes.details.status, "success", splitRes.text);
    const splitAfter = await readFile(splitPath, "utf8");
    assert.equal((splitAfter.match(/<\/div>/g) ?? []).length, 2, splitAfter);
    assert.doesNotMatch(splitRes.text, /removed duplicated surviving structural closer/);

    // 2. Single-hunk TSX generic tag <List<string>> above surviving </List>:
    //    edit-repair regex fails to parse generic `<List<string> ...>`, so
    //    matchingTrailingPayload tries to amputate `</List>`. Tree-sitter keeps literalAfter!
    const genericPath = join(cwd, "GenericList.tsx");
    const genericBefore = [
      "function List<T>({ items, children }: { items: T[]; children?: any }) { return <div>{children}</div>; }",
      "export function Demo({ items }: { items: string[] }) {",
      "  return (",
      "    <List items={items}>",
      "      <span>old</span>",
      "    </List>",
      "  );",
      "}",
      "",
    ].join("\n");
    await writeFile(genericPath, genericBefore, "utf8");
    const genericTag = computeTag(genericBefore);
    const genericPatch = [
      `[GenericList.tsx#${genericTag}]`,
      "REPLACE 5:",
      "+    <List<string> items={items}>",
      "+      <span>new</span>",
      "+    </List>",
    ].join("\n");
    const genericRes = await applyPatch({ cwd, patch: genericPatch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(genericRes.details.status, "success", genericRes.text);
    const genericAfter = await readFile(genericPath, "utf8");
    assert.equal((genericAfter.match(/<\/List>/g) ?? []).length, 2, genericAfter);

    // 3. Genuine duplicated surviving closer (`literalAfter` HAS syntax error, `repairedAfter` has 0)
    //    MUST STILL BE REPAIRED!
    const realDupPath = join(cwd, "RealDup.tsx");
    const realDupBefore = [
      "export function Box() {",
      "  return (",
      "    <section>",
      "      <p>old</p>",
      "    </section>",
      "  );",
      "}",
      "",
    ].join("\n");
    await writeFile(realDupPath, realDupBefore, "utf8");
    const realDupTag = computeTag(realDupBefore);
    const realDupPatch = [
      `[RealDup.tsx#${realDupTag}]`,
      "REPLACE 4:",
      "+      <p>new</p>",
      "+    </section>",
    ].join("\n");
    const realDupRes = await applyPatch({ cwd, patch: realDupPatch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(realDupRes.details.status, "success", realDupRes.text);
    assert.match(realDupRes.text, /repaired: removed duplicated surviving structural closer/);
    assert.equal((await readFile(realDupPath, "utf8")).match(/<\/section>/g)?.length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("(c) 8-hunk .tsx edit (L17..L753) isolates Hunk #2 (INSERT AFTER 215) + split-wrapper pair #2+#5 with 0 withheld diagnostics, and k>10 bisects cleanly", async () => {
  const cwd = await makeTempDir("wave-a2-isolation-");
  try {
    // Build an 800-line valid .tsx file mirroring the real MoneyFieldLookLab.tsx span (L17..L753).
    const lines = [];
    for (let i = 1; i <= 800; i++) {
      if (i === 1) lines.push("import React from 'react';");
      else if (i === 17) lines.push("export const TITLE_17 = 'initial';");
      else if (i === 200) lines.push("export function BigLab() {");
      else if (i === 201) lines.push("  return (");
      else if (i === 202) lines.push("    <div className=\"lab\">");
      else if (i === 215) lines.push("      <section data-id=\"s215\"><span>anchor 215</span></section>");
      else if (i === 300) lines.push("      <section data-id=\"s300\"><span>anchor 300</span></section>");
      else if (i === 400) lines.push("      <section data-id=\"s400\"><span>anchor 400</span></section>");
      else if (i === 500) lines.push("      <section data-id=\"s500\"><span>anchor 500</span></section>");
      else if (i === 600) lines.push("      <section data-id=\"s600\"><span>anchor 600</span></section>");
      else if (i === 700) lines.push("      <section data-id=\"s700\"><span>anchor 700</span></section>");
      else if (i === 753) lines.push("      <section data-id=\"s753\"><span>anchor 753</span></section>");
      else if (i === 798) lines.push("    </div>");
      else if (i === 799) lines.push("  );");
      else if (i === 800) lines.push("}");
      else if (i > 202 && i < 798) lines.push(`      <div data-row="${i}">row ${i}</div>`);
      else lines.push(`const pad_${i} = ${i};`);
    }
    const content = `${lines.join("\n")}\n`;
    const labPath = join(cwd, "BigLab.tsx");
    await writeFile(labPath, content, "utf8");
    const tag = computeTag(content);

    // 1. 8-hunk edit spanning L17..L753 where ONLY Hunk #2 (INSERT AFTER 215) is broken (unclosed <div>).
    const patch8 = [
      `[BigLab.tsx#${tag}]`,
      "REPLACE 17:",
      "+export const TITLE_17 = 'updated';",
      "INSERT AFTER 215:",
      "+      <div className=\"broken-unclosed\"><span>oops</span>",
      "REPLACE 300:",
      "+      <section data-id=\"s300\"><span>updated 300</span></section>",
      "REPLACE 400:",
      "+      <section data-id=\"s400\"><span>updated 400</span></section>",
      "REPLACE 500:",
      "+      <section data-id=\"s500\"><span>updated 500</span></section>",
      "REPLACE 600:",
      "+      <section data-id=\"s600\"><span>updated 600</span></section>",
      "REPLACE 700:",
      "+      <section data-id=\"s700\"><span>updated 700</span></section>",
      "REPLACE 753:",
      "+      <section data-id=\"s753\"><span>updated 753</span></section>",
    ].join("\n");

    const t0 = performance.now();
    const res8 = await applyPatch({ cwd, patch: patch8, computeImpactHint: async () => undefined, isLspWarm: () => false });
    const elapsedMs = performance.now() - t0;

    assert.equal(res8.details.status, "error");
    assert.match(res8.text, /syntax_regression_refused/);
    assert.match(
      res8.text,
      /Culprit hunk\(s\): #2 \(INSERT AFTER 215 — \+\d+ grammar errors?\); Hunks #1, #3\.\.#8 parse cleanly\./,
      res8.text,
    );
    assert.doesNotMatch(res8.text, WITHHELD_RE, "0% withheld syntax diagnostics");
    // Must NOT dump the 744-line L17..L753 span — compact ±5L window strictly around L215!
    assert.match(res8.text, /210:/);
    assert.match(res8.text, /220:/);
    assert.doesNotMatch(res8.text, /\n450:/, "must NOT dump unrelated middle lines between L17 and L753");
    assert.ok(res8.text.split("\n").length < 80, `refusal output must stay compact, got ${res8.text.split("\n").length} lines`);
    assert.equal(await readFile(labPath, "utf8"), content, "disk must remain untouched");

    // 2. Split-wrapper pair (Hunk #2 opens <div>, Hunk #5 closes </div>) + broken Hunk #6:
    //    Leave-one-out allExcept(6) passes with 0 errors, pinpointing #6 ALONE without blaming #2 or #5!
    const patchSplitWrapper = [
      `[BigLab.tsx#${tag}]`,
      "REPLACE 17:",
      "+export const TITLE_17 = 'split-wrapper';",
      "INSERT AFTER 215:",
      "+      <div className=\"split-wrap\">",
      "REPLACE 300:",
      "+      <section data-id=\"s300\"><span>ok 300</span></section>",
      "REPLACE 400:",
      "+      <section data-id=\"s400\"><span>ok 400</span></section>",
      "INSERT AFTER 500:",
      "+      </div>",
      "REPLACE 600:",
      "+      <section data-id=\"s600\"><span>{1 + }</span></section>",
      "REPLACE 700:",
      "+      <section data-id=\"s700\"><span>ok 700</span></section>",
      "REPLACE 753:",
      "+      <section data-id=\"s753\"><span>ok 753</span></section>",
    ].join("\n");

    const resSplit = await applyPatch({ cwd, patch: patchSplitWrapper, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(resSplit.details.status, "error");
    assert.match(
      resSplit.text,
      /Culprit hunk\(s\): #6 \(REPLACE 600 — \+\d+ grammar errors?\); Hunks #1\.\.#5, #7, #8 parse cleanly\./,
      resSplit.text,
    );
    assert.doesNotMatch(resSplit.text, WITHHELD_RE);

    // 3. k > 10 (12-hunk edit) exercises bisect path and isolates Hunk #9 cleanly with 0 withheld diagnostics.
    const hunks12 = [
      `[BigLab.tsx#${tag}]`,
      ...Array.from({ length: 12 }, (_, idx) => {
        const line = 220 + idx * 40;
        const body = idx === 8
          ? `+      <div data-row="${line}">{broken(}</div>`
          : `+      <div data-row="${line}">updated ${line}</div>`;
        return `REPLACE ${line}:\n${body}`;
      }),
    ].join("\n");
    const res12 = await applyPatch({ cwd, patch: hunks12, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(res12.details.status, "error");
    assert.match(
      res12.text,
      /Culprit hunk\(s\): #9 \(REPLACE 540 — \+\d+ grammar errors?\); Hunks #1\.\.#8, #10\.\.#12 parse cleanly\./,
      res12.text,
    );
    assert.doesNotMatch(res12.text, WITHHELD_RE);
    assert.ok(elapsedMs < 5_000, `sanity wall time bound (${elapsedMs.toFixed(1)}ms)`);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("(d) syntax-validation catches beforeErrors=1 -> afterErrors=1 new error at changed hunk while absorbing shifted pre-existing errors", async () => {
  const buildFile = (l20, l400) => {
    const rows = Array.from({ length: 420 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    rows[19] = l20;
    rows[399] = l400;
    return `${rows.join("\n")}\n`;
  };

  // Case 1: Fix pre-existing error at L400 while introducing a brand-new error at L20 (distinct text).
  // Old count check (`after.length <= before.length`) silently returned undefined!
  const beforeDistinct = buildFile("export const ok20 = 20;", "export const broken400 = ;");
  const afterDistinct = buildFile("export const broken20 = ;", "export const fixed400 = 400;");
  const resDistinct = await validateLandedSyntax({
    path: "count-delta.ts",
    before: beforeDistinct,
    after: afterDistinct,
    mode: "gate",
  });
  assert.equal(resDistinct?.status, "worsened", "must catch brand-new error at L20 even when L400 was fixed (1 -> 1)");
  assert.ok((resDistinct?.attributable?.length ?? 0) > 0);
  assert.ok(resDistinct.attributable.some(d => d.line >= 18 && d.line <= 22), JSON.stringify(resDistinct.attributable));

  // Case 2: Even when the fixed L400 error and the newly introduced L20 error have IDENTICAL line text!
  const beforeIdentical = buildFile("export const ok20 = 20;", "export const sameErr = ;");
  const afterIdentical = buildFile("export const sameErr = ;", "export const fixed400 = 400;");
  const resIdentical = await validateLandedSyntax({
    path: "identical-err.ts",
    before: beforeIdentical,
    after: afterIdentical,
    mode: "gate",
  });
  assert.equal(resIdentical?.status, "worsened", "span-partitioned multiset must not let fixed L400 absorb new L20 error");
  assert.ok(resIdentical.attributable?.some(d => d.line >= 18 && d.line <= 22), JSON.stringify(resIdentical?.attributable));

  // Case 3: Clean edit at L20 that adds lines and shifts an UNTOUCHED pre-existing error from L400 -> L403
  // must NOT false-positive!
  const beforeShift = buildFile("export const ok20 = 20;", "export const untouched400 = ;");
  const afterShift = beforeShift.replace(
    "export const ok20 = 20;",
    "export const ok20a = 20;\nexport const ok20b = 21;\nexport const ok20c = 22;\nexport const ok20d = 23;",
  );
  const resShift = await validateLandedSyntax({
    path: "shifted-existing.ts",
    before: beforeShift,
    after: afterShift,
    mode: "gate",
  });
  assert.equal(resShift, undefined, "shifting an untouched pre-existing error must remain absorbed");
});

test("(d2) council-hungerg BLOCKER A2-1: adjacent L20/L21 fix-and-break never absorbs newly authored broken line, while clean L5 edit with untouched L400 error still succeeds", async () => {
  const cwd = await makeTempDir("wave-a2-blocker-a2-1-");
  try {
    const buildLines = (overrides) => {
      const rows = Array.from({ length: 420 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
      for (const [lineNo, text] of Object.entries(overrides)) {
        rows[Number(lineNo) - 1] = text;
      }
      return `${rows.join("\n")}\n`;
    };

    // 1. Exact council-hungerg reproduction:
    //    Before: L20: export const sameErr = ; / L21: export const ok21 = 21;
    //    Patch:  REPLACE 20 (-sameErr / +ok20), REPLACE 21 (-ok21 / +sameErr)
    const beforeAdj = buildLines({ 20: "export const sameErr = ;", 21: "export const ok21 = 21;" });
    const afterAdj = buildLines({ 20: "export const ok20 = 20;", 21: "export const sameErr = ;" });
    const gateAdj = await validateLandedSyntax({
      path: "adjacent-swap.ts",
      before: beforeAdj,
      after: afterAdj,
      mode: "gate",
    });
    assert.equal(gateAdj?.status, "worsened", "adjacent L20 fix must never absorb newly authored broken L21");
    assert.ok(gateAdj.attributable?.some(d => d.line === 21), JSON.stringify(gateAdj?.attributable));

    // End-to-end applyPatch refuses atomically and isolates Hunk #2 (REPLACE 21); ALLOW SYNTAX still overrides.
    const adjPath = join(cwd, "adjacent-swap.ts");
    await writeFile(adjPath, beforeAdj, "utf8");
    const adjTag = computeTag(beforeAdj);
    const adjPatch = [
      `[adjacent-swap.ts#${adjTag}]`,
      "REPLACE 20:",
      "-export const sameErr = ;",
      "+export const ok20 = 20;",
      "REPLACE 21:",
      "-export const ok21 = 21;",
      "+export const sameErr = ;",
    ].join("\n");
    const adjRefused = await applyPatch({ cwd, patch: adjPatch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(adjRefused.details.status, "error", adjRefused.text);
    assert.match(adjRefused.text, /syntax_regression_refused/);
    assert.match(adjRefused.text, /Culprit hunk\(s\): #2 \(REPLACE 21/, adjRefused.text);
    assert.equal(await readFile(adjPath, "utf8"), beforeAdj, "disk must stay untouched on refusal");

    const adjAllowed = await applyPatch({
      cwd,
      patch: adjPatch.replace(`[adjacent-swap.ts#${adjTag}]`, `[adjacent-swap.ts#${adjTag}]\nALLOW SYNTAX`),
      computeImpactHint: async () => undefined,
      isLspWarm: () => false,
    });
    assert.equal(adjAllowed.details.status, "success", adjAllowed.text);
    assert.equal(await readFile(adjPath, "utf8"), afterAdj);

    // 2. Reverse adjacent direction (break L20 / fix L21), 2-line gap (fix L20 / break L22),
    //    and same-hunk newly authored MISSING `)` line must all be refused!
    const revGate = await validateLandedSyntax({
      path: "reverse-swap.ts",
      before: buildLines({ 20: "export const ok20 = 20;", 21: "export const sameErr = ;" }),
      after: buildLines({ 20: "export const sameErr = ;", 21: "export const ok21 = 21;" }),
      mode: "gate",
    });
    assert.equal(revGate?.status, "worsened", "reverse L21 fix must never absorb newly authored broken L20");
    assert.ok(revGate.attributable?.some(d => d.line === 20), JSON.stringify(revGate?.attributable));

    const gap2Gate = await validateLandedSyntax({
      path: "gap2-err.ts",
      before: buildLines({ 20: "export const sameErr = ;", 22: "export const ok22 = 22;" }),
      after: buildLines({ 20: "export const ok20 = 20;", 22: "export const sameErr = ;" }),
      mode: "gate",
    });
    assert.equal(gap2Gate?.status, "worsened", "2-line gap fix at L20 must never absorb newly authored broken L22");
    assert.ok(gap2Gate.attributable?.some(d => d.line === 22), JSON.stringify(gap2Gate?.attributable));

    const missingGate = await validateLandedSyntax({
      path: "same-hunk-missing.ts",
      before: buildLines({ 20: "export const a = (1;", 21: "export const b = 2;" }),
      after: buildLines({ 20: "export const a = 1;", 21: "export const b = (2;" }),
      mode: "gate",
    });
    assert.equal(missingGate?.status, "worsened", "same-hunk MISSING ) on newly authored L21 must not be absorbed by fixed L20");
    assert.ok(missingGate.attributable?.some(d => d.line === 21), JSON.stringify(missingGate?.attributable));

    // 3. Control test: editing L5 cleanly in a file that STILL has an untouched pre-existing
    //    syntax error at L400 continues to succeed (both in-place and line-shifted)!
    const beforeControl = buildLines({ 5: "export const ok5 = 5;", 400: "export const untouched400 = ;" });
    const controlPath = join(cwd, "control-l5-l400.ts");
    await writeFile(controlPath, beforeControl, "utf8");
    const controlTag = computeTag(beforeControl);

    const controlRes1 = await applyPatch({
      cwd,
      patch: `[control-l5-l400.ts#${controlTag}]\nREPLACE 5:\n-export const ok5 = 5;\n+export const ok5 = 500;`,
      computeImpactHint: async () => undefined,
      isLspWarm: () => false,
    });
    assert.equal(controlRes1.details.status, "success", controlRes1.text);
    const afterControl1 = await readFile(controlPath, "utf8");
    assert.match(afterControl1, /export const ok5 = 500;/);
    assert.match(afterControl1, /export const untouched400 = ;/);

    // Also verify expanding L5 (shifting untouched L400 -> L402) still succeeds cleanly!
    const controlTag2 = computeTag(afterControl1);
    const controlRes2 = await applyPatch({
      cwd,
      patch: `[control-l5-l400.ts#${controlTag2}]\nREPLACE 5:\n+export const ok5a = 501;\n+export const ok5b = 502;\n+export const ok5c = 503;`,
      computeImpactHint: async () => undefined,
      isLspWarm: () => false,
    });
    assert.equal(controlRes2.details.status, "success", controlRes2.text);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("(e) -OLD/+NEW rows under REPLACE N..M: act as verified stale-content assertions while lone -OLD still refuses", async () => {
  const cwd = await makeTempDir("wave-a2-minus-assert-");
  try {
    const filePath = join(cwd, "sample.tsx");
    const before = [
      "export function Greeting() {",
      "  const label = 'hello';",
      "  const tone = 'warm';",
      "  return <div>{label} ({tone})</div>;",
      "}",
      "",
    ].join("\n");
    await writeFile(filePath, before, "utf8");
    const tag = computeTag(before);

    // 1. Matching -OLD rows (whitespace-trimmed!) paired with +NEW rows succeed cleanly.
    const matchingPatch = [
      `[sample.tsx#${tag}]`,
      "REPLACE 2..3:",
      "-const label = 'hello';",
      "-  const tone = 'warm';",
      "+  const label = 'hi';",
      "+  const tone = 'bright';",
    ].join("\n");
    const parsed = parsePatch(matchingPatch);
    assert.deepEqual(parsed.sections[0].hunks[0].expectedOldLines, ["const label = 'hello';", "  const tone = 'warm';"]);
    assert.deepEqual(parsed.sections[0].hunks[0].body, ["  const label = 'hi';", "  const tone = 'bright';"]);

    const okRes = await applyPatch({ cwd, patch: matchingPatch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(okRes.details.status, "success", okRes.text);
    const updated = await readFile(filePath, "utf8");
    assert.match(updated, /const label = 'hi';\n  const tone = 'bright';/);

    // 2. Mismatched -OLD rows fail crisply with stale_content_assertion + current lines N..M + #HASH.
    const newTag = computeTag(updated);
    const mismatchPatch = [
      `[sample.tsx#${newTag}]`,
      "REPLACE 2..3:",
      "-  const label = 'WRONG_OLD_TEXT';",
      "-  const tone = 'bright';",
      "+  const label = 'never';",
      "+  const tone = 'never';",
    ].join("\n");
    const badRes = await applyPatch({ cwd, patch: mismatchPatch, computeImpactHint: async () => undefined, isLspWarm: () => false });
    assert.equal(badRes.details.status, "error");
    assert.match(badRes.text, /stale_content_assertion/, badRes.text);
    assert.match(badRes.text, new RegExp(`\\[sample\\.tsx#${newTag}\\]`), badRes.text);
    assert.match(badRes.text, /2:  const label = 'hi';/, badRes.text);
    assert.equal(await readFile(filePath, "utf8"), updated, "disk must remain untouched on assertion mismatch");

    // 3. Lone -OLD row without any +NEW row still rejects with the canonical '-' error.
    const loneMinus = await applyPatch({
      cwd,
      patch: `[sample.tsx#${newTag}]\nREPLACE 2:\n-  const label = 'hi';`,
      computeImpactHint: async () => undefined,
      isLspWarm: () => false,
    });
    assert.equal(loneMinus.details.status, "error");
    assert.match(loneMinus.text, /'-' rows are not valid/);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("(f) edit({ cwd, input }) resolves relative paths against resolve(ctx.cwd, cwd) and un-dogmatized guidance presents co-primary modes", async () => {
  const root = await makeTempDir("wave-a2-cwd-");
  try {
    const subDir = join(root, "packages", "web");
    await mkdir(join(subDir, "src"), { recursive: true });
    const targetFile = join(subDir, "src", "App.tsx");
    const before = "export function App() {\n  return <div>hello</div>;\n}\n";
    await writeFile(targetFile, before, "utf8");
    const tag = computeTag(before);

    const pi = makeFakePi();
    registerEditTool(pi);
    const editTool = pi.tools.get("edit");
    assert.ok(editTool);

    // Check schema & un-dogmatized guidance
    assert.ok("cwd" in editParams.properties, "editParams must expose optional cwd");
    assert.doesNotMatch(editParams.properties.input.description, /ALWAYS prefer REPLACE N\.\.M:|strictly as a fallback/i);
    assert.doesNotMatch(editTool.description, /strictly as fallback|50% fewer output tokens/i);
    const guidelines = (editTool.promptGuidelines ?? []).join("\n");
    assert.doesNotMatch(guidelines, /ALWAYS prefer REPLACE N\.\.M:|strictly as a fallback/i);
    assert.match(guidelines, /REPLACE BLOCK AT N:.*REPLACE SYMBOL/);
    assert.match(guidelines, /REPLACE MATCH:.*co-primary.*JSX\/TSX\/HTML/i);

    // Execute with relative cwd + relative [src/App.tsx#HASH] + verify running in effectiveCwd
    const res = await editTool.execute(
      "call-cwd-1",
      {
        cwd: "packages/web",
        input: `[src/App.tsx#${tag}]\nREPLACE MATCH:\n-  return <div>hello</div>;\n+  return <div>world</div>;`,
        verify: "node -e \"const fs = require('fs'); if (!fs.existsSync('src/App.tsx')) process.exit(2);\"",
      },
      undefined,
      undefined,
      { cwd: root },
    );
    assert.equal(res.isError, false, res.content[0].text);
    assert.match(res.content[0].text, /Verify \(.*\): ok \(exit 0\)/);
    assert.equal(await readFile(targetFile, "utf8"), "export function App() {\n  return <div>world</div>;\n}\n");

    // Non-existent cwd fails cleanly with validation error
    const badCwd = await editTool.execute(
      "call-cwd-2",
      { cwd: "does-not-exist", input: `[src/App.tsx#${tag}]\nREPLACE 1:\n+x` },
      undefined,
      undefined,
      { cwd: root },
    );
    assert.equal(badCwd.structuredContent?.ok, false);
    assert.match(badCwd.content[0].text, /does not exist|not a directory/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("(g) replay-failed-edits.mjs skips gracefully when sessions root is absent in CI", async () => {
  const report = await runReplay({ sessionsRoot: join(tmpdir(), "nonexistent-wave-a2-sessions-dir") });
  assert.equal(report.skipped, true);
  assert.equal(report.withheldAfter, 0);
});
