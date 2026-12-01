import assert from "node:assert/strict";
import { readdirSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  DENSITIES,
  DENSITY_BUDGETS,
  EXPECTED_TOOLS,
  ROLE_CODES,
  ROLE_THEME,
  SCENARIOS,
  TOOL_CASES,
  createCatalogCard,
  renderCatalogCase,
  scenarioAvailable,
  setDensity,
} from "./jeito-ui-catalog.mjs";

const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const stripAnsi = value => String(value ?? "").replace(ANSI_RE, "");
const sorted = values => [...values].sort((left, right) => left.localeCompare(right));

test("persistent cards reuse a frame and refresh on width, density and invalidation", () => {
  for (const item of TOOL_CASES) for (const scenario of SCENARIOS) {
    if (!scenarioAvailable(item, scenario)) continue;
    setDensity("condensed");
    const card = createCatalogCard(item, scenario, 88, ROLE_THEME);
    // Result construction can preformat content for the initial density/width.
    // Compare identical component lifetimes, with the reference cache cleared each frame.
    const reference = createCatalogCard(item, scenario, 88, ROLE_THEME);
    const initial = card.render(88);
    assert.equal(card.render(88), initial, `${item.tool}/${scenario}: unchanged frame must be reused`);
    for (const width of [56, 120, 88]) for (const density of DENSITIES) {
      setDensity(density);
      const lines = card.render(width);
      reference.invalidate();
      assert.deepEqual(lines, reference.render(width), `${item.tool}: stale width or density`);
      assert.equal(card.render(width), lines);
      card.invalidate();
      const refreshed = card.render(width);
      assert.notEqual(refreshed, lines, `${item.tool}: invalidate must discard the frame`);
      assert.deepEqual(refreshed, lines);
    }
  }
});

test("persistent cards follow streamed results, call refreshes and theme refreshes", () => {
  for (const item of TOOL_CASES.filter(item => !item.direct)) {
    setDensity("normal");
    const context = { width: 88, cwd: "/workspace/demo", state: {} };
    const card = item.call(item.args, ROLE_THEME, context);
    const pending = card.render(88);
    item.result(item.success, { expanded: false, width: 88 }, ROLE_THEME, context);
    assert.notDeepEqual(card.render(88), pending, `${item.tool}: result must replace pending output`);
    // A child may be updated independently of the persistent call container.
    card.block.setText("A new streamed result");
    assert.match(stripAnsi(card.render(88).join("\n")), /A new streamed result/);
    const replacement = { content: [{ type: "text", text: "A replacement result" }] };
    item.result(replacement, { expanded: false, width: 88 }, ROLE_THEME, context);
    const freshContext = { ...context, state: {} };
    const fresh = item.call(item.args, ROLE_THEME, freshContext);
    item.result(replacement, { expanded: false, width: 88 }, ROLE_THEME, freshContext);
    assert.deepEqual(card.render(88), fresh.render(88), `${item.tool}: replacement must match a fresh card`);

    let color = "\x1b[31m";
    const theme = { fg: (_role, text) => `${color}${text}\x1b[0m`, bold: text => text };
    for (const nextColor of ["\x1b[31m", "\x1b[32m"]) {
      color = nextColor;
      // Pi refreshes renderCall/renderResult after invalidating the tool component.
      card.invalidate();
      assert.equal(item.call({ ...item.args, query: "changed query", command: "changed command", request: "changed request" }, theme, context), card);
      item.result(item.success, { expanded: false, width: 88 }, theme, context);
      const freshThemeContext = { ...context, state: {} };
      const expected = item.call({ ...item.args, query: "changed query", command: "changed command", request: "changed request" }, theme, freshThemeContext);
      item.result(item.success, { expanded: false, width: 88 }, theme, freshThemeContext);
      assert.deepEqual(card.render(88), expected.render(88), `${item.tool}: theme/call refresh must match a fresh card`);
    }
  }
});

test("result stubs keep their own card after another result is rendered", () => {
  setDensity("condensed");
  for (const tool of ["bash", "tools", "web_search"]) {
    const item = TOOL_CASES.find(item => item.tool === tool);
    const context = { width: 88, state: {} };
    item.call(item.args, ROLE_THEME, context);
    const stub = item.result(item.success, { expanded: false }, ROLE_THEME, context);
    item.result(item.success, { expanded: false }, ROLE_THEME, {});
    assert.equal(stub.wantsLeadingSpacer(), true, `${tool}: stub cannot follow the global result pointer`);
    setDensity("ultra");
    assert.equal(stub.wantsLeadingSpacer(), false);
    setDensity("condensed");
  }
});

test("grep fallback retains evidence when a completed card changes density", () => {
  const item = TOOL_CASES.find(item => item.tool === "grep");
  setDensity("condensed");
  const context = { state: {} };
  const card = item.call(item.args, ROLE_THEME, context);
  item.result({ content: [{ type: "text", text: "Fallback evidence must remain available" }] }, {}, ROLE_THEME, context);
  for (const density of DENSITIES) {
    setDensity(density);
    const output = stripAnsi(card.render(88).join("\n"));
    if (density === "ultra") assert.doesNotMatch(output, /Fallback evidence/);
    else assert.match(output, /Fallback evidence must remain available/);
  }
});

test("standalone text and density blocks invalidate their own cached output", () => {
  setDensity("normal");
  for (const item of TOOL_CASES.filter(item => !item.direct)) {
    for (const component of [item.call(item.args, ROLE_THEME, {}), item.result(item.success, { expanded: false }, ROLE_THEME, {})]) {
      for (const width of [undefined, 56, 88]) {
        const initial = component.render(width);
        assert.equal(component.render(width), initial, `${item.tool}: standalone cache miss`);
        component.setText("Replacement text");
        const changed = component.render(width);
        assert.match(stripAnsi(changed.join("\n")), /Replacement text/);
        component.invalidate();
        assert.deepEqual(component.render(width), changed);
      }
    }
    const card = createCatalogCard(item, "success", 88, ROLE_THEME);
    assert.doesNotThrow(() => card.render(undefined), `${item.tool}: retain the omitted-width fallback`);
  }
});

function registrationSources() {
  const files = [];
  for (const directory of ["extensions/codeweave-pi/src/tools", "extensions/websift/src/tools"]) {
    for (const name of readdirSync(directory)) if (name.endsWith(".ts")) {
      const path = join(directory, name);
      const source = readFileSync(path, "utf8");
      if (source.includes("renderCall:")) files.push(source);
    }
  }
  files.push(readFileSync("extensions/shell/index.ts", "utf8"));
  files.push(readFileSync("extensions/tooltap/extensions/index.ts", "utf8"));
  return files;
}

