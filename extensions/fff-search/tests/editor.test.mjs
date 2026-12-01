import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FffRuntime } from "../src/fff.ts";
import { Result } from "better-result";
import { FffAtAutocompleteProvider } from "../src/editor.ts";
import registerFff from "../index.ts";

// Optional module URL lets the same boundary proof run against the installed Pi host.
const { InteractiveMode, VERSION: PI_VERSION } = await import(process.env.FFF_TEST_PI_MODULE ?? "@earendil-works/pi-coding-agent");
const { CombinedAutocompleteProvider } = await import(process.env.FFF_TEST_TUI_MODULE ?? "@earendil-works/pi-tui");

class BaseProvider {
  #identity = "base";
  triggerCharacters = ["/", "#"];
  calls = [];
  async getSuggestions(...args) { this.calls.push([this.#identity, "suggest", ...args]); return { prefix: "base", items: [] }; }
  applyCompletion(lines, cursorLine, cursorCol, item, prefix) { this.calls.push([this.#identity, "apply", prefix]); return { lines: [item.value], cursorLine, cursorCol }; }
  shouldTriggerFileCompletion() { this.calls.push([this.#identity, "trigger"]); return false; }
}
const options = () => ({ signal: new AbortController().signal });
const candidate = { item: { relativePath: "src/file name.ts", fileName: "file name.ts" }, score: { matchType: "prefix" } };

test(`Pi ${PI_VERSION} installs and rebinds composed FFF providers through its actual interactive setup`, async () => {
  const tracked = [], bases = [], bindings = { default: [], custom: [] };
  const runtime = { async searchFileCandidates() { return Result.ok([candidate]); }, async trackQuery(...args) { tracked.push(args); } };
  // Run the shipped methods without constructing a terminal/session. Only boundary inputs
  // are fixtures: two editors, the base provider, and a second extension's wrapper.
  const host = Object.create(InteractiveMode.prototype);
  let baseTriggers = ["/", "#"];
  host.createBaseAutocompleteProvider = () => {
    const base = new BaseProvider();
    base.triggerCharacters = [...baseTriggers];
    bases.push(base);
    return base;
  };
  host.autocompleteProviderWrappers = [];
  host.defaultEditor = { setAutocompleteProvider(provider) { bindings.default.push(provider); } };
  host.editor = { setAutocompleteProvider(provider) { bindings.custom.push(provider); } };
  const ui = host.createExtensionUIContext();
  class OtherExtensionProvider {
    #base;
    constructor(base, trigger) { this.#base = base; this.triggerCharacters = [...(base.triggerCharacters ?? []), trigger]; }
    getSuggestions(...args) { return this.#base.getSuggestions(...args); }
    applyCompletion(...args) { return this.#base.applyCompletion(...args); }
    shouldTriggerFileCompletion(...args) { return this.#base.shouldTriggerFileCompletion(...args); }
  }
  ui.addAutocompleteProvider(current => new OtherExtensionProvider(current, "!"));
  // Pi mutates triggerCharacters before it binds either editor. The former getter throws here.
  ui.addAutocompleteProvider(current => new FffAtAutocompleteProvider(current, runtime));
  assert.deepEqual(host.autocompleteProvider.triggerCharacters, ["/", "#", "!", "@"]);
  assert.equal(bindings.default.at(-1), host.autocompleteProvider);
  assert.equal(bindings.custom.at(-1), host.autocompleteProvider);
  const first = host.autocompleteProvider;
  host.setupAutocompleteProvider();
  assert.notEqual(host.autocompleteProvider, first, "host rebuilds providers rather than reusing a stale base");
  assert.deepEqual(host.autocompleteProvider.triggerCharacters, ["/", "#", "!", "@"]);
  ui.addAutocompleteProvider(current => new OtherExtensionProvider(current, "~"));
  assert.deepEqual(host.autocompleteProvider.triggerCharacters, ["/", "#", "!", "@", "~"]);
  baseTriggers = ["?"];
  host.setupAutocompleteProvider();
  const wrapped = host.autocompleteProvider;
  assert.deepEqual(wrapped.triggerCharacters, ["?", "!", "@", "~"], "rebind uses current base and both extension trigger sets");
  assert.equal(bindings.default.at(-1), wrapped);
  assert.equal(bindings.custom.at(-1), wrapped);
  assert.equal(bindings.default.length, 5);
  assert.equal(bindings.custom.length, 5);
  assert.deepEqual(await wrapped.getSuggestions(["/template"], 0, 9, options()), { prefix: "base", items: [] });
  assert.equal(wrapped.shouldTriggerFileCompletion(["ordinary"], 0, 8), false);
  wrapped.applyCompletion(["ordinary"], 0, 8, { value: "template", label: "template" }, "/template");
  assert.deepEqual(tracked, []);
  assert.deepEqual(bases.at(-1).calls.map(call => call.slice(0, 2)), [["base", "suggest"], ["base", "trigger"], ["base", "apply"]]);
  const file = await wrapped.getSuggestions(["@file"], 0, 5, options());
  assert.equal(file.items[0].value, '@"src/file name.ts"');
  wrapped.applyCompletion(["@file"], 0, 5, file.items[0], file.prefix);
  assert.deepEqual(tracked, [["@file", "src/file name.ts"]]);
  assert.equal(bases.at(-1).calls.at(-1)[1], "apply", "FFF selection still uses the rebound base insertion method");
});

test("file candidates preserve quoting/ranking and selections are tracked without replacing the base insertion", async () => {
  const base = new BaseProvider(), queries = [], tracked = [];
  const runtime = { async searchFileCandidates(...args) { queries.push(args); return Result.ok([candidate]); }, async trackQuery(...args) { tracked.push(args); } };
  const wrapped = new FffAtAutocompleteProvider(base, runtime);
  const result = await wrapped.getSuggestions(["inspect @file"], 0, 13, options());
  assert.equal(result.prefix, "@file");
  assert.equal(result.items[0].value, '@"src/file name.ts"');
  assert.match(result.items[0].description, /src\/file name.ts.*prefix/);
  assert.deepEqual(queries, [["file", 20]]);
  const applied = wrapped.applyCompletion(["inspect @file"], 0, 13, result.items[0], result.prefix);
  assert.deepEqual(applied.lines, ['@"src/file name.ts"']);
  assert.deepEqual(tracked, [["@file", "src/file name.ts"]]);
  assert.equal(base.calls[0][1], "apply");
});

test("empty/error results fall back, while cancelled suggestions cannot publish or start fallback", async () => {
  for (const result of [Result.ok([]), Result.err(new Error("unavailable"))]) {
    const base = new BaseProvider();
    const wrapped = new FffAtAutocompleteProvider(base, { async searchFileCandidates() { return result; } });
    assert.equal((await wrapped.getSuggestions(["@file"], 0, 5, options())).prefix, "base");
    assert.equal(base.calls.length, 1);
  }
  let complete;
  const base = new BaseProvider(), controller = new AbortController();
  const wrapped = new FffAtAutocompleteProvider(base, { searchFileCandidates() { return new Promise(resolve => { complete = resolve; }); } });
  const pending = wrapped.getSuggestions(["@file"], 0, 5, { signal: controller.signal });
  controller.abort(); complete(Result.ok([candidate]));
  assert.equal(await pending, null);
  assert.deepEqual(base.calls, []);
});

test("noninteractive sessions do not install editor behavior or warm a native index", async () => {
  const events = new Map();
  registerFff({ on(name, handler) { events.set(name, handler); } });
  await events.get("session_start")({}, { hasUI: false, cwd: "/fixture", ui: new Proxy({}, { get() { throw new Error("noninteractive UI must not be accessed"); } }) });
  await events.get("session_shutdown")();
});


test("actual Pi insertion keeps nested-cwd file identity and quoted directory descent", async () => {
  const root = await mkdtemp(join(tmpdir(), "fff-insertion-test-"));
  const cwd = join(root, "nested");
  let selection;
  const selected = new Promise(resolve => { selection = resolve; });
  const finder = {
    fileSearch() { return {ok:true, value:{items:[candidate.item], scores:[candidate.score]}}; },
    trackQuery(_query, path) { selection(path); return {ok:true, value:undefined}; },
  };
  const runtime = new FffRuntime(cwd, {projectRoot:root, finder});
  const provider = new FffAtAutocompleteProvider(new CombinedAutocompleteProvider([], cwd, null), runtime);
  try {
    await mkdir(join(root, "src"), {recursive:true});
    await mkdir(join(cwd, "sub folder"), {recursive:true});
    await writeFile(join(root, "src", "file name.ts"), "selected file");
    await writeFile(join(cwd, "sub folder", "file.txt"), "nested file");
    const results = await provider.getSuggestions(["@file"], 0, 5, options());
    assert.equal(results.items[0].label, "file name.ts");
    assert.equal(results.items[0].description, "src/file name.ts · prefix", "engine display path and rank stay intact");
    const applied = provider.applyCompletion(["@file"], 0, 5, results.items[0], results.prefix);
    assert.deepEqual(applied.lines, ['@"../src/file name.ts" ']);
    await access(resolve(cwd, results.items[0].value.slice(2, -1)));
    assert.equal(await selected, join(root, "src", "file name.ts"), "selection history uses the same file that Pi inserted");
    const folders = await provider.getSuggestions(["@./sub"], 0, 6, options());
    const folder = folders.items.find(item => item.label === "sub folder/");
    assert.ok(folder);
    const into = provider.applyCompletion(["@./sub"], 0, 6, folder, folders.prefix);
    assert.equal(into.lines[0].endsWith('"'), true);
    assert.equal(into.lines[0].endsWith(" "), false, "directory selection adds no space");
    assert.equal(into.cursorCol, into.lines[0].length - 1, "cursor stays inside closing quote for descent");
    const continued = into.lines[0].slice(0, into.cursorCol) + "fi" + into.lines[0].slice(into.cursorCol);
    const children = await provider.getSuggestions([continued], 0, into.cursorCol + 2, options());
    assert.ok(children.items.some(item => item.label === "file.txt"), "next keystrokes descend into the selected directory");
    for (const query of ["@../src/", `@${join(root, "src")}/`]) {
      const paths = await provider.getSuggestions([query], 0, query.length, options());
      assert.ok(paths.items.some(item => item.label === "file name.ts"));
    }
  } finally { runtime.dispose(); await rm(root, {recursive:true, force:true}); }
});
