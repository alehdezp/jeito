import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { DENSITIES, TOOL_CASES, setDensity } from "./jeito-ui-catalog.mjs";

// Opt in to the actual consumer SDK without pinning a developer's global install.
// No model, extension entrypoint, terminal session or project maintenance is started.
const hostRoot = process.env.PI_UI_TEST_HOST_ROOT;
test("native Pi tool host preserves jeito card lifecycle", { skip: !hostRoot && "set PI_UI_TEST_HOST_ROOT to the consumer Pi package" }, async t => {
  const root = resolve(hostRoot);
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "@earendil-works/pi-coding-agent");
  const { ToolExecutionComponent } = await import(pathToFileURL(resolve(root, "dist/modes/interactive/components/tool-execution.js")));
  const themes = await import(pathToFileURL(resolve(root, "dist/modes/interactive/theme/theme.js")));
  themes.initTheme("dark", false);
  t.diagnostic(`Consumer Pi ${pkg.version}; ${root}`);
  const ui = { requestRender() {} };

  for (const item of TOOL_CASES.filter(item => !item.direct)) await t.test(item.tool, () => {
    setDensity("normal");
    const cards = new Map();
    const errors = [];
    const definition = {
      name: item.tool, renderShell: "self",
      renderCall(args, theme, context) {
        try {
          const card = item.call(args, theme, context);
          const previous = cards.get(context.toolCallId);
          if (previous) assert.equal(card, previous, "native update must retain the call card");
          cards.set(context.toolCallId, card);
          return card;
        } catch (error) { errors.push(error); throw error; }
      },
      renderResult(...args) {
        try { return item.result(...args); }
        catch (error) { errors.push(error); throw error; }
      },
    };
    const create = id => new ToolExecutionComponent(item.tool, id, item.args, {}, definition, ui, "/workspace/demo");
    const host = create("primary");
    host.setArgsComplete();
    host.markExecutionStarted();
    host.updateResult(item.success, true);
    host.render(88);
    host.updateResult(item.success, false);
    const card = cards.get("primary");
    const frame = card.render(88);
    const output = host.render(88);
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(host.render(88), output);
      assert.equal(card.render(88), frame, "unrelated native redraw must reuse the card frame");
    }

    // Distinct partial payloads must never retain a completed or earlier streamed frame.
    for (const text of ["First streamed evidence", "Second streamed evidence after progress"]) {
      const partial = { content: [{ type: "text", text }] };
      host.updateResult(partial, true);
      const fresh = create(`partial-${text}`);
      fresh.setArgsComplete(); fresh.markExecutionStarted();
      fresh.updateResult(partial, true);
      assert.deepEqual(host.render(88), fresh.render(88), "streamed replacement must match a fresh native host");
    }
    host.updateResult(item.success, false);
    assert.deepEqual(host.render(88), output, "final evidence replaces the last partial frame");

    const second = create("concurrent");
    second.updateResult(item.success, false);
    second.render(88);
    assert.notEqual(cards.get("concurrent"), card);
    assert.deepEqual(host.render(88), output, "another result cannot steal the first card");

    // Compare host-driven replacement/resize/density with a newly constructed host.
    const replacement = { content: [{ type: "text", text: "Replacement evidence after progress" }] };
    host.updateResult(replacement, false);
    for (const density of DENSITIES) for (const width of [56, 120, 88]) {
      setDensity(density);
      const fresh = create(`fresh-${density}-${width}`);
      fresh.setArgsComplete();
      fresh.markExecutionStarted();
      fresh.updateResult(replacement, false);
      assert.deepEqual(host.render(width), fresh.render(width));
    }

    setDensity("normal");
    // Native invalidate() re-invokes hooks; theme identity alone is insufficient.
    const theme = themes.theme;
    const originalFg = theme.fg;
    try {
      for (const color of ["\x1b[31m", "\x1b[32m"]) {
        theme.fg = (_role, text) => `${color}${text}\x1b[0m`;
        host.invalidate();
        const fresh = create(`theme-${color}`);
        fresh.setArgsComplete(); fresh.markExecutionStarted();
        fresh.updateResult(replacement, false);
        assert.deepEqual(host.render(88), fresh.render(88));
      }
    } finally { theme.fg = originalFg; }

    const failed = { content: [{ type: "text", text: "ERROR: cancelled by user" }], isError: true };
    host.updateResult(failed, false);
    host.invalidate();
    const resumed = create("resumed");
    resumed.setArgsComplete(); resumed.markExecutionStarted();
    resumed.updateResult(failed, false);
    assert.deepEqual(host.render(88), resumed.render(88));
    assert.deepEqual(errors, [], "native fallback must not hide renderer errors");
  });
});