function registeredRenderedTools() {
  const names = new Set(["tools"]); // tooltap registers the CONTROL_NAME constant rather than a string literal.
  for (const source of registrationSources()) {
    for (const match of source.matchAll(/registerTool(?:<[^>]+>)?\s*\(\s*\{[\s\S]*?\bname:\s*["'`]([^"'`]+)["'`]/g)) {
      if (match[1] !== "__jeito_rt") names.add(match[1]);
    }
    if (/registerEntryRenderer\?\.\("job-done"|registerEntryRenderer\("job-done"/.test(source)) names.add("job-done");
  }
  return names;
}

function catalogDataSnapshot() {
  return JSON.stringify(TOOL_CASES.map(item => ({ tool: item.tool, args: item.args, success: item.success, failure: item.failure, scenarios: item.scenarios })));
}

test("visual gallery inventory covers every registered jeito renderer", () => {
  const catalogTools = TOOL_CASES.map(item => item.tool);
  assert.equal(new Set(catalogTools).size, catalogTools.length, "each rendered tool needs one gallery owner");
  assert.deepEqual(sorted(catalogTools), sorted(EXPECTED_TOOLS));
  assert.deepEqual(sorted(registeredRenderedTools()), sorted(EXPECTED_TOOLS));
});

test("every available scenario obeys semantic visual contracts at narrow, normal and wide widths", () => {
  const before = catalogDataSnapshot();
  for (const width of [56, 88, 120]) {
    for (const item of TOOL_CASES) {
      for (const scenario of SCENARIOS) {
        if (!scenarioAvailable(item, scenario)) continue;
        for (const density of DENSITIES) {
          const label = `${item.tool}/${scenario}/${density}/${width}`;
          const lines = renderCatalogCase(item, scenario, density, width, ROLE_THEME);
          assert.ok(Array.isArray(lines) && lines.length > 0, `${label}: renderer must return visible lines`);
          assert.ok(lines.length <= DENSITY_BUDGETS[density], `${label}: ${lines.length} lines exceeds the ${DENSITY_BUDGETS[density]}-line density budget`);
          for (const line of lines) {
            assert.notEqual(stripAnsi(line).trim(), "", `${label}: blank UI rows waste vertical space`);
            assert.ok(visibleWidth(line) <= width, `${label}: ${visibleWidth(line)} columns exceeds width ${width}`);
          }

          const plain = stripAnsi(lines.join("\n"));
          const styled = lines.join("\n");
          if (density === "ultra") {
            assert.equal(lines.length, 1, `${label}: ultra is exactly one line`);
            assert.match(plain, /^[✓✗⚠…◐]/u, `${label}: status must lead the scan order`);
            assert.doesNotMatch(plain, /[╭│╰]/u, `${label}: ultra must not retain a frame fragment`);
            assert.ok(styled.includes(ROLE_CODES.toolTitle), `${label}: tool identity needs the tool-title color role`);
            assert.ok(styled.includes(ROLE_CODES.accent), `${label}: target/detail needs the accent color role`);
            const expectedStatus = scenario === "pending" ? ROLE_CODES.warning : scenario === "failure" ? ROLE_CODES.error : undefined;
            if (expectedStatus) assert.ok(styled.includes(expectedStatus), `${label}: scenario status needs its semantic color role`);
            else assert.ok([ROLE_CODES.success, ROLE_CODES.warning, ROLE_CODES.error].some(code => styled.includes(code)), `${label}: completed status needs a semantic color role`);
            if (scenario !== "pending") assert.ok(styled.includes(ROLE_CODES.muted), `${label}: metrics need a quieter color role than tool identity`);
            if (width === 56 && scenario === "success" && ["read", "edit", "write"].includes(item.tool)) {
              assert.match(plain, /hash [0-9A-F]{8}/u, `${label}: mutation authority outranks lower-value metrics at narrow width`);
            }
          } else {
            assert.match(stripAnsi(lines[0]), /^╭──/u, `${label}: framed modes need one header`);
            assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `${label}: framed modes need one footer`);
            const bodyRows = lines.slice(1, -1);
            for (const line of bodyRows) assert.match(stripAnsi(line), /^│/u, `${label}: body rows must stay attached to the frame`);

            const omissionRows = bodyRows.filter(line => /(?:UI truncated|(?:^|\s)…\s*\d*\s*[^\n·]{0,60}?\bhidden\b)/u.test(stripAnsi(line)));
            // Final fleet contract (P3c): every first-party framed renderer is
            // footer-only — truncation lives in the footer, never a body row.
            // No pending rollout exceptions remain.
            assert.equal(omissionRows.length, 0, `${label}: first-party framed renderers keep truncation in the footer, never a body row`);
            if (item.family === "shell") {
              const chromeRole = scenario === "pending" ? ROLE_CODES.warning : scenario === "failure" ? ROLE_CODES.error : ROLE_CODES.success;
              assert.ok(lines[0].includes(chromeRole), `${label}: shell top chrome must follow status`);
              assert.ok(lines.at(-1).includes(chromeRole), `${label}: shell footer chrome must follow status`);
            }
          }
        }
      }
    }
  }
  assert.equal(catalogDataSnapshot(), before, "TUI rendering must not mutate model-visible fixtures or call arguments");
});

test("pending calls and call-result joins cannot leave disconnected card fragments", () => {
  for (const item of TOOL_CASES.filter(item => !item.direct)) {
    for (const density of ["condensed", "normal", "extended"]) {
      const lines = renderCatalogCase(item, "pending", density, 88, ROLE_THEME);
      if (item.tool === "bash" && item.args.command) {
        // Supplied command source is now part of the pending card, before
        // output exists; it must remain inside ONE bounded frame.
        assert.ok(lines.length >= 4 && lines.length <= DENSITY_BUDGETS[density]);
        assert.match(stripAnsi(lines.join("\n")), /Command/u);
        assert.match(stripAnsi(lines.join("\n")), /npm test/u);
        assert.equal(lines.filter(line => /^╭──/u.test(stripAnsi(line))).length, 1);
        assert.equal(lines.filter(line => /^╰──/u.test(stripAnsi(line))).length, 1);
        for (const row of lines.slice(1, -1)) assert.match(stripAnsi(row), /^│/u);
      } else assert.equal(lines.length, 2, `${item.tool}/${density}: a source-less pending call stays one quiet header/footer card`);
    }
  }

  for (const tool of ["read", "bash", "tools", "web_search", "context7"]) {
    const item = TOOL_CASES.find(candidate => candidate.tool === tool);
    setDensity("condensed");
    const context = { width: 88, cwd: "/workspace/demo", state: {} };
    const card = item.call(item.args, ROLE_THEME, context);
    const resultStub = item.result(item.success, { expanded: false, width: 88 }, ROLE_THEME, context);
    assert.deepEqual(resultStub.render(88), [], `${tool}: result renderer must not append a second card`);
    const joined = card.render(88);
    assert.match(stripAnsi(joined[0]), /^╭──/u);
    assert.match(stripAnsi(joined.at(-1)), /^╰──/u);
  }
});

test("overflow reveals progressively more evidence instead of preserving arbitrary output strings", () => {
  for (const tool of ["read", "bash", "tools", "web_search", "job-done", "edit", "write"]) {
    const item = TOOL_CASES.find(candidate => candidate.tool === tool);
    const counts = Object.fromEntries(DENSITIES.map(density => [density, renderCatalogCase(item, "overflow", density, 88, ROLE_THEME).length]));
    assert.equal(counts.ultra, 1, `${tool}: ultra stays one line`);
    assert.equal(counts.condensed, 8, `${tool}: an overflowing condensed card should use its useful eight-line budget`);
    assert.ok(counts.normal > counts.condensed, `${tool}: normal should reveal more than condensed`);
    assert.ok(counts.extended > counts.normal, `${tool}: extended should reveal more than normal`);
  }
});

test("completed automatic jobs never collapse into the orphaned failed header", () => {
  const item = TOOL_CASES.find(candidate => candidate.tool === "job-done");
  const ultra = renderCatalogCase(item, "failure", "ultra", 180, ROLE_THEME);
  assert.equal(ultra.length, 1);
  assert.match(stripAnsi(ultra[0]), /^✗ jobs job-7 · failed · exit 1/u);

  const condensed = renderCatalogCase(item, "failure", "condensed", 180, ROLE_THEME);
  assert.ok(condensed.length > 2, "failed completion needs diagnostics, not only a title line");
  assert.doesNotMatch(stripAnsi(condensed[0]), /job-7 failed/u, "status belongs in the footer/ultra metric, not duplicated in the header");
  assert.match(stripAnsi(condensed.join("\n")), /Inspect: jobs\(\{ id: "job-7", delta: true \}\)/u);
  assert.match(stripAnsi(condensed.at(-1)), /^╰── ✗ job-7 failed · exit 1/u);
  assert.doesNotMatch(stripAnsi(condensed.join("\n")), /no action required/iu, "successful or failed completion should show evidence, not filler");
});


// --- P2: mutation cards on actual registered outcomes ------------------------
const mutationFixture = name => JSON.parse(readFileSync(new URL(`./fixtures/mutation-results/${name}.json`, import.meta.url), "utf8"));
const mutationItem = tool => TOOL_CASES.find(item => item.tool === tool);
function renderMutationFixture(tool, name, density, width) {
  setDensity(density);
  const item = mutationItem(tool);
  const context = { width, cwd: "/workspace/demo", state: {} };
  const callArgs = tool === "edit" ? { input: "[x.txt#12345678]\nREPLACE 1:\n+y" } : { path: "x.txt", content: "" };
  item.call(callArgs, ROLE_THEME, context);
  item.result(mutationFixture(name), { expanded: false, width }, ROLE_THEME, { ...context, isError: false });
  return context.state.card.render(width);
}
const bodyRows = lines => lines.slice(1, -1).map(stripAnsi);

test("registered mutation cards keep visible evidence nested across densities at every width", () => {
  const cases = [["edit", "edit-success"], ["edit", "edit-overflow"], ["edit", "edit-tiny-large"], ["write", "write-success"], ["write", "write-overflow"], ["write", "write-readme"]];
  for (const [tool, name] of cases) for (const width of [56, 88, 120]) {
    let previous;
    for (const density of ["condensed", "normal", "extended"]) {
      const lines = renderMutationFixture(tool, name, density, width);
      assert.ok(lines.length <= DENSITY_BUDGETS[density], `${name}/${density}/${width}: ${lines.length} lines over budget`);
      assert.match(stripAnsi(lines[0]), /^╭──/u, `${name}/${density}/${width}: framed header`);
      assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `${name}/${density}/${width}: framed footer`);
      const current = new Set(bodyRows(lines));
      if (previous) for (const row of previous) {
        assert.ok(current.has(row), `${name}/${density}/${width}: wider density must retain "${row}"`);
      }
      previous = current;
    }
  }
});

test("one mounted mutation card cycles density and width without re-invoking the result hook; invalidation refreshes separately", () => {
  setDensity("condensed");
  const item = mutationItem("edit");
  const context = { width: 88, cwd: "/workspace/demo", state: {} };
  const card = item.call(item.args, ROLE_THEME, context);
  let resultCalls = 0;
  const stub = (() => { resultCalls++; return item.result(mutationFixture("edit-success"), { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: false }); })();
  assert.equal(resultCalls, 1, "the bound result hook runs once");
  assert.deepEqual(stub.render(88), [], "the result side keeps its zero-line stub");
  for (const density of DENSITIES) for (const width of [56, 88, 120]) {
    setDensity(density);
    const lines = card.render(width);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `${density}/${width}: budget`);
    assert.equal(card.render(width), lines, `${density}/${width}: unchanged frame must be reused from cache`);
  }
  assert.equal(resultCalls, 1, "cycling densities and widths must not re-run renderResult");
  // Invalidation is a separate path from density/width cycling.
  setDensity("condensed");
  const before = card.render(88);
  const revision = card.revision;
  card.refreshCall("edit refreshed", "session.ts", ROLE_THEME, 88);
  assert.ok(card.revision > revision, "refreshCall must invalidate the mounted frame");
  const refreshed = card.render(88);
  assert.match(stripAnsi(refreshed[0]), /edit refreshed/u, "refreshed title reaches the frame");
  assert.notDeepEqual(refreshed, before, "a refreshed title re-renders");
  assert.equal(card.render(88), refreshed, "the refreshed frame is cached again until the next invalidation");
});

test("mutation footer units count the whole outcome; failures and unconfirmed survive narrow widths", () => {
  // edit-success may hide file 2's rows at condensed/56 — units still count both files.
  const two = stripAnsi(renderMutationFixture("edit", "edit-success", "condensed", 56).at(-1));
  assert.match(two, /edited 2\/2 files/u, two);
  assert.match(two, /hash [0-9A-F]{8} \+1 more/u, two);
  // Failure: counts first, and never fabricated ±counts from missing comparison.
  const fail = stripAnsi(renderMutationFixture("edit", "edit-failure", "condensed", 88).at(-1));
  assert.match(fail, /^╰── ✗/u, fail);
  assert.match(fail, /edit failed/u, fail);
  assert.match(fail, /1 file failed/u, fail);
  assert.doesNotMatch(fail, /\+\d+ -\d+/u, fail);
  const failUltra = stripAnsi(renderMutationFixture("edit", "edit-failure", "ultra", 56)[0]);
  assert.match(failUltra, /^✗/u, failUltra);
  assert.match(failUltra, /failed/u, failUltra);
  // Authority unconfirmed is preserved separately, including at ultra narrow.
  const unUltra = stripAnsi(renderMutationFixture("write", "write-unconfirmed", "ultra", 56)[0]);
  assert.match(unUltra, /unconfirmed/u, unUltra);
  const un = stripAnsi(renderMutationFixture("write", "write-unconfirmed", "condensed", 56).at(-1));
  assert.match(un, /rows unconfirmed/u, un);
});

test("condensed prioritizes requested rows without unchanged surround; wider densities add retained evidence", () => {
  // Tiny edit in a large file: the written row at condensed, context only later.
  const tiny = bodyRows(renderMutationFixture("edit", "edit-tiny-large", "condensed", 88));
  assert.ok(tiny.some(row => /\+ 1:row 1 CHANGED/u.test(row)), tiny.join("\n"));
  assert.ok(tiny.every(row => !/row 2 padding/u.test(row)), `condensed must not surround with unchanged context:\n${tiny.join("\n")}`);
  const tinyNormal = bodyRows(renderMutationFixture("edit", "edit-tiny-large", "normal", 88));
  assert.ok(tinyNormal.some(row => /row 2 padding/u.test(row)), "normal adds retained context");
  // Three requested written rows behind managed metadata.
  const notes = bodyRows(renderMutationFixture("write", "write-success", "condensed", 88));
  for (const written of ["+ 5:one", "+ 6:two", "+ 7:three"]) assert.ok(notes.some(row => row.includes(written)), `condensed needs ${written}:\n${notes.join("\n")}`);
  // README wrapper rows are managed metadata, distinct from the written body.
  const readme = bodyRows(renderMutationFixture("write", "write-readme", "condensed", 88));
  assert.ok(readme.some(row => /~ 1:<!--/u.test(row)), `wrapper row is managed metadata:\n${readme.join("\n")}`);
  // Deletion-only: removed rows under a (deleted) identity.
  const deletion = bodyRows(renderMutationFixture("edit", "edit-delete", "condensed", 88));
  assert.ok(deletion.some(row => /\(deleted\)/u.test(row)), deletion.join("\n"));
  assert.ok(deletion.some(row => /- 1:delete me/u.test(row)), deletion.join("\n"));
  // Duplicate occurrence: the written pin names the operated final row.
  const duplicate = bodyRows(renderMutationFixture("edit", "edit-success", "condensed", 56)).join("\n");
  assert.match(duplicate, /5:same-changed/u, duplicate);
  // Byte-only and unchanged outcomes stay explicit in the footer.
  const byte = stripAnsi(renderMutationFixture("write", "write-byte-only", "condensed", 88).at(-1));
  assert.match(byte, /\+0 -0 lines \(byte-only\)/u, byte);
  const unchanged = stripAnsi(renderMutationFixture("write", "write-unchanged", "condensed", 88).at(-1));
  assert.match(unchanged, /unchanged/u, unchanged);
  assert.doesNotMatch(unchanged, /byte-only/u, unchanged);
});

test("actual producer outcomes keep truthful status and count units at every density and width", () => {
  // [tool, fixture, framed outcome, ultra marker, critical count asserted EVERYWHERE, framed-only unit, suppress whole ±]
  const cases = [
    ["edit", "edit-noop", /unchanged/u, /unchanged/u, undefined, /\+0 -0 lines/u, false],
    ["write", "write-unchanged", /unchanged/u, /unchanged/u, undefined, undefined, false],
    ["edit", "edit-cancelled", /edit cancelled/u, /cancelled/u, /1 file cancelled/u, undefined, false],
    ["edit", "edit-rejected", /edited/u, /1 change rejected/u, /1 change rejected/u, undefined, false],
    ["edit", "edit-held", /edited/u, /1 change held/u, /1 change held/u, undefined, false],
    ["write", "write-final-unknown", /write unconfirmed/u, /1 file unconfirmed/u, /1 file unconfirmed/u, undefined, true],
    ["write", "write-mkdir-failed", /write failed/u, /1 file failed/u, /1 file failed/u, undefined, false],
    ["edit", "edit-mixed-unknown", /edited 1\/2 files/u, /1 file unconfirmed/u, /1 file unconfirmed/u, undefined, true],
    ["write", "write-empty", /created/u, /hash [0-9A-F]{8}/u, undefined, undefined, false],
    ["edit", "edit-failure", /edit failed/u, /failed/u, /1 file failed/u, undefined, false],
  ];
  for (const [tool, name, frameRe, ultraRe, criticalRe, framedOnlyRe, suppressTotals] of cases) {
    for (const width of [56, 88, 120]) {
      const ultra = renderMutationFixture(tool, name, "ultra", width).join("\n");
      assert.match(ultra, ultraRe, `${name}/ultra/${width}: ${ultra}`);
      if (criticalRe) assert.match(ultra, criticalRe, `${name}/ultra/${width}: critical count must survive the single line: ${ultra}`);
      for (const density of ["condensed", "normal", "extended"]) {
        const lines = renderMutationFixture(tool, name, density, width);
        const all = lines.join("\n");
        assert.match(all, frameRe, `${name}/${density}/${width}: ${all}`);
        if (criticalRe) assert.match(all, criticalRe, `${name}/${density}/${width}: critical count unit: ${all}`);
        if (framedOnlyRe) assert.match(all, framedOnlyRe, `${name}/${density}/${width}: explicit line unit: ${all}`);
        if (suppressTotals) assert.doesNotMatch(all, /\+\d+ -\d+ lines/u, `${name}/${density}/${width}: no whole ±totals from partial deltas: ${all}`);
      }
    }
  }
  // A failed outcome never fabricates ±counts from a missing comparison.
  for (const density of DENSITIES) {
    assert.doesNotMatch(renderMutationFixture("edit", "edit-failure", density, 88).join("\n"), /\+\d+ -\d+/u, `edit-failure/${density} must not show ±counts`);
  }
  // Same raw bytes landed is a real write: created, never relabelled unchanged.
  const empty = stripAnsi(renderMutationFixture("write", "write-empty", "condensed", 88).at(-1));
  assert.match(empty, /created/u, empty);
  assert.doesNotMatch(empty, /unchanged/u, `byte-identical landing must not read as unchanged: ${empty}`);
});

test("malformed schemaVersion1 details render a bounded unknown-data view instead of crashing", () => {
  const baseText = "Edit outcome";
  const receipt = mutationFixture("edit-success");
  const mutated = mutate => {
    const details = JSON.parse(JSON.stringify(receipt.details));
    mutate(details);
    return { content: receipt.content, details };
  };
  const cases = {
    nullFile: { content: [{ type: "text", text: baseText }], details: { schemaVersion: 1, files: [null] } },
    missingFiles: { content: [{ type: "text", text: baseText }], details: { schemaVersion: 1 } },
    missingFields: { content: [{ type: "text", text: baseText }], details: { schemaVersion: 1, files: [{}] } },
    nonArrayChanges: mutated(details => { details.files[0].changes = "not-an-array"; }),
    nonArraySpans: mutated(details => { details.files[1].metadata.spans = { start: 1 }; }),
    nonArrayGroups: mutated(details => { details.files[0].delta.groups = { newRows: ["x"] }; }),
    malformedGroupPrimitives: mutated(details => { details.files[0].delta.groups = [{ oldStart: "x", newStart: "y", oldRows: "no", newRows: [] }]; }),
    malformedRowPrimitives: mutated(details => { details.files[0].delta.writtenBasis = "operation/final-content"; details.files[0].delta.writtenRows = [{ line: {}, text: 42 }]; }),
    negativeCount: mutated(details => { details.files[0].delta.added = -1; }),
    fractionalCount: mutated(details => { details.files[0].delta.removed = 1.5; }),
  };
  for (const [name, result] of Object.entries(cases)) for (const width of [56, 88, 120]) for (const density of DENSITIES) {
    setDensity(density);
    const context = { width, cwd: "/workspace/demo", state: {} };
    mutationItem("edit").call({ input: "[probe.ts#AAAAAAAA]\nREPLACE 1:\n+x" }, ROLE_THEME, context);
    mutationItem("edit").result(result, { expanded: false, width }, ROLE_THEME, { ...context, isError: false });
    const lines = context.state.card.render(width);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `${name}/${density}/${width}: budget`);
    const all = lines.map(stripAnsi).join("\n");
    assert.match(all, /unknown data/u, `${name}/${density}/${width}: the unknown label must stay visible: ${all}`);
    if (density !== "ultra") {
      assert.match(stripAnsi(lines[0]), /^╭──/u, `${name}/${density}/${width}: framed header`);
      assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `${name}/${density}/${width}: framed footer`);
      assert.match(all, /Edit outcome/u, `${name}/${density}/${width}: actual outcome text is retained: ${all}`);
    }
    // Untrusted fields never contribute counts to a conservative view.
    assert.doesNotMatch(all, /\+\d+ -\d+/u, `${name}/${density}/${width}: no counts mixed from malformed fields`);
    assert.doesNotMatch(stripAnsi(lines.at(-1)), /[+-][\d.]/u, `${name}/${density}/${width}: footer must never render nonsense counts`);
  }
  // A well-formed DTO is unaffected by the boundary check.
  // A huge-but-well-formed span range must stay bounded: span membership is
  // evaluated against already-materialized net rows, never by iterating the
  // declared range.
  const hugeSpan = mutated(details => { details.files[0].metadata.spans = [{ kind: "frontmatter", start: 1, end: Number.MAX_SAFE_INTEGER }]; });
  setDensity("normal");
  const hugeContext = { width: 88, cwd: "/workspace/demo", state: {} };
  mutationItem("edit").call({ input: "[x.txt#12345678]\nREPLACE 1:\n+y" }, ROLE_THEME, hugeContext);
  // The result hook completing at all is the boundedness proof: span
  // membership never iterates the declared range.
  mutationItem("edit").result(hugeSpan, { expanded: false, width: 88 }, ROLE_THEME, { ...hugeContext, isError: false });
  const hugeLines = hugeContext.state.card.render(88).map(stripAnsi);
  assert.ok(hugeLines.length <= 30, `huge span range renders within budget: ${hugeLines.length}`);
  assert.ok(hugeLines.some(line => line.includes("~ ")), `huge span still reports its managed metadata: ${hugeLines.join("\n")}`);
  const valid = mutationFixture("edit-success");
  setDensity("condensed");
  const validContext = { width: 88, cwd: "/workspace/demo", state: {} };
  mutationItem("edit").call({ input: "[x.txt#12345678]\nREPLACE 1:\n+y" }, ROLE_THEME, validContext);
  mutationItem("edit").result(valid, { expanded: false, width: 88 }, ROLE_THEME, { ...validContext, isError: false });
  const validAll = validContext.state.card.render(88).map(stripAnsi).join("\n");
  assert.match(validAll, /edited 2\/2 files/u, validAll);
  assert.doesNotMatch(validAll, /unknown data/u, "well-formed DTO must not fall back");
});

test("error-without-DTO previews retain every row until render; truncation is footer-only and monotone", () => {
  const text = `ERROR: stale target [missing.ts#DEADBEEF]\n` + Array.from({ length: 30 }, (_, index) => `diagnostic line ${index + 1} detail`).join("\n");
  setDensity("condensed");
  const item = mutationItem("edit");
  const context = { width: 88, cwd: "/workspace/demo", state: {} };
  item.call({ input: "[x.txt#12345678]\nREPLACE 1:\n+y" }, ROLE_THEME, context);
  let resultCalls = 0;
  const countingResult = (...args) => { resultCalls++; return item.result(...args); };
  countingResult({ content: [{ type: "text", text }], details: {} }, { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: true });
  const card = context.state.card;
  for (const width of [56, 88, 120]) for (const density of DENSITIES) {
    setDensity(density);
    const lines = card.render(width);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `${density}/${width}: budget`);
    if (density === "ultra") {
      assert.match(stripAnsi(lines[0]), /edit failed/u, `${width}: narrow ultra keeps the failure outcome`);
    } else {
      assert.match(stripAnsi(lines[0]), /^╭──/u, `${density}/${width}: framed header`);
      assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `${density}/${width}: framed footer`);
      for (const row of lines.slice(1, -1)) {
        assert.doesNotMatch(stripAnsi(row), /more UI lines hidden/u, `${density}/${width}: the baked body notice is superseded by the footer`);
      }
    }
  }
  assert.equal(resultCalls, 1, "one mounted card cycles densities and widths without a result-hook rerun");
  setDensity("normal");
  const normalBody = card.render(88).slice(1, -1).map(stripAnsi);
  assert.ok(normalBody.some(row => /diagnostic line 1 detail/.test(row)), "normal keeps the first rows");
  assert.ok(!normalBody.some(row => /diagnostic line 30 detail/.test(row)), "normal stays within its budget");
  const normalFooter = stripAnsi(card.render(88).at(-1));
  assert.match(normalFooter, /UI truncated to 30 lines/u, `footer carries the truncation: ${normalFooter}`);
  setDensity("extended");
  const extendedBody = card.render(88).slice(1, -1).map(stripAnsi);
  assert.ok(extendedBody.some(row => /diagnostic line 30 detail/.test(row)), "extended renders every retained row");
  for (const row of normalBody) assert.ok(extendedBody.includes(row), `extended must be a superset of normal: ${row}`);
  // The write legacy error path shares the structural fix.
  setDensity("condensed");
  const writeContext = { width: 88, cwd: "/workspace/demo", state: {} };
  mutationItem("write").call({ path: "x.txt", content: "" }, ROLE_THEME, writeContext);
  mutationItem("write").result({ content: [{ type: "text", text: "ERROR: Write refused: x.txt already exists. No files were written." }], details: {}, isError: true }, { expanded: false, width: 88 }, ROLE_THEME, { ...writeContext, isError: true });
  const writeLines = writeContext.state.card.render(88).map(stripAnsi);
  assert.match(writeLines.slice(1, -1).join("\n"), /Write refused/u, "write error text is preserved in the body");
  assert.ok(writeLines.length <= 8, "write error card stays within the condensed budget");
});


test("canonical layout core plus its four shipping copies are byte-identical, zero-import and locally wired", async () => {
  const canonical = readFileSync(new URL("../shared/jeito-card-layout.ts", import.meta.url), "utf8");
  assert.ok(!/^\s*import\b/m.test(canonical), "the shared core must stay zero-import");
  const copies = [
    ["codeweave", new URL("../extensions/codeweave-pi/src/core/jeito-card-layout.ts", import.meta.url), "/extensions/codeweave-pi/src/core/", "../extensions/codeweave-pi/src/core/tui-render.ts"],
    ["websift", new URL("../extensions/websift/src/ui/jeito-card-layout.ts", import.meta.url), "/extensions/websift/src/ui/", "../extensions/websift/src/ui/tui-render.ts"],
    ["shell", new URL("../extensions/shell/jeito-card-layout.ts", import.meta.url), "/extensions/shell/", "../extensions/shell/index.ts"],
    ["tooltap", new URL("../extensions/tooltap/extensions/jeito-card-layout.ts", import.meta.url), "/extensions/tooltap/extensions/", "../extensions/tooltap/extensions/index.ts"],
  ];
  for (const [name, copyUrl, included, entryPath] of copies) {
    const copy = readFileSync(copyUrl, "utf8");
    assert.equal(copy, canonical, `the ${name} shipping copy must stay byte-identical to the canonical source`);
    assert.ok(decodeURIComponent(copyUrl.pathname).includes(included), `the ${name} copy must live in its package's included src tree`);
    const core = await import(copyUrl.href);
    assert.equal(typeof core.selectCardRows, "function", `${name} copy loads standalone`);
    assert.deepEqual(core.JEITO_DENSITY_BUDGETS, DENSITY_BUDGETS, `${name} budgets agree with the catalog contract`);
    const entry = readFileSync(new URL(entryPath, import.meta.url), "utf8");
    assert.match(entry, /from "\.\/jeito-card-layout\.ts"/, `${name} public entry imports only its local copy`);
  }
  assert.equal(copies.length + 1, 5, "five physical files own the contract: canonical shared plus four shipping copies");
});

test("standalone packages include the canonical shipping copy", () => {
  const packages = [
    ["codeweave", "../extensions/codeweave-pi", "src/core/jeito-card-layout.ts"],
    ["websift", "../extensions/websift", "src/ui/jeito-card-layout.ts"],
    ["shell", "../extensions/shell", "jeito-card-layout.ts"],
    ["tooltap", "../extensions/tooltap", "extensions/jeito-card-layout.ts"],
  ];
  for (const [name, relPath, expected] of packages) {
    const pack = spawnSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: decodeURIComponent(new URL(relPath, import.meta.url).pathname),
      encoding: "utf8",
      timeout: 120000,
    });
    assert.equal(pack.status, 0, `${name}: npm pack --dry-run failed: ${String(pack.stderr).slice(0, 300)}`);
    const [manifest] = JSON.parse(pack.stdout);
    const files = (manifest.files ?? []).map(entry => String(entry.path));
    assert.ok(
      files.some(path => path === expected || path.endsWith(expected)),
      `${name}: the package must include ${expected}; jeito files: ${files.filter(path => path.includes("jeito")).join(", ") || "(none)"}`,
    );
  }
});

test("web cards adopt footer-only omission with exact budgets, gated hints and late retention", () => {
  const web = mutationItem("web_search");
  const bigText = Array.from({ length: 150 }, (_, index) => `row ${index + 1} of retained evidence`).join("\n");
  const big = { content: [{ type: "text", text: bigText }], details: { provider: "serper", resultCount: 150, results: [] } };
  for (const width of [56, 88, 120]) {
    for (const density of DENSITIES) {
      const lines = renderCatalogCase(web, "overflow", density, width, ROLE_THEME);
      assert.ok(lines.length <= DENSITY_BUDGETS[density], `web overflow ${density}/${width}: ${lines.length} lines over budget`);
      if (density !== "ultra") {
        for (const row of lines.slice(1, -1)) {
          assert.doesNotMatch(stripAnsi(row), /more lines hidden|UI truncated/u, `web ${density}/${width}: truncation belongs to the footer, never a body row`);
        }
      }
    }
    assert.equal(renderCatalogCase(web, "overflow", "condensed", width, ROLE_THEME).length, 8, `web overflow fills the exact condensed budget at ${width}`);
    const footer = stripAnsi(renderCatalogCase(web, "overflow", "condensed", width, ROLE_THEME).at(-1));
    assert.match(footer, /UI (?:truncated to 8 lines|8-line cap)/u, `web condensed ${width} footer indicator: ${footer}`);
    assert.match(footer, /Ctrl\+U/u, `web condensed ${width}: the next density reveals rows, so the gated hint appears: ${footer}`);
  }
  // Extended keeps as much as the budget allows and never promises Ctrl+U
  // (cycling wraps to ultra); a 150-row result hides rows at every density.
  setDensity("extended");
  const extendedContext = { width: 56, cwd: "/workspace/demo", state: {} };
  web.call({ query: "retained evidence" }, ROLE_THEME, extendedContext);
  web.result(big, { expanded: false, width: 56 }, ROLE_THEME, { ...extendedContext, isError: false });
  const extendedLines = extendedContext.state.card.render(56);
  assert.ok(extendedLines.length <= 120, `extended budget: ${extendedLines.length}`);
  const extendedFooter = stripAnsi(extendedLines.at(-1));
  assert.match(extendedFooter, /UI 120-line limit/u, `extended states the limit: ${extendedFooter}`);
  assert.doesNotMatch(extendedFooter, /Ctrl\+U/u, `extended must not promise a reveal that wraps to ultra: ${extendedFooter}`);
  for (const row of extendedLines.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /more lines hidden|UI truncated/u, "no body notices at extended");
  // ONE mounted card: 4 densities × 3 widths without a result-hook rerun;
  // extended then reveals a strict superset of the normal selection.
  setDensity("condensed");
  const context = { width: 88, cwd: "/workspace/demo", state: {} };
  web.call({ query: "retained evidence" }, ROLE_THEME, context);
  let resultCalls = 0;
  const countingResult = (...args) => { resultCalls++; return web.result(...args); };
  countingResult(big, { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: false });
  const card = context.state.card;
  for (const width of [56, 88, 120]) for (const density of DENSITIES) {
    setDensity(density);
    const lines = card.render(width);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `mounted web ${density}/${width}: budget`);
    assert.equal(card.render(width), lines, `mounted web ${density}/${width}: unchanged frame reused from cache`);
  }
  assert.equal(resultCalls, 1, "density/width cycling must not re-run the web result hook");
  setDensity("normal");
  const normalBody = card.render(88).slice(1, -1).map(stripAnsi);
  setDensity("extended");
  const extendedBody = card.render(88).slice(1, -1).map(stripAnsi);
  assert.ok(normalBody.length > 0 && normalBody.length < extendedBody.length, `extended reveals more retained rows than normal (${normalBody.length} → ${extendedBody.length})`);
  for (const row of normalBody) assert.ok(extendedBody.includes(row), `extended must be a superset of normal: ${row}`);
  assert.ok(extendedBody.some(row => /row 118 of retained evidence/.test(row)), "extended renders deep into the retained rows");
});

test("web footers reserve the UI indicator against long labels without losing status or outcome", () => {
  const answer = mutationItem("web_answer");
  const bigText = Array.from({ length: 150 }, (_, index) => `Evidence ${index + 1}`).join("\n");
  const longSuccess = {
    content: [{ type: "text", text: bigText }],
    details: { provider: "exa", sources: [{ url: "https://example.org" }], reportedCostUsd: 0.0123, model: "gpt-4.1-mini-long-model", structuredData: { ok: true } },
  };
  const mount = (result, density, width) => {
    setDensity(density);
    const context = { width, cwd: "/workspace/demo", state: {} };
    answer.call({ question: "reserve the footer indicator" }, ROLE_THEME, context);
    answer.result(result, { expanded: false, width }, ROLE_THEME, { ...context, isError: false });
    return context.state.card.render(width).map(stripAnsi);
  };
  for (const width of [56, 88, 120]) for (const density of DENSITIES) {
    const lines = mount(longSuccess, density, width);
    const footer = lines.at(-1);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `${density}/${width}: budget`);
    if (density === "ultra") {
      assert.match(footer, /✓/u, `ultra ${width}: the status glyph survives a long label`);
      assert.match(footer, /answer/u, `ultra ${width}: the outcome survives a long label`);
    } else {
      assert.match(footer, /^╰──/u, `${density}/${width}: framed footer`);
      assert.match(footer, /✓ answer/u, `status and outcome survive beside a long label: ${footer}`);
      assert.match(footer, /UI|line cap|line limit|— …/u, `hidden rows stay disclosed beside a long label: ${footer}`);
      if (density === "extended") assert.doesNotMatch(footer, /Ctrl\+U/u, `extended never promises a reveal that wraps to ultra: ${footer}`);
      else assert.match(footer, /Ctrl\+U/u, `the gated hint appears while the next density reveals rows: ${footer}`);
    }
  }
  // A failure footer keeps its status word beside the UI hint: the indicator
  // must not displace failure disclosure even at the narrowest width.
  const longFailure = {
    content: [{ type: "text", text: bigText }],
    details: { provider: "exa", failureClass: "rate_limited_after_many_retries_and_throttling_windows" },
  };
  const failureFooter = mount(longFailure, "condensed", 56).at(-1);
  assert.match(failureFooter, /^╰── ✗/u, `failure glyph survives: ${failureFooter}`);
  assert.match(failureFooter, /failed/u, `failure word survives beside the hint: ${failureFooter}`);
  assert.match(failureFooter, /UI|line cap|— …/u, `the UI indicator coexists with failure: ${failureFooter}`);
});



