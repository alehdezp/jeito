import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildMonolithOutOfRangeCalleesFooter } from "../src/core/connected-slice.ts";
import { registerFindTool } from "../src/tools/find.ts";

test("1. find visibility:'all' rescues project-visible matches when unfiltered walk hits candidate_cap with 0 hits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exp006-find-"));
  try {
    writeFileSync(join(dir, "package.json"), "{}\n", "utf8");
    const calls = [];
    let findTool;
    const pi = {
      registerTool(def) {
        findTool = def;
      },
    };
    registerFindTool(pi, {
      callNative: async (req) => {
        calls.push(req);
        if (req.args.visibility === "all") {
          return {
            text: "# Files (0) — partial (candidate_cap)",
            structured: {
              schemaVersion: 1,
              operation: "pi_nav_files",
              data: { entries: [] },
              completeness: { returned: 0, complete: false, reason: "candidate_cap" },
              diagnostics: [],
            },
          };
        }
        return {
          text: "# Files (2) — complete\ndocs/FOUNDER-VISION.md\ndocs/FRESH-SESSION.md",
          structured: {
            schemaVersion: 1,
            operation: "pi_nav_files",
            data: { entries: [{ path: "docs/FOUNDER-VISION.md" }, { path: "docs/FRESH-SESSION.md" }] },
            completeness: { returned: 2, complete: true },
            diagnostics: [],
          },
        };
      },
    });
    const res = await findTool.execute(
      "tc-1",
      { patterns: ["*FOUNDER-VISION*", "*FRESH-SESSION*"], visibility: "all" },
      undefined,
      undefined,
      { cwd: dir },
    );
    const text = res.content[0].text;
    assert.equal(calls.length, 2);
    assert.equal(calls[0].args.visibility, "all");
    assert.equal(calls[1].args.visibility, "project");
    assert.match(text, /docs\/FOUNDER-VISION\.md/);
    assert.match(text, /hit candidate_cap inside ignored dependency trees; showing 2 project-visible match/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. buildMonolithOutOfRangeCalleesFooter stays silent on <800L files and surfaces out-of-range same-file callees on >=800L monoliths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exp006-mono-"));
  try {
    const smallFile = join(dir, "small.ts");
    writeFileSync(
      smallFile,
      [
        "function closeDb() { return true; }",
        "export function run() { return closeDb(); }",
      ].join("\n") + "\n",
      "utf8",
    );
    const silentSmall = await buildMonolithOutOfRangeCalleesFooter({
      canonicalPath: smallFile,
      intervals: [{ start: 2, end: 2 }],
    });
    assert.equal(silentSmall, undefined);

    const monoLines = [
      "function closeDb() {",
      "  return 'closed';",
      "}",
    ];
    for (let i = 4; i <= 820; i++) monoLines.push(`const pad_${i} = ${i};`);
    monoLines.push("function outputResults(rows: string[]) {");
    monoLines.push("  return rows.join(',');");
    monoLines.push("}");
    for (let i = 824; i <= 850; i++) monoLines.push(`const pad2_${i} = ${i};`);
    monoLines.push("export async function runCliQuery() {");
    monoLines.push("  closeDb();");
    monoLines.push("  return outputResults(['a']);");
    monoLines.push("}");
    const monoFile = join(dir, "monolith.ts");
    writeFileSync(monoFile, monoLines.join("\n") + "\n", "utf8");

    const footer = await buildMonolithOutOfRangeCalleesFooter({
      canonicalPath: monoFile,
      intervals: [{ start: 851, end: 854 }],
    });
    assert.ok(footer, "expected Silent-Until-Anomaly footer on monolith slice with out-of-range callees");
    assert.match(footer, /\[Same-file callees outside range\]/);
    assert.match(footer, /closeDb \(:1\.\.3\)/);
    assert.match(footer, /outputResults \(:821\.\.823\)/);

    const silentCleanSlice = await buildMonolithOutOfRangeCalleesFooter({
      canonicalPath: monoFile,
      intervals: [{ start: 10, end: 25 }],
    });
    assert.equal(silentCleanSlice, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