test("priority-prefix selection meets dependency-cost, nesting and physical-sum contracts on the sh-18 and sh-22 shapes", async () => {
  const { selectCardRows, physicalLineCount } = await import("../extensions/codeweave-pi/src/core/jeito-card-layout.ts");
  const sweep = (label, rows) => {
    let previous = new Set();
    for (let budget = 0; budget <= 60; budget++) {
      const selection = selectCardRows(rows, budget);
      const visible = new Set(selection.visibleIds);
      for (const id of previous) assert.ok(visible.has(id), `${label}/budget ${budget}: must retain ${id} (nested prefix)`);
      previous = visible;
      const sum = selection.visible.reduce((total, row) => total + physicalLineCount(row.text), 0);
      assert.ok(sum <= budget, `${label}/budget ${budget}: visible rows sum to ${sum} physical lines (budget ${budget})`);
      assert.equal(selection.selectedLines, sum, `${label}/budget ${budget}: selectedLines equals the visible physical sum`);
      for (const row of selection.visible.filter(candidate => !candidate.heading && candidate.group !== undefined)) {
        const identity = rows.filter(candidate => candidate.heading && candidate.group === row.group);
        assert.ok(identity.length > 0, `${label}: grouped body ${row.id} has a heading in the input`);
        for (const heading of identity) {
          assert.ok(visible.has(heading.id), `${label}/budget ${budget}: visible body ${row.id} must carry dependency heading ${heading.id}`);
        }
      }
      const groupedBodies = new Set(selection.visible.filter(row => !row.heading && row.group !== undefined).map(row => row.group));
      for (const row of selection.visible) if (row.heading) assert.ok(groupedBodies.has(row.group), `${label}/budget ${budget}: orphan heading ${row.id}`);
      const orders = selection.visible.map(row => row.order);
      assert.deepEqual(orders, [...orders].sort((left, right) => left - right), `${label}/budget ${budget}: display stays chronological`);
    }
  };
  // sh-18: A's header + 4 written rows cost 5 lines; 22 higher-priority B rows
  // whose first entry costs 2 physical lines (embedded newline); a later
  // 1-line A-managed row. Greedy skip-and-backfill is non-monotone here.
  sweep("sh-18", [
    { id: "b-heading", order: 10, priority: 0, text: "B group\ncosts two", group: "b", heading: true },
    ...Array.from({ length: 22 }, (_, index) => ({ id: `b-${index}`, order: 11 + index, priority: 1, text: `B evidence ${index + 1}`, group: "b" })),
    { id: "a-heading", order: 0, priority: 5, text: "A header", group: "a", heading: true },
    ...Array.from({ length: 4 }, (_, index) => ({ id: `a-${index}`, order: 1 + index, priority: 6, text: `A written ${index + 1}`, group: "a" })),
    { id: "a-managed", order: 30, priority: 7, text: "A managed metadata", group: "a" },
  ]);
  // sh-22 counterexample A: a body sorting BEFORE its heading must not render
  // without identity when the identity cannot be charged.
  const dependencyFirst = [
    { id: "body", order: 1, priority: 0, text: "body row", group: "g" },
    { id: "head", order: 0, priority: 3, text: "identity", group: "g", heading: true },
  ];
  assert.deepEqual(selectCardRows(dependencyFirst, 0).visibleIds, [], "budget 0 selects nothing");
  assert.deepEqual(selectCardRows(dependencyFirst, 1).visibleIds, [], "budget 1 must not show a grouped body without its identity");
  assert.deepEqual(selectCardRows(dependencyFirst, 2).visibleIds, ["head", "body"], "budget 2 shows the body with its identity");
  sweep("sh-22-dependency", dependencyFirst);
  // sh-22 counterexample B: duplicate headings in one group are all charged
  // and all shown; the returned physical sum never exceeds the budget.
  const duplicateHeadings = [
    { id: "h1", order: 0, priority: 0, text: "head one", group: "g", heading: true },
    { id: "h2", order: 1, priority: 1, text: "head two", group: "g", heading: true },
    ...Array.from({ length: 4 }, (_, index) => ({ id: `b${index}`, order: 10 + index, priority: 5, text: `body ${index}`, group: "g" })),
  ];
  const five = selectCardRows(duplicateHeadings, 5);
  const fiveSum = five.visible.reduce((total, row) => total + physicalLineCount(row.text), 0);
  assert.ok(fiveSum <= 5, `budget 5 must stay within 5 physical lines, got ${fiveSum}: ${JSON.stringify(five.visibleIds)}`);
  assert.ok(five.visibleIds.includes("h1") && five.visibleIds.includes("h2"), "both duplicate dependency headers are charged and shown with their bodies");
  sweep("sh-22-duplicates", duplicateHeadings);
});

test("registration preserves the host implementation without a disabling environment flag", async () => {
  const root = mkdtempSync(join(tmpdir(), "jeito-host-registration-"));
  const directory = join(root, "dist", "modes", "interactive", "components");
  const target = join(directory, "tool-execution.js");
  const entry = join(root, "dist", "cli.js");
  const source = `class ToolExecutionComponent { render() { const lines = []; const contentLines = []; if (contentLines.length > 0) {\n  lines.push("");\n  lines.push(...contentLines);\n  } return lines; } }`;
  const oldEntry = process.argv[1];
  const oldDisabled = process.env.PI_JEITO_HOST_PATCH;
  const oldForce = process.env.PI_JEITO_HOST_PATCH_FORCE;
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0" }));
    writeFileSync(target, source);
    writeFileSync(entry, "// fixture entry");
    process.argv[1] = entry;
    delete process.env.PI_JEITO_HOST_PATCH;
    process.env.PI_JEITO_HOST_PATCH_FORCE = "1";
    const { default: register } = await import("../extensions/codeweave-pi/index.ts");
    const tools = [];
    register({ on() {}, registerCommand() {}, registerShortcut() {}, appendEntry() {}, registerTool(tool) { tools.push(tool); } });
    assert.equal(readFileSync(target, "utf8"), source, "registration must not rewrite installed Pi");
    assert.deepEqual(readdirSync(directory), ["tool-execution.js"], "no host backup or temporary patch file");
    assert.ok(tools.some(tool => tool.name === "grep" && tool.renderShell === "self"));
    assert.ok(tools.some(tool => tool.name === "edit" && tool.renderCall && tool.renderResult));
  } finally {
    process.argv[1] = oldEntry;
    if (oldDisabled === undefined) delete process.env.PI_JEITO_HOST_PATCH;
    else process.env.PI_JEITO_HOST_PATCH = oldDisabled;
    if (oldForce === undefined) delete process.env.PI_JEITO_HOST_PATCH_FORCE;
    else process.env.PI_JEITO_HOST_PATCH_FORCE = oldForce;
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell cards adopt footer-only omission with exact budgets, gated hints and late retention", () => {
  const bash = mutationItem("bash");
  const bigText = `bash | ok\n${Array.from({ length: 150 }, (_, index) => `output row ${index + 1} of retained evidence`).join("\n")}`;
  const big = { content: [{ type: "text", text: bigText }], details: { bodyId: "bash", exitCode: 0, outputLines: 151, compressed: true } };
  for (const width of [56, 88, 120]) {
    for (const density of DENSITIES) {
      const context = { width, cwd: "/workspace/demo", state: {} };
      setDensity(density);
      bash.call({ command: "printf '%s\\n' retained" }, ROLE_THEME, context);
      bash.result(big, { expanded: false, width }, ROLE_THEME, { ...context, isError: false });
      const lines = context.state.card.render(width);
      assert.ok(lines.length <= DENSITY_BUDGETS[density], `shell overflow ${density}/${width}: ${lines.length} lines over budget`);
      if (density !== "ultra") {
        assert.match(stripAnsi(lines[0]), /^╭──/u, `shell ${density}/${width}: header retained`);
        assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `shell ${density}/${width}: footer retained`);
        for (const row of lines.slice(1, -1)) {
          assert.doesNotMatch(stripAnsi(row), /more lines hidden|UI truncated|earlier output lines hidden/u, `shell ${density}/${width}: truncation belongs to the footer, never a body row`);
        }
      }
    }
    setDensity("condensed");
    const condensedContext = { width, cwd: "/workspace/demo", state: {} };
    bash.call({ command: "printf '%s\\n' retained" }, ROLE_THEME, condensedContext);
    bash.result(big, { expanded: false, width }, ROLE_THEME, { ...condensedContext, isError: false });
    const condensed = condensedContext.state.card.render(width);
    assert.equal(condensed.length, 8, `shell overflow fills the exact condensed budget at ${width}`);
    const footer = stripAnsi(condensed.at(-1));
    assert.match(footer, /UI (?:truncated to 8 lines|8-line cap)/u, `shell condensed ${width} footer indicator: ${footer}`);
    assert.match(footer, /Ctrl\+U/u, `shell condensed ${width}: the next density reveals rows, so the gated hint appears: ${footer}`);
  }
  // Extended keeps as much as the budget allows and never promises Ctrl+U
  // (cycling wraps to ultra); a 150-row result hides rows at every density.
  setDensity("extended");
  const extendedContext = { width: 56, cwd: "/workspace/demo", state: {} };
  bash.call({ command: "printf '%s\\n' retained" }, ROLE_THEME, extendedContext);
  bash.result(big, { expanded: false, width: 56 }, ROLE_THEME, { ...extendedContext, isError: false });
  const extendedLines = extendedContext.state.card.render(56);
  assert.ok(extendedLines.length <= 120, `extended budget: ${extendedLines.length}`);
  const extendedFooter = stripAnsi(extendedLines.at(-1));
  assert.match(extendedFooter, /UI 120-line limit/u, `extended states the limit: ${extendedFooter}`);
  assert.doesNotMatch(extendedFooter, /Ctrl\+U/u, `extended must not promise a reveal that wraps to ultra: ${extendedFooter}`);
  for (const row of extendedLines.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /more lines hidden|UI truncated/u, "no body notices at extended");
  // ONE mounted card: 4 densities × 3 widths without a result-hook rerun;
  // extended then reveals a strict superset of the normal selection.
  setDensity("condensed");
  const context = { width: 88, cwd: "/workspace/demo", state: {} };
  bash.call({ command: "printf '%s\\n' retained" }, ROLE_THEME, context);
  let resultCalls = 0;
  const countingResult = (...args) => { resultCalls++; return bash.result(...args); };
  countingResult(big, { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: false });
  const card = context.state.card;
  for (const width of [56, 88, 120]) for (const density of DENSITIES) {
    setDensity(density);
    const lines = card.render(width);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `mounted shell ${density}/${width}: budget`);
    assert.deepEqual(card.render(width), lines, `mounted shell ${density}/${width}: unchanged frame reused from cache`);
  }
  assert.equal(resultCalls, 1, "density/width cycling must not re-run the shell result hook");
  setDensity("normal");
  const normalBody = card.render(88).slice(1, -1).map(stripAnsi);
  setDensity("extended");
  const extendedBody = card.render(88).slice(1, -1).map(stripAnsi);
  assert.ok(normalBody.length > 0 && normalBody.length < extendedBody.length, `extended reveals more retained rows than normal (${normalBody.length} → ${extendedBody.length})`);
  for (const row of normalBody) assert.ok(extendedBody.includes(row), `extended must be a superset of normal: ${row}`);
  // Command heading/source plus Output heading now share the body budget;
  // the output preview alone no longer owns all 118 extended body lines.
  assert.ok(extendedBody.some(row => /output row 114 of retained evidence/.test(row)), "extended fills the retained output after charging readable command rows");
  assert.ok(!extendedBody.some(row => /output row 115 of retained evidence/.test(row)), "charging three command/output identity rows leaves 115 of the 151 output rows");
  // Streamed text updates invalidate the mounted card without a result hook.
  setDensity("condensed");
  const streamed = { content: [{ type: "text", text: "bash | streamed\nfresh late evidence" }], details: { bodyId: "bash", exitCode: 0, outputLines: 1 } };
  const beforeStream = card.render(88).join("\n");
  countingResult(streamed, { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: false });
  assert.notEqual(card.render(88).join("\n"), beforeStream, "a streamed replacement must invalidate the cached frame");
  assert.match(stripAnsi(card.render(88).join("\n")), /fresh late evidence/, "late streamed evidence renders without re-invoking the call hook");
  assert.equal(resultCalls, 2, "the streamed replacement is the only additional result invocation");
});

test("shell footers reserve the UI indicator against long labels and failures without losing status", () => {
  const bash = mutationItem("bash");
  const longLabel = { content: [{ type: "text", text: "bash | EXIT 1" }], details: { bodyId: "very-long-cell-name-eighteen", captureComplete: false, outputLines: 12 }, isError: true };
  const longBody = `bash | EXIT 1\n${Array.from({ length: 40 }, (_, index) => `failure detail ${index + 1}`).join("\n")}`;
  const longFailure = { content: [{ type: "text", text: longBody }], details: { bodyId: "very-long-cell-name-eighteen", captureComplete: false, outputLines: 41 }, isError: true };
  for (const width of [56, 88, 120]) for (const density of ["condensed", "normal", "extended"]) {
    const context = { width, cwd: "/workspace/demo", state: {} };
    setDensity(density);
    bash.call({ command: "false" }, ROLE_THEME, context);
    bash.result(longFailure, { expanded: false, width }, ROLE_THEME, { ...context, isError: true });
    const lines = context.state.card.render(width);
    const footer = stripAnsi(lines.at(-1));
    assert.match(footer, /^╰──/u, `shell failure ${density}/${width}: footer chrome retained`);
    assert.ok(lines[0].includes(ROLE_CODES.error), `shell failure ${density}/${width}: top chrome follows the failure status`);
    assert.ok(lines.at(-1).includes(ROLE_CODES.error), `shell failure ${density}/${width}: footer chrome follows the failure status`);
    assert.match(footer, /✗/u, `shell failure ${density}/${width}: the status glyph survives the footer budget: ${footer}`);
    if (density !== "ultra") for (const row of lines.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /hidden|UI truncated/u, `shell failure ${density}/${width}: no body notices`);
  }
  // Width 56 at condensed: the reserved indicator coexists with the failure status.
  setDensity("condensed");
  const narrowContext = { width: 56, cwd: "/workspace/demo", state: {} };
  bash.call({ command: "false" }, ROLE_THEME, narrowContext);
  bash.result(longFailure, { expanded: false, width: 56 }, ROLE_THEME, { ...narrowContext, isError: true });
  const narrowFooter = stripAnsi(narrowContext.state.card.render(56).at(-1));
  assert.match(narrowFooter, /✗/u, `failure status and the UI hint coexist at condensed/56: ${narrowFooter}`);
  assert.match(narrowFooter, /UI (?:truncated to 8 lines|8-line cap)/u, `failure footer keeps the omission indicator: ${narrowFooter}`);
  assert.match(narrowFooter, /Ctrl\+U/u, `condensed/56 promises only a hint the next density actually reveals: ${narrowFooter}`);
  // The long-label variant renders its outcome word at comfortable widths and
  // never loses the glyph or the disclosure at narrow ones.
  for (const width of [56, 88, 120]) {
    const context = { width, cwd: "/workspace/demo", state: {} };
    setDensity("condensed");
    bash.call({ command: "false" }, ROLE_THEME, context);
    bash.result(longLabel, { expanded: false, width }, ROLE_THEME, { ...context, isError: true });
    const footer = stripAnsi(context.state.card.render(width).at(-1));
    assert.match(footer, /✗/u, `long label ${width}: status glyph survives: ${footer}`);
    assert.match(footer, /capture incomplete/u, `long label ${width}: the outcome word survives the head-first label clip: ${footer}`);
    assert.doesNotMatch(footer, /UI truncated|line cap/u, `long label ${width}: a fitting body claims no UI omission — horizontal label clip is not a body omission: ${footer}`);
  }
  // Generic empty-body results keep a meaningful fixed footer with no omission claim.
  setDensity("condensed");
  const emptyContext = { width: 88, cwd: "/workspace/demo", state: {} };
  bash.call({ command: "true" }, ROLE_THEME, emptyContext);
  bash.result({ content: [{ type: "text", text: "bash | ok\n(no output)" }], details: { bodyId: "bash", exitCode: 0, outputLines: 0 } }, { expanded: false, width: 88 }, ROLE_THEME, { ...emptyContext, isError: false });
  const emptyLines = emptyContext.state.card.render(88);
  assert.match(stripAnsi(emptyLines.at(-1)), /^╰──.*✓/u, "empty output still shows a fixed success footer");
  assert.doesNotMatch(stripAnsi(emptyLines.join("\n")), /UI truncated|lines hidden/u, "an empty body claims no omission");
});

test("job completion cards keep the terminal tail, the durable header and footer-only notices", () => {
  const jobDone = mutationItem("job-done");
  for (const width of [56, 88, 120]) {
    setDensity("condensed");
    const lines = renderCatalogCase(jobDone, "overflow", "condensed", width, ROLE_THEME);
    assert.equal(lines.length, 8, `job-done condensed ${width}: exact 8-line budget`);
    assert.match(stripAnsi(lines[0]), /^╭──/u, `job-done condensed ${width}: the completion header must stay`);
    assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `job-done condensed ${width}: footer retained`);
    const footer = stripAnsi(lines.at(-1));
    assert.match(footer, /UI (?:truncated to 8 lines|8-line cap)/u, `job-done condensed ${width}: footer indicator: ${footer}`);
    for (const row of lines.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /earlier output lines hidden|more lines hidden/u, `job-done condensed ${width}: preview notes are footer-only`);
    // The completion preview keeps the terminal tail: the final progress row
    // is always visible even when earlier preview rows are omitted.
    assert.match(stripAnsi(lines.at(-2)), /progress 48\/48/u, `job-done condensed ${width}: the tail line survives: ${stripAnsi(lines.at(-2))}`);
    assert.match(stripAnsi(lines[0]), /job-7/u, `job-done condensed ${width}: the durable completion header carries the job identity`);
    assert.match(footer, /completed/u, `job-done condensed ${width}: the completion state survives in the footer: ${footer}`);
  }
  setDensity("extended");
  const extendedLines = renderCatalogCase(jobDone, "overflow", "extended", 88, ROLE_THEME);
  const extendedFooter = stripAnsi(extendedLines.at(-1));
  assert.doesNotMatch(extendedFooter, /Ctrl\+U/u, `job-done extended never promises Ctrl+U: ${extendedFooter}`);
  assert.match(stripAnsi(extendedLines.join("\n")), /progress 48\/48/u, "extended shows every completion row");
});

test("tooltap cards adopt footer-only omission with exact budgets, gated hints and late retention", () => {
  const tools = mutationItem("tools");
  const bigText = Array.from({ length: 150 }, (_, index) => `enabled deferred tool ${index + 1} of retained evidence`).join("\n");
  const big = { content: [{ type: "text", text: bigText }], details: { enabled: ["context7"] } };
  for (const width of [56, 88, 120]) {
    for (const density of DENSITIES) {
      const context = { width, cwd: "/workspace/demo", state: {} };
      setDensity(density);
      tools.call({ request: "context7" }, ROLE_THEME, context);
      tools.result(big, { expanded: false, width }, ROLE_THEME, { ...context, isError: false });
      const lines = context.state.card.render(width);
      assert.ok(lines.length <= DENSITY_BUDGETS[density], `tooltap overflow ${density}/${width}: ${lines.length} lines over budget`);
      if (density !== "ultra") {
        assert.match(stripAnsi(lines[0]), /^╭──/u, `tooltap ${density}/${width}: header retained`);
        assert.match(stripAnsi(lines.at(-1)), /^╰──/u, `tooltap ${density}/${width}: footer retained`);
        for (const row of lines.slice(1, -1)) {
          assert.doesNotMatch(stripAnsi(row), /more lines hidden|UI truncated|earlier output lines hidden/u, `tooltap ${density}/${width}: truncation belongs to the footer, never a body row`);
        }
      }
    }
    setDensity("condensed");
    const condensedContext = { width, cwd: "/workspace/demo", state: {} };
    tools.call({ request: "context7" }, ROLE_THEME, condensedContext);
    tools.result(big, { expanded: false, width }, ROLE_THEME, { ...condensedContext, isError: false });
    const condensed = condensedContext.state.card.render(width);
    assert.equal(condensed.length, 8, `tooltap overflow fills the exact condensed budget at ${width}`);
    const footer = stripAnsi(condensed.at(-1));
    assert.match(footer, /UI (?:truncated to 8 lines|8-line cap)/u, `tooltap condensed ${width} footer indicator: ${footer}`);
    assert.match(footer, /Ctrl\+U/u, `tooltap condensed ${width}: the next density reveals rows, so the gated hint appears: ${footer}`);
    assert.match(footer, /✓/u, `tooltap condensed ${width}: the enablement status survives the reservation: ${footer}`);
  }
  // Extended hides rows at every density for 150 rows and never promises Ctrl+U.
  setDensity("extended");
  const extendedContext = { width: 56, cwd: "/workspace/demo", state: {} };
  tools.call({ request: "context7" }, ROLE_THEME, extendedContext);
  tools.result(big, { expanded: false, width: 56 }, ROLE_THEME, { ...extendedContext, isError: false });
  const extendedLines = extendedContext.state.card.render(56);
  assert.ok(extendedLines.length <= 120, `extended budget: ${extendedLines.length}`);
  const extendedFooter = stripAnsi(extendedLines.at(-1));
  assert.match(extendedFooter, /UI 120-line limit/u, `extended states the limit: ${extendedFooter}`);
  assert.doesNotMatch(extendedFooter, /Ctrl\+U/u, `extended must not promise a reveal that wraps to ultra: ${extendedFooter}`);
  for (const row of extendedLines.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /more lines hidden|UI truncated/u, "no body notices at extended");
  // ONE mounted card: 4 densities × 3 widths without a result-hook rerun;
  // extended then reveals a strict superset of the normal selection.
  setDensity("condensed");
  const context = { width: 88, cwd: "/workspace/demo", state: {} };
  tools.call({ request: "context7" }, ROLE_THEME, context);
  let resultCalls = 0;
  const countingResult = (...args) => { resultCalls++; return tools.result(...args); };
  countingResult(big, { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: false });
  const card = context.state.card;
  for (const width of [56, 88, 120]) for (const density of DENSITIES) {
    setDensity(density);
    const lines = card.render(width);
    assert.ok(lines.length <= DENSITY_BUDGETS[density], `mounted tooltap ${density}/${width}: budget`);
    assert.equal(card.render(width), lines, `mounted tooltap ${density}/${width}: unchanged frame reused from cache`);
  }
  assert.equal(resultCalls, 1, "density/width cycling must not re-run the tooltap result hook");
  const cachedFrame = card.render(120);
  card.invalidate();
  const invalidatedFrame = card.render(120);
  assert.notEqual(invalidatedFrame, cachedFrame, "explicit invalidation replaces the cached frame");
  assert.deepEqual(invalidatedFrame, cachedFrame, "invalidation preserves the visible evidence");
  assert.equal(resultCalls, 1, "invalidation does not re-invoke the result hook");
  setDensity("normal");
  const normalBody = card.render(88).slice(1, -1).map(stripAnsi);
  setDensity("extended");
  const extendedBody = card.render(88).slice(1, -1).map(stripAnsi);
  assert.ok(normalBody.length > 0 && normalBody.length < extendedBody.length, `extended reveals more retained rows than normal (${normalBody.length} → ${extendedBody.length})`);
  for (const row of normalBody) assert.ok(extendedBody.includes(row), `extended must be a superset of normal: ${row}`);
  assert.ok(extendedBody.some(row => /retained evidence/.test(row) && /tool 11[0-9]/.test(row)), "extended renders deep into the retained rows");
  // A streamed replacement invalidates the mounted card without a call-hook rerun.
  setDensity("condensed");
  const streamed = { content: [{ type: "text", text: "Enabled late evidence." }], details: { enabled: ["late-evidence"] } };
  const beforeStream = card.render(88).join("\n");
  countingResult(streamed, { expanded: false, width: 88 }, ROLE_THEME, { ...context, isError: false });
  assert.notEqual(card.render(88).join("\n"), beforeStream, "a streamed replacement must invalidate the cached frame");
  assert.match(stripAnsi(card.render(88).join("\n")), /late evidence/, "late streamed evidence renders without re-invoking the call hook");
  assert.equal(resultCalls, 2, "the streamed replacement is the only additional result invocation");
  // Physical accounting: embedded CR rows are separate physical lines and the
  // condensed fill stays exact.
  const crText = Array.from({ length: 12 }, (_, index) => `tick ${index + 1}\rtick ${index + 1}-b`).join("\n");
  setDensity("condensed");
  const crContext = { width: 88, cwd: "/workspace/demo", state: {} };
  tools.call({ request: "context7" }, ROLE_THEME, crContext);
  tools.result({ content: [{ type: "text", text: crText }], details: { enabled: ["context7"] } }, { expanded: false, width: 88 }, ROLE_THEME, { ...crContext, isError: false });
  const crLines = crContext.state.card.render(88);
  assert.equal(crLines.length, 8, `physical CR rows still fill exactly eight lines: ${crLines.length}`);
  assert.match(stripAnsi(crLines.at(-1)), /UI (?:truncated to 8 lines|8-line cap)/u, "physical overflow announces in the footer");
  setDensity("normal");
  const physicalRows = crContext.state.card.render(88);
  assert.equal(physicalRows.length, 26, "12 CR pairs produce 24 body lines plus header and footer");
  assert.equal(physicalRows.slice(1, -1).filter(row => /tick \d+-b/.test(stripAnsi(row))).length, 12, "each CR tail has its own physical body row");
  assert.doesNotMatch(stripAnsi(physicalRows.at(-1)), /UI truncated|line cap/, "all physical rows fit normal: no vertical omission");
});

test("tooltap enablement, wrapper execution and legacy result fallbacks keep critical status in the footer", () => {
  const tools = mutationItem("tools");
  const cases = [
    ["success enablement", { content: [{ type: "text", text: "Enabled context7. Call it directly on your next turn." }], details: { enabled: ["context7"] } }, false, ROLE_CODES.success, /✓/u],
    ["wrapper execution", { content: [{ type: "text", text: "probed ok" }], details: { executedTool: "context7" } }, false, ROLE_CODES.success, /tools → context7/u],
    ["wrapper execution failure", { content: [{ type: "text", text: "proxy error" }], details: { executedTool: "context7" } }, true, ROLE_CODES.error, /✗/u],
    ["activation failure", { content: [{ type: "text", text: "Could not enable context7: source is not trusted." }], details: { activationFailed: ["context7"] } }, true, ROLE_CODES.error, /1 failed/u],
    ["legacy resultData fallback", { content: [{ type: "text", text: "legacy plain response body" }] }, false, ROLE_CODES.success, /legacy plain response body/u],
  ];
  for (const [name, result, isError, expectedRole, expectedText] of cases) {
    for (const width of [56, 88, 120]) {
      setDensity("condensed");
      const context = { width, cwd: "/workspace/demo", state: {} };
      tools.call(result.details?.executedTool ? { request: result.details.executedTool, arguments: {} } : { request: "context7" }, ROLE_THEME, context);
      tools.result(result, { expanded: false, width }, ROLE_THEME, { ...context, isError });
      const lines = context.state.card.render(width);
      assert.ok(lines.length <= 8, `${name} ${width}: condensed budget`);
      const footer = stripAnsi(lines.at(-1));
      assert.match(footer, /^╰──/u, `${name} ${width}: footer chrome retained`);
      assert.ok(lines.at(-1).includes(expectedRole), `${name} ${width}: footer chrome carries the outcome role: ${footer}`);
      assert.match(stripAnsi(lines.join("\n")), expectedText, `${name} ${width}: the outcome or its evidence text stays visible: ${footer}`);
      for (const row of lines.slice(1, -1)) {
        assert.doesNotMatch(stripAnsi(row), /UI truncated|lines hidden/u, `${name} ${width}: a fitting body claims no UI omission — horizontal clip only`);
      }
    }
  }
  // Failure status and the omission hint coexist at the narrowest framed
  // density/width, and a long label loses only optional tail metadata.
  const longBody = { content: [{ type: "text", text: `proxy error\n${Array.from({ length: 40 }, (_, index) => `diagnostic detail ${index + 1}`).join("\n")}` }], details: { executedTool: "very-long-deferred-tool-selector-name-eighteen" } };
  setDensity("condensed");
  const narrowContext = { width: 56, cwd: "/workspace/demo", state: {} };
  tools.call({ request: "very-long-deferred-tool-selector-name-eighteen", arguments: {} }, ROLE_THEME, narrowContext);
  tools.result(longBody, { expanded: false, width: 56 }, ROLE_THEME, { ...narrowContext, isError: true });
  const narrowLines = narrowContext.state.card.render(56);
  assert.equal(narrowLines.length, 8, "long failure fills the exact condensed budget");
  const narrowFooter = stripAnsi(narrowLines.at(-1));
  assert.match(narrowFooter, /✗/u, `failure status survives the reserved footer: ${narrowFooter}`);
  assert.match(narrowFooter, /UI (?:truncated to 8 lines|8-line cap)/u, `failure footer keeps the omission indicator: ${narrowFooter}`);
  assert.match(narrowFooter, /Ctrl\+U/u, `condensed/56 promises only a hint the next density actually reveals: ${narrowFooter}`);
  assert.match(narrowFooter, /→/u, `the outcome arrow survives head-first clipping: ${narrowFooter}`);
  for (const row of narrowLines.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /hidden|UI truncated/u, "no body notices beside the long label");
});

test("canonical charged-prefix selection fails closed and retains dependency invariants", async () => {
  const { selectCardRows, physicalLineCount, footerOmissionTiers, fitOmissionFooter } = await import("../shared/jeito-card-layout.ts");
  const rows = [
    { id: "body", group: "g", priority: 0, order: 2, text: "changed" },
    { id: "header-a", group: "g", heading: true, priority: 9, order: 0, text: "file identity" },
    { id: "header-b", group: "g", heading: true, priority: 9, order: 1, text: "second identity\nextra row" },
    { id: "blank", priority: 1, order: 3, text: "" },
    { id: "tail", priority: 2, order: 4, text: "later" },
  ];
  assert.deepEqual(selectCardRows(rows, Number.NaN).visible, [], "a NaN budget must not reveal all rows");
  assert.deepEqual(selectCardRows(rows, 3).visible, [], "all three dependency lines plus body must fit together");
  const four = selectCardRows(rows, 4), five = selectCardRows(rows, 5);
  assert.deepEqual(four.visibleIds, ["header-a", "header-b", "body"]);
  assert.deepEqual(five.visibleIds, [...four.visibleIds, "blank"], "blank evidence consumes a physical line");
  assert.equal(five.selectedLines, five.visible.reduce((sum, row) => sum + physicalLineCount(row.text), 0));
  const tiers = footerOmissionTiers("condensed", 8, true);
  const fitted = fitOmissionFooter("✗ failed very-long-optional-path", tiers, 50, visibleWidth, (text, room) => text.slice(0, room));
  assert.match(fitted.head, /^✗ failed/);
  assert.match(fitted.suffix, /Ctrl\+U/u, "optional label tail cannot displace an available expansion hint");
  assert.doesNotMatch(footerOmissionTiers("extended", 120, true).join(""), /Ctrl\+U/u, "extended never promises expansion");
});

test("Shell mounted command and output retain readable source across all density budgets", () => {
  const shell = mutationItem("bash");
  const command = "node --input-type=module <<'JS'\n  const text = 'COMMAND_LAST_ARGUMENT';\n\n  console.log(text);\nJS";
  const result = { content: [{ type: "text", text: "bash | OUTPUT_FIRST\n\nOUTPUT_SECOND" }], details: { exitCode: 0, outputLines: 3 } };
  for (const width of [56, 88, 120]) {
    setDensity("condensed");
    const context = { width, state: {}, cwd: "/fixture" };
    const card = shell.call({ command }, ROLE_THEME, context);
    shell.result(result, { expanded: false, width }, ROLE_THEME, context);
    const compact = card.render(width);
    assert.equal(compact.length, 8);
    assert.match(stripAnsi(compact.join("\n")), /Command/);
    assert.match(stripAnsi(compact.join("\n")), /Output/);
    assert.match(stripAnsi(compact.join("\n")), /OUTPUT_FIRST/);
    for (const density of ["normal", "extended"]) {
      setDensity(density);
      const rows = card.render(width);
      assert.ok(rows.length <= DENSITY_BUDGETS[density]);
      assert.match(stripAnsi(rows.join("\n")), /COMMAND_LAST_ARGUMENT/);
      assert.match(stripAnsi(rows.join("\n")), /OUTPUT_SECOND/);
      for (const row of rows) assert.ok(visibleWidth(row) <= width);
      for (const row of rows.slice(1, -1)) assert.doesNotMatch(stripAnsi(row), /UI truncated|Ctrl\+U/u);
      assert.equal(context.state.card, card, "no density-specific call/result rehooking");
    }
  }
});
