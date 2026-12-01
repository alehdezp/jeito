import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import jeitoCodeweavePiExtension from "../index.ts";
import { commitMarkdownFrontmatterExposure, createMarkdownFrontmatterExposureState, extractMarkdownFrontmatterRelationships, selectMarkdownFrontmatter } from "../src/core/markdown-frontmatter.ts";
import { renderRead } from "../src/core/read-renderer.ts";
import { planSourceReference, resolveSourceSelector, selectSourceReference, splitSourceReference } from "../src/core/source-selector.ts";

test("qualified boundary planning preserves legacy grammar, delimiters and raw suffixes", async () => {
  assert.deepEqual(splitSourceReference("addon.cpp::AddonModel::Tokenize"), { filePath: "addon.cpp::AddonModel", selector: "Tokenize", raw: false, explicitSelector: true });
  for (const delimiter of [":", "::"]) {
    const path = `colon:dir/addon.cpp${delimiter}AddonModel::Tokenize,2-3::RaW`;
    const plan = planSourceReference(path);
    assert.equal(plan.literal.filePath, path);
    assert.deepEqual(plan.recovery, [
      ...(delimiter === "::" ? [{ filePath: "colon", selector: "dir/addon.cpp::AddonModel::Tokenize,2-3", raw: true, explicitSelector: true }] : []),
      { filePath: "colon:dir/addon.cpp", selector: "AddonModel::Tokenize,2-3", raw: true, explicitSelector: true },
    ], "pure eligibility retains the permissive segment grammar; only caller probes establish the file boundary");
  }
  for (const suffix of ["Owner:method", "Owner:::method", "::method", "Owner::", "Owner::bad name", "Owner::method,Other:bad", "Owner ::method", "Owner:: method"]) {
    assert.ok(!planSourceReference(`addon.cpp::${suffix}`).recovery.some(item => item.filePath === "addon.cpp"), suffix);
  }
  for (const selector of ["2-2, Owner::method", "Owner::method , 2-2", " Owner::method ,2-2 "]) {
    const path = `a.cpp::${selector}::RaW`;
    const plan = planSourceReference(path);
    assert.equal(plan.literal.filePath, path, "literal filename bytes precede selector trimming/raw stripping");
    assert.equal(plan.recovery.find(item => item.filePath === "a.cpp").selector, selector.trim());
    const recovered = await selectSourceReference(path, async filePath => filePath === "a.cpp" ? true : undefined);
    assert.equal(recovered.reference.filePath, "a.cpp");
    assert.equal(recovered.reference.selector, selector.trim());
    assert.equal(recovered.reference.raw, true);
    const probes = [];
    const literal = await selectSourceReference(path, async filePath => { probes.push(filePath); return filePath === path ? true : undefined; });
    assert.deepEqual(probes, [path]);
    assert.deepEqual(literal.reference, { filePath: path, raw: false, explicitSelector: false });
  }
  assert.deepEqual(planSourceReference("addon.cpp:::Owner::method").recovery.map(item => item.filePath), ["addon.cpp:"]);
  for (const path of ["service.ts::work", "guide.md::root/child/#2,6-6", "literal:raw", "literal::RAW"]) {
    assert.equal(planSourceReference(path).recovery.length, 0);
    assert.deepEqual(planSourceReference(path).legacy, splitSourceReference(path));
  }
});

test("qualified boundary probes are sequential, final on precedence, bounded and fail closed", async () => {
  const path = "a.cpp::A::B::method";
  const seen = [];
  const choose = existing => selectSourceReference(path, async filePath => { seen.push(filePath); return existing.has(filePath) ? { path: filePath } : undefined; });
  assert.equal((await choose(new Set([path, "a.cpp"])) ).reference.filePath, path);
  assert.deepEqual(seen.splice(0), [path]);
  assert.equal((await choose(new Set(["a.cpp::A::B", "a.cpp"])) ).reference.filePath, "a.cpp::A::B");
  assert.deepEqual(seen.splice(0), [path, "a.cpp::A::B"]);
  assert.equal((await choose(new Set(["a.cpp"])) ).reference.selector, "A::B::method");
  assert.deepEqual(seen.splice(0), [path, "a.cpp::A::B", "a.cpp", "a.cpp::A"]);
  await assert.rejects(() => choose(new Set(["a.cpp", "a.cpp::A"])), /file boundary is ambiguous/);
  assert.deepEqual(seen.splice(0), [path, "a.cpp::A::B", "a.cpp", "a.cpp::A"]);
  for (const message of ["EACCES", "cancelled", "canonical escape", "admission denied"]) {
    await assert.rejects(() => selectSourceReference(path, async filePath => { seen.push(filePath); throw Error(message); }), new RegExp(message));
    assert.deepEqual(seen.splice(0), [path]);
  }
  const many = "a.cpp::" + Array.from({ length: 19 }, (_, index) => `N${index}`).join("::");
  assert.equal(planSourceReference(many).recoveryOverflow, true);
  await assert.rejects(() => selectSourceReference(many, async filePath => { seen.push(filePath); }), /exceeds 16 candidates/);
  assert.deepEqual(seen.splice(0), [many, splitSourceReference(many).filePath]);
  for (const existing of [many, splitSourceReference(many).filePath]) {
    assert.equal((await selectSourceReference(many, async filePath => filePath === existing ? true : undefined)).reference.filePath, existing, "recovery cap must not reject literal/legacy requests");
  }
});

test("qualified symbols preserve exact native requests and source/hash/range refusals", async () => {
  const sourceText = "void Owner::method() {\n\n}\nnext\n";
  const { createHash } = await import("node:crypto");
  const sourceHash = createHash("sha256").update(sourceText).digest("hex");
  const lines = sourceText.trimEnd().split("\n");
  const base = { selector: "Owner::method,4-4", lines, display: "a.cpp", cwd: "/tmp", absolutePath: "/tmp/a.cpp", sourceText };
  const requests = [];
  const invoke = (data, selector = base.selector) => resolveSourceSelector({ ...base, selector, callNative: async request => { requests.push(request.args.name); return { structured: { data: { sourceHash, verified: true, found: true, name: "Owner::method", bodyStart: 1, bodyEnd: 3, ...data } } }; } });
  assert.deepEqual((await invoke({})).intervals, [{ start: 1, end: 4 }]);
  assert.deepEqual(requests.splice(0), ["Owner::method"]);
  for (const selector of ["2-2, Owner::method", "Owner::method , 2-2", " Owner::method ,2-2 "]) {
    assert.deepEqual((await invoke({}, selector)).intervals, [{ start: 1, end: 3 }]);
    assert.deepEqual(requests.splice(0), ["Owner::method"], "chunk padding must trim without dropping qualification");
  }
  for (const [data, error] of [[{ sourceHash: "0".repeat(64) }, /changed while resolving/], [{ verified: false }, /unavailable/], [{ found: false }, /was not found/], [{ ambiguous: true }, /is ambiguous/], [{ bodyEnd: 20 }, /range .* invalid/]]) {
    await assert.rejects(() => invoke(data), error);
    assert.deepEqual(requests.splice(0), ["Owner::method"]);
  }
  await assert.rejects(() => resolveSourceSelector({ ...base, selector: "Other::method", callNative: async request => { assert.equal(request.args.name, "Other::method"); return { structured: { data: { sourceHash, verified: true, found: false } } }; } }), /was not found/);
  for (const selector of ["Owner:method", "Owner:::method", "::method", "Owner::", "Owner::bad name", "Owner ::method", "Owner:: method"]) {
    await assert.rejects(() => resolveSourceSelector({ ...base, selector, callNative: async () => { throw Error("must not look up malformed identity"); } }), /unsupported selector/);
  }
});

test("registered Read qualified handoff preserves original rows, precedence and refusal authority", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "read-qualified-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = fileURLToPath(new URL("./fixtures/AddonModel.cpp", import.meta.url));
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import * as fs from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import { join } from 'node:path';
    const root = ${JSON.stringify(root)}, original = ${JSON.stringify(original)};
    const digest = text => createHash('sha256').update(text).digest('hex');
    const originalText = await fs.readFile(original, 'utf8');
    assert.equal(digest(originalText), 'ea77c976c2e4b5946ca7bd008f901e72afcfa8423cd0e4aec7545da1eb71f35d');
    const originalRows = originalText.split('\\n');
    assert.equal(originalRows[425], 'Napi::Value AddonModel::Tokenize(const Napi::CallbackInfo& info) {');
    for (const row of [431, 434, 436, 441]) assert.equal(originalRows[row - 1].trim(), '');
    assert.match(originalRows[432], /bool specialTokens/);
    assert.match(originalRows[443], /AddonModel::Detokenize/);
    const calls = [];
    let mode = 'found';
    mock.module(${JSON.stringify(new URL("../src/core/pi-nav-native.ts", import.meta.url).href)}, { namedExports: {
      callPiNav: async request => {
        const text = await fs.readFile(request.args.path, 'utf8');
        if (request.operation === 'pi_nav_read') return { structured: { data: { files: [{ sourceHash: digest(text), sections: [] }] } } };
        if (request.operation === 'pi_nav_outline') return { structured: { data: { entries: [], syntaxErrors: [] } } };
        calls.push(request.args.name);
        assert.equal(request.operation, 'pi_nav_symbol_range');
        const correct = request.args.name === (request.args.path === original ? 'AddonModel::Tokenize' : 'Owner::method');
        return { structured: { data: {
          verified: mode !== 'unsupported', sourceHash: mode === 'stale' ? '0'.repeat(64) : digest(text),
          found: correct, ambiguous: mode === 'ambiguous', name: request.args.name,
          bodyStart: request.args.path === original ? 426 : 1, bodyEnd: mode === 'invalid' ? 99999 : request.args.path === original ? 443 : text.trimEnd().split('\\n').length,
          all: [{ bodyStart: 1, bodyEnd: 3 }, { bodyStart: 5, bodyEnd: 7 }],
        } } };
      },
    } });
    const { registerReadTool } = await import(${JSON.stringify(new URL("../src/tools/read.ts", import.meta.url).href)});
    const { snapshots, computeTag } = await import(${JSON.stringify(new URL("../src/core/snapshot-store.ts", import.meta.url).href)});
    let tool;
    registerReadTool({ registerTool(value) { tool = value; } });
    const read = async path => {
      const result = await tool.execute('qualified', { path }, undefined, undefined, { cwd: root });
      return result.content[0].text;
    };
    for (const delimiter of [':', '::']) {
      const output = await read(original + delimiter + 'AddonModel::Tokenize');
      assert.match(output, /#[A-F0-9]{8}]/);
      const numbered = [...output.matchAll(/^(\\d+):(.*)$/gm)].map(match => [Number(match[1]), match[2]]);
      assert.deepEqual(numbered, Array.from({ length: 18 }, (_, index) => [426 + index, originalRows[425 + index]]), 'all 18 original rows including blanks, no Detokenize');
      const snapshot = snapshots.byTag(original, computeTag(originalText));
      assert.deepEqual([...snapshot.seenLines].sort((a, b) => a - b), Array.from({ length: 18 }, (_, index) => 426 + index));
    }
    await assert.rejects(() => read(original + '::OtherModel::Tokenize'), /was not found/);
    const mixed = await read(original + '::AddonModel::Tokenize,1-1');
    assert.match(mixed, /^1:/m);
    assert.match(mixed, /^443:}/m);
    await fs.mkdir(join(root, 'colon:dir'));
    const code = 'void Owner::method() {\\n\\n}\\n';
    await fs.writeFile(join(root, 'colon:dir/a.cpp'), code);
    for (const selector of ['2-2, Owner::method', 'Owner::method , 2-2']) {
      const output = await read('colon:dir/a.cpp::' + selector);
      assert.match(output, /^1:void Owner::method/m);
      assert.match(output, /^2:$/m);
      assert.match(output, /^3:}/m);
      assert.equal(calls.at(-1), 'Owner::method', 'registered Read preserves the complete qualified identity in both comma orders');
    }
    await fs.writeFile(join(root, 'README.md'), '---\\ntitle: Qualified\\ncode: colon:dir/a.cpp::Owner::method\\n---\\n# Qualified\\nbody\\n');
    assert.match(await read('README.md:6-6'), /Relationship selectors: valid=1 · invalid=0 · ambiguous=0 · unverified=0/);
    assert.match(await read('colon:dir/a.cpp::Owner::method'), /^2:$/m);
    assert.deepEqual(calls.slice(-1), ['Owner::method']);
    await fs.writeFile(join(root, 'a.cpp::Owner::method'), 'literal full path\\n');
    await fs.writeFile(join(root, 'a.cpp::Owner'), 'legacy prefix\\n');
    await fs.writeFile(join(root, 'a.cpp'), code);
    calls.length = 0;
    assert.match(await read('a.cpp::Owner::method'), /literal full path/);
    assert.deepEqual(calls, []);
    await fs.rm(join(root, 'a.cpp::Owner::method'));
    await assert.rejects(() => read('a.cpp::Owner::method'), /symbol "method" was not found/);
    assert.deepEqual(calls.splice(0), ['method'], 'selected legacy failure cannot retry a.cpp');
    await fs.rm(join(root, 'a.cpp::Owner'));
    await fs.mkdir(join(root, 'a.cpp::Owner'));
    await assert.rejects(() => read('a.cpp::Owner::method'), /is a directory/);
    assert.deepEqual(calls, []);
    await fs.rm(join(root, 'a.cpp::Owner'), { recursive: true });
    await fs.symlink(join(root, 'missing-destination'), join(root, 'a.cpp::Owner'));
    await assert.rejects(() => read('a.cpp::Owner::method'), { code: 'ENOENT' });
    assert.deepEqual(calls, [], 'dangling legacy symlink must not permit qualified recovery');
    await fs.rm(join(root, 'a.cpp::Owner'));
    await fs.writeFile(join(root, 'a.cpp::Owner'), code);
    await assert.rejects(() => read('a.cpp::Owner::Nested::method'), /file boundary is ambiguous/);
    assert.deepEqual(calls, []);
    await fs.rm(join(root, 'a.cpp::Owner'));
    for (const [failure, pattern] of [['stale', /changed while resolving/], ['unsupported', /unavailable/], ['ambiguous', /is ambiguous/], ['invalid', /range .* invalid/]]) {
      mode = failure;
      await assert.rejects(() => read('a.cpp::Owner::method'), pattern);
      assert.deepEqual(calls.splice(0), ['Owner::method']);
    }
    mode = 'found';
    const raw = await read('a.cpp::Owner::method::RaW');
    assert.equal(raw, code);
    await fs.writeFile(join(root, 'literal::RAW'), 'literal reserved suffix\\n');
    assert.match(await read('literal::RAW'), /literal reserved suffix/);
    await fs.writeFile(join(root, 'a.cpp:'), code);
    assert.match(await read('a.cpp:::Owner::method'), /void Owner::method/);
    await fs.writeFile(join(root, 'wide.cpp'), 'void Owner::method() {\\n' + ('x'.repeat(500) + '\\n').repeat(180) + '}\\n');
    const wide = await read('wide.cpp::Owner::method');
    assert.match(wide, /exceeds budget.*No edit hash was created/s);
    assert.doesNotMatch(wide, /#[A-F0-9]{8}]/);
    assert.equal(digest(await fs.readFile(original, 'utf8')), digest(originalText), 'dependency bytes stay pristine');
    console.log('qualified registered wrapper and original-byte rows verified; native transport controlled');
  `], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /original-byte rows verified/);
});

const TAG_RE = /^\[(.+)#([0-9A-F]{4,})\]/m;

function makePi() {
  const tools = new Map();
  return {
    registerTool(tool) { tools.set(tool.name, { ...tool, sourceInfo: { source: "jeito-codeweave-pi-test" } }); },
    on() {},
    getActiveTools() { return []; },
    getAllTools() { return [...tools.values()]; },
    tool(name) {
      const tool = tools.get(name);
      assert.ok(tool, `missing loaded tool ${name}`);
      return tool;
    },
  };
}

async function call(tool, params, cwd) {
  const result = await tool.execute(`test-${tool.name}`, params, undefined, undefined, { cwd });
  return result.content.map(part => part.type === "text" ? part.text : "").join("\n");
}

test("read reports invalid selector (not missing file) when the file exists", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-sel-"));
  await writeFile(join(cwd, "README.md"), "line one\nline two\nline three\n");

  await assert.rejects(
    () => call(pi.tool("read"), { path: "README.md:abc" }, cwd),
    (err) => {
      assert.match(err.message, /unsupported selector :abc for README\.md/);
      assert.doesNotMatch(err.message, /file not found/, "must not claim the file is missing when it exists");
      assert.match(err.message, /:START-END|:START\+COUNT|:raw/);
      return true;
    },
  );
});

test("read valid selectors still work and mint hashes only for shown source", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-sel-ok-"));
  await writeFile(join(cwd, "README.md"), "line one\nline two\nline three\n");

  const ranged = await call(pi.tool("read"), { path: "README.md:1-2" }, cwd);
  assert.match(ranged, TAG_RE);
  assert.match(ranged, /line one/);
  assert.match(ranged, /line two/);
  assert.doesNotMatch(ranged, /line three/);

  const raw = await call(pi.tool("read"), { path: "README.md:raw" }, cwd);
  assert.equal(raw, "line one\nline two\nline three\n");
  assert.doesNotMatch(raw, TAG_RE);
  const doubleColonRaw = await call(pi.tool("read"), { path: "README.md::raw" }, cwd);
  assert.equal(doubleColonRaw, raw);
});

test("read resolves code symbols with single or double colon and preserves exact-file precedence", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-code-symbol-"));
  await writeFile(join(cwd, "service.ts"), "export function test_func() {\n  return 1;\n}\n\nexport const arrow_func = () => 2;\n");
  await writeFile(join(cwd, "literal:target"), "literal colon filename\n");

  const single = await call(pi.tool("read"), { path: "service.ts:test_func" }, cwd);
  const double = await call(pi.tool("read"), { path: "service.ts::test_func" }, cwd);
  assert.match(single, /1:export function test_func\(\)/);
  assert.match(single, /3:}/);
  assert.doesNotMatch(single, /arrow_func/);
  assert.equal(single.replace(/#[0-9A-F]{8}/, "#TAG"), double.replace(/#[0-9A-F]{8}/, "#TAG"));

  const arrow = await call(pi.tool("read"), { path: "service.ts::arrow_func" }, cwd);
  assert.match(arrow, /5:export const arrow_func/);
  const literal = await call(pi.tool("read"), { path: "literal:target" }, cwd);
  assert.match(literal, /literal colon filename/);
});

test("read accepts permissive Markdown double-colon selectors and mixed ranges", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-markdown-alias-"));
  await writeFile(join(cwd, "guide.md"), "# Root\nintro\n## Child\nanswer\n# Other\nend\n");

  const output = await call(pi.tool("read"), { path: "guide.md::root/child/#2,6-6" }, cwd);
  assert.match(output, /3:## Child\n4:answer/);
  assert.match(output, /6:end/);
  assert.doesNotMatch(output, /5:# Other/);
});

test("missing Markdown parents suggest a current selector without guessing or granting rows", async t => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-markdown-parent-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "guide.md"), "# Root\n## Middle\n### Child\nanswer\n");
  await assert.rejects(() => call(pi.tool("read"), { path: "guide.md::root/child#3" }, cwd), error => {
    assert.match(error.message, /Current selector for that heading: root\/middle\/child#3/);
    assert.match(error.message, /structure was inspected; no requested section was returned/);
    assert.doesNotMatch(error.message, TAG_RE);
    return true;
  });
  const corrected = await call(pi.tool("read"), { path: "guide.md::root/middle/child#3" }, cwd);
  assert.match(corrected, /3:### Child\n4:answer/);
  await writeFile(join(cwd, "guide.md"), "# Root\n## One\n### Child\nfirst\n## Two\n### Child\nsecond\n");
  await assert.rejects(() => call(pi.tool("read"), { path: "guide.md::root/child#3" }, cwd), error => {
    assert.match(error.message, /More than one current section has that heading/);
    assert.doesNotMatch(error.message, /Current selector for that heading:/);
    return true;
  });
});

test("read refuses ambiguous code symbols with current candidate ranges", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-code-ambiguous-"));
  await writeFile(join(cwd, "service.ts"), "class A { run() { return 1; } }\nclass B { run() { return 2; } }\n");
  await assert.rejects(
    () => call(pi.tool("read"), { path: "service.ts::run" }, cwd),
    /1\.\.1, 2\.\.2/,
  );
});

test("read explicit bounded selectors above default summary budget still mint hashes when safely bounded", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-sel-wide-"));
  const wideLine = `${"x".repeat(150)}\n`;
  await writeFile(join(cwd, "wide.md"), wideLine.repeat(180));

  const output = await call(pi.tool("read"), { path: "wide.md:1-180" }, cwd);
  assert.match(output, TAG_RE);
  assert.match(output, /1:xxx/);
  assert.match(output, /180:xxx/);
  assert.doesNotMatch(output, /exceeds budget/);
});

test("read explicit bounded selectors over 45 KB stream a safe complete-line prefix with partial authority", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-sel-too-wide-"));
  const veryWideLine = `${"y".repeat(500)}\n`;
  await writeFile(join(cwd, "too-wide.md"), veryWideLine.repeat(180));

  const output = await call(pi.tool("read"), { path: "too-wide.md:1-180" }, cwd);
  assert.ok(Buffer.byteLength(output, "utf8") <= 45_000);
  assert.match(output, TAG_RE);
  assert.match(output, /Delivered lines 1\.\.\d+ of 180 \(\[#[0-9A-F]{8}\]\); continue: read\("too-wide\.md:\d+\.\.180"\)/);
  assert.doesNotMatch(output, /No edit hash was created/);
});

test("read exposes Markdown frontmatter once per session and falls back to title and description", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-frontmatter-"));
  await writeFile(join(cwd, "README.md"), "---\ntitle: Demo\ndescription: First exposure context.\ntags: [demo]\n---\n# Demo\n\n## Install\nRun it.\n");

  const first = await call(pi.tool("read"), { path: "README.md:demo/install#2" }, cwd);
  assert.match(first, /1:---\n2:title: Demo\n3:description: First exposure context\.\n4:tags: \[demo\]\n5:---/);
  assert.match(first, /8:## Install/);

  const second = await call(pi.tool("read"), { path: "README.md:demo#1" }, cwd);
  assert.doesNotMatch(second, /title: Demo|description: First exposure context|tags: \[demo\]/);

  await writeFile(join(cwd, "large.md"), `---\ntitle: Large metadata\ndescription: Keep only these fields.\nfiller: "${"x".repeat(9_000)}"\n---\n# Large\n\n## Target\nBody.\n`);
  const fallback = await call(pi.tool("read"), { path: "large.md:large/target#2" }, cwd);
  assert.match(fallback, /2:title: Large metadata\n3:description: Keep only these fields\./);
  assert.doesNotMatch(fallback, /filler:/);
  assert.match(fallback, /8:## Target/);
});

test("read re-exposes frontmatter only when its digest changes", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-frontmatter-digest-"));
  const path = join(cwd, "guide.md");
  await writeFile(path, "---\ntitle: Version one\ndescription: Stable metadata.\n---\n# Guide\nBody one.\n");

  assert.match(await call(pi.tool("read"), { path: "guide.md:guide#1" }, cwd), /2:title: Version one/);
  assert.doesNotMatch(await call(pi.tool("read"), { path: "guide.md:guide#1" }, cwd), /title: Version one/);
  await writeFile(path, "---\ntitle: Version one\ndescription: Stable metadata.\n---\n# Guide\nBody two.\n");
  assert.doesNotMatch(await call(pi.tool("read"), { path: "guide.md:guide#1" }, cwd), /title: Version one/);
  await writeFile(path, "---\ntitle: Version two\ndescription: Stable metadata.\n---\n# Guide\nBody two.\n");
  assert.match(await call(pi.tool("read"), { path: "guide.md:guide#1" }, cwd), /2:title: Version two/);
  assert.doesNotMatch(await call(pi.tool("read"), { path: "guide.md:guide#1" }, cwd), /title: Version two/);
});

test("multi-file read gives every Markdown file its own 300-token metadata allowance", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-frontmatter-fair-"));
  const paths = [];
  for (let index = 1; index <= 8; index++) {
    const path = `guide-${index}.md`;
    paths.push(`${path}:guide-${index}#1`);
    await writeFile(join(cwd, path), `---\ntitle: Guide ${index}\ndescription: ${String(index).repeat(1_080)}\n---\n# Guide ${index}\nBody.\n`);
  }

  const output = await call(pi.tool("read"), { paths }, cwd);
  for (let index = 1; index <= 8; index++) assert.match(output, new RegExp(`2:title: Guide ${index}\\n3:description: ${index}{1080}`));
});

test("required title and description rows remain exact when they exceed the metadata allowance", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-frontmatter-required-"));
  const description = "z".repeat(1_500);
  await writeFile(join(cwd, "guide.md"), `---\ntitle: Oversized required metadata\ndescription: ${description}\nfiller: hidden\n---\n# Guide\nBody.\n`);

  const output = await call(pi.tool("read"), { path: "guide.md:guide#1" }, cwd);
  assert.match(output, new RegExp(`2:title: Oversized required metadata\\n3:description: z{1500}`));
  assert.doesNotMatch(output, /filler: hidden/);
});

test("read validates visible frontmatter selectors through the same direct-read contract", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-frontmatter-relations-"));
  await writeFile(join(cwd, "target.ts"), "export function work() {\n  return 1;\n}\n");
  await writeFile(join(cwd, "ambiguous.ts"), "class A { run() {} }\nclass B { run() {} }\n");
  await writeFile(join(cwd, "guide.md"), "# Root\n\n## Child\nAnswer.\n");
  await writeFile(join(cwd, "README.md"), `---\ntitle: Relations\ndescription: Selector validation.\ncode:\n  - target.ts::work\n  - target.ts::missing\n  - ambiguous.ts::run\nrelated:\n  - guide.md::root/child/#2\n  - https://example.com/policy\n---\n# Relations\n\n## Target\nBody.\n`);

  const output = await call(pi.tool("read"), { path: "README.md:relations/target#2" }, cwd);
  assert.match(output, /code:\n5:  - target\.ts::work/);
  assert.match(output, /Relationship selectors: valid=2 · invalid=1 · ambiguous=1 · unverified=1/);
  assert.match(output, /target\.ts::missing .*symbol "missing" was not found/);
  assert.match(output, /ambiguous\.ts::run .*ambiguous/);

  const direct = await call(pi.tool("read"), { path: "target.ts::work" }, cwd);
  assert.match(direct, /1:export function work/);
  const repeated = await call(pi.tool("read"), { path: "README.md:relations#1" }, cwd);
  assert.doesNotMatch(repeated, /Relationship selectors:/);
});

test("frontmatter relationships resolve from the nearest nested package root", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-frontmatter-package-root-"));
  const packageRoot = join(cwd, "extensions", "feature");
  await mkdir(join(packageRoot, "docs"), { recursive: true });
  await mkdir(join(packageRoot, "src"), { recursive: true });
  await writeFile(join(packageRoot, "package.json"), '{"name":"feature"}\n');
  await writeFile(join(packageRoot, "src", "target.ts"), "export function work() { return 1; }\n");
  await writeFile(join(packageRoot, "docs", "guide.md"), "---\ntitle: Nested package\ndescription: Package-relative relationship.\ncode:\n  - src/target.ts::work\n---\n# Guide\n");

  const output = await call(pi.tool("read"), { path: "extensions/feature/docs/guide.md:guide#1" }, cwd);
  assert.match(output, /Relationship selectors: valid=1 · invalid=0 · ambiguous=0 · unverified=0/);
});

test("read missing file with a valid selector still reports file not found", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-sel-missing-"));
  await assert.rejects(() => call(pi.tool("read"), { path: "ghost.ts:1-2" }, cwd), /file not found: ghost\.ts/);
});

test("read missing file with an invalid suffix reports file not found, not a selector error", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-sel-missing2-"));
  // neither "ghost.ts" nor any prefix exists, so this is genuinely missing
  await assert.rejects(
    () => call(pi.tool("read"), { path: "ghost.ts:abc" }, cwd),
    (err) => {
      assert.match(err.message, /file not found: ghost\.ts/);
      assert.doesNotMatch(err.message, /not a valid selector/);
      return true;
    },
  );
});

test("authored frontmatter extraction preserves item sites independently of old display exposure", () => {
  const source = '---\ncode:\n  - "src/a.ts::work"\n  - src/b.ts\nrelated: [docs/one.md, "docs/two.md"]\n---\n# Guide';
  const lines = source.split("\n");
  const state = createMarkdownFrontmatterExposureState();
  const params = { path: "guide.md", lines, canonicalPath: "/guide.md", exposureState: state, maxBytes: 10_000 };
  const first = selectMarkdownFrontmatter(params);
  const references = extractMarkdownFrontmatterRelationships(lines);
  assert.equal(first.status, "full");
  assert.deepEqual(first.relationships, references.map(({ field, value }) => ({ field, value })));
  assert.deepEqual(references.map(item => item.interval), [{ start: 3, end: 3 }, { start: 4, end: 4 }, { start: 5, end: 5 }, { start: 5, end: 5 }]);
  assert.deepEqual(references.map(item => source.slice(item.startOffset, item.endOffset)), ['"src/a.ts::work"', 'src/b.ts', 'docs/one.md', '"docs/two.md"']);
  commitMarkdownFrontmatterExposure(state, params.canonicalPath, first.digest);
  assert.equal(selectMarkdownFrontmatter(params).status, "already_seen");
  assert.deepEqual(selectMarkdownFrontmatter(params).relationships, [], "protected display behavior remains unchanged");
  assert.deepEqual(extractMarkdownFrontmatterRelationships(lines), references);
});

test("hidden README metadata keeps exact rows, relationship offsets and first exposure", async t => {
  const source = '<!--\n---\ntitle: Guide\ncode: ["src/a.ts::work"]\n---\n-->\n\n# Guide\nBody\n';
  const lines = source.trimEnd().split("\n");
  const state = createMarkdownFrontmatterExposureState();
  const params = { path: "README.md", lines, canonicalPath: "/README.md", exposureState: state, maxBytes: 10_000 };
  const first = selectMarkdownFrontmatter(params);
  assert.equal(first.status, "full");
  assert.deepEqual(first.intervals, [{ start: 1, end: 6 }]);
  const reference = extractMarkdownFrontmatterRelationships(lines, "README.md")[0];
  assert.equal(reference.interval.start, 4);
  assert.equal(source.slice(reference.startOffset, reference.endOffset), '"src/a.ts::work"');
  assert.equal(selectMarkdownFrontmatter({ ...params, path: "other.md" }).status, "absent");
  assert.equal(selectMarkdownFrontmatter({ ...params, lines: ['<!--', '---', 'title: "leaks --> after"', '---', '-->'], canonicalPath: '/invalid-README.md' }).status, "absent");
  commitMarkdownFrontmatterExposure(state, params.canonicalPath, first.digest);
  assert.equal(selectMarkdownFrontmatter(params).status, "already_seen");
  const cwd = await mkdtemp(join(tmpdir(), "read-hidden-readme-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "README.md"), source);
  const read = await renderRead({ cwd, path: "README.md:8-9", frontmatterExposureState: createMarkdownFrontmatterExposureState(), frontmatterMaxBytes: 10_000 });
  assert.match(read.text, /1:<!--\n2:---\n3:title: Guide/);
  assert.match(read.text, /6:-->/);
});

test("authored references gate content reads and use only the injected selector transport", async (t) => {
  const scratch = fileURLToPath(new URL("../../../.tmp/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const root = await realpath(await mkdtemp(join(scratch, "authored-references-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "feature");
  await mkdir(join(packageRoot, "docs"), { recursive: true });
  await mkdir(join(packageRoot, "src"));
  await mkdir(join(root, "foreign"));
  await writeFile(join(packageRoot, "package.json"), '{"name":"feature"}');
  await writeFile(join(packageRoot, "src/target.ts"), "export function work() {\n  return 1;\n}\n");
  await writeFile(join(packageRoot, "src/large.ts"), "export function large() {\n" + "  // current source padding\n".repeat(3000) + "}\n");
  await writeFile(join(packageRoot, "docs/guide.md"), "# Guide\nAn authored reference.\n");
  await writeFile(join(root, "foreign/secret.ts"), "excluded content\n");
  // A subprocess confines module poisoning to this test; existing default-read tests stay real.
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import * as fs from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import { join } from 'node:path';
    const root = ${JSON.stringify(root)};
    const owner = join(root, 'feature/docs/guide.md');
    const target = join(root, 'feature/src/target.ts');
    const digest = bytes => createHash('sha256').update(bytes).digest('hex');
    const ownerHash = digest(await fs.readFile(owner));
    const targetHash = digest(await fs.readFile(target));
    const largePath = join(root, 'feature/src/large.ts');
    const largeHash = digest(await fs.readFile(largePath));
    let opens = 0, defaultCalls = 0;
    const calls = [];
    const { default: ignoredDefault, ...fsExports } = fs;
    let boundedMode, boundedReads = 0, boundedBytes = 0, boundedCapacity = 0, boundedSize = 0;
    mock.module('node:fs/promises', { namedExports: { ...fsExports, async open(...args) {
      opens++;
      const handle = await fs.open(...args);
      if (args[0] === target && boundedMode) {
        const read = handle.read.bind(handle);
        handle.readFile = () => { throw Error('POISON: unbounded target readFile'); };
        handle.read = async (buffer, offset, length, position) => {
          assert.equal(buffer.length, boundedSize + 1, 'allocation must stay at admitted size plus one sentinel');
          assert.equal(position, boundedBytes, 'short reads must advance by actual bytes read');
          boundedCapacity = Math.max(boundedCapacity, buffer.length);
          if (boundedReads++ === 0) {
            if (boundedMode === 'grow') await fs.appendFile(target, 'x'.repeat(1024 * 1024));
            if (boundedMode === 'truncate') await fs.truncate(target, 1);
          }
          const result = await read(buffer, offset, Math.min(length, 3), position);
          boundedBytes += result.bytesRead;
          return result;
        };
      }
      return handle;
    } } });
    mock.module(${JSON.stringify(new URL("../src/core/pi-nav-native.ts", import.meta.url).href)}, { namedExports: {
      callPiNav() { defaultCalls++; throw Error('POISON: installed/default transport reached'); },
    } });
    const { resolveAuthoredDocumentationReference: resolveReference } = await import(${JSON.stringify(new URL("../src/core/frontmatter-relationships.ts", import.meta.url).href)});
    const { resolveSourceSelector } = await import(${JSON.stringify(new URL("../src/core/source-selector.ts", import.meta.url).href)});
    const site = { path: owner, sourceHash: ownerHash, interval: { start: 2, end: 2 } };
    let mode = 'valid';
    const callNative = async request => {
      calls.push(request);
      assert.equal(request.root, root, 'captured root must be the admitted project, not the nested reference package');
      assert.ok(request.args.path.startsWith('feature/'), 'captured labels must be project-relative');
      assert.deepEqual(Object.keys(request.args.capturedSource), ['text']);
      const capturedHash = digest(request.args.capturedSource.text);
      if (mode === 'cancel') { controller.abort(); }
      if (mode === 'unavailable') throw Error('captured_source_v1 unavailable');
      const proof = { basis: mode === 'basis' ? 'current' : 'supplied', suppliedSourceHash: mode === 'stale' ? '0'.repeat(64) : capturedHash };
      if (request.operation === 'pi_nav_read') {
        assert.equal(request.args.path, 'feature/docs/guide.md');
        assert.equal(capturedHash, ownerHash);
        const file = { path: request.args.path, totalLines: 2, sections: [{ selector: 'guide#1', title: 'Guide', level: 1, headingStartLine: 1, subtreeEndLine: 2 }] };
        return { structured: { data: mode === 'legacy' ? { files: [{ ...file, sourceHash: ownerHash }] } : { ...proof, files: [file] } } };
      }
      assert.equal(request.operation, 'pi_nav_symbol_range');
      assert.equal('symbol' in request.args, false, 'native symbol parameter is name');
      if (mode === 'mutate') await fs.writeFile(target, 'export function work() { return 2; }\\n');
      if (mode === 'swap') { await fs.unlink(target); await fs.symlink(join(root, 'foreign/secret.ts'), target); }
      const definition = { bodyStart: 1, bodyEnd: request.args.path === 'feature/src/large.ts' ? 3002 : 3, kind: 'function', name: request.args.name };
      if (mode === 'legacy') return { structured: { data: { sourceHash: capturedHash, verified: true, found: true, ...definition } } };
      return { structured: { data: { ...proof, path: request.args.path,
        status: ['ambiguous', 'absent', 'unsupported'].includes(mode) ? mode : 'found', definition,
        candidates: [{ bodyStart: 1, bodyEnd: 3 }, { bodyStart: 7, bodyEnd: 9 }],
      } } };
    };
    const base = { projectRoot: root, admit: () => true, callNative };
    const run = (value, form = 'frontmatter', extra = {}) => resolveReference({ ...base, reference: { value, form, site }, ...extra });
    const fileMention = await run('src/target.ts');
    assert.equal(fileMention.status, 'valid');
    assert.equal(fileMention.target.kind, 'file');
    assert.equal(fileMention.target.path, target);
    assert.equal(fileMention.target.sourceHash, targetHash);
    assert.equal(fileMention.claim, 'unverified');
    assert.deepEqual(fileMention.reference.site, site);
    assert.deepEqual((await run('../src/target.ts', 'markdown')).target, fileMention.target);
    assert.equal((await run('src/target.ts', 'markdown')).status, 'invalid', 'URL base must not silently become package root');
    assert.equal((await run('#guide', 'markdown')).status, 'unverified', 'standard fragments are not hierarchical selectors');
    const selected = await run('src/target.ts::work', 'project');
    assert.equal(selected.status, 'valid');
    assert.equal(selected.target.kind, 'selection');
    assert.deepEqual(selected.target.intervals, [{ start: 1, end: 3 }]);
    assert.equal(calls.at(-1).args.path, 'feature/src/target.ts');
    assert.equal(calls.at(-1).args.capturedSource.text, await fs.readFile(target, 'utf8'));
    assert.equal(calls.at(-1).args.name, 'work');
    await fs.writeFile(join(root, 'feature/src/target.cpp'), 'void Owner::method() {\\n\\n}\\n');
    for (const delimiter of [':', '::']) {
      for (const selector of ['Owner::method,2-2', '2-2, Owner::method', 'Owner::method , 2-2']) {
        const qualified = await run('src/target.cpp' + delimiter + selector);
        assert.equal(qualified.status, 'valid');
        assert.equal(qualified.target.selector, selector);
        assert.deepEqual(qualified.target.intervals, [{ start: 1, end: 3 }]);
        assert.equal(calls.at(-1).args.name, 'Owner::method');
        assert.equal(calls.at(-1).args.path, 'feature/src/target.cpp');
      }
    }
    for (const failure of ['stale', 'unsupported', 'ambiguous', 'absent']) {
      mode = failure;
      const refused = await run('src/target.cpp::OtherOwner::method');
      assert.equal(refused.status, failure === 'ambiguous' ? 'ambiguous' : failure === 'absent' ? 'invalid' : 'unverified');
      assert.equal(refused.target, undefined);
      assert.equal(calls.at(-1).args.name, 'OtherOwner::method');
    }
    mode = 'valid';
    const markdown = await run('docs/guide.md::guide#1');
    assert.equal(markdown.status, 'valid');
    assert.deepEqual(markdown.target.intervals, [{ start: 1, end: 2 }]);
    assert.equal(calls.at(-1).operation, 'pi_nav_read');
    const large = await run('src/large.ts::large');
    assert.equal(large.status, 'valid', 'rendered size is not resolution validity');
    assert.deepEqual(large.target.intervals, [{ start: 1, end: 3002 }]);
    assert.ok((await fs.stat(largePath)).size > 64000);

    await fs.mkdir(join(root, '.git')); // Existing detection prefers Git roots over nested package markers.
    const selectorParams = { selector: 'work', lines: (await fs.readFile(target, 'utf8')).trimEnd().split('\\n'), display: target, cwd: join(root, 'feature'), absolutePath: target, sourceText: await fs.readFile(target, 'utf8') };
    const defaultRequests = [];
    await resolveSourceSelector({ ...selectorParams, callNative: async request => {
      defaultRequests.push(request);
      return { structured: { data: { sourceHash: targetHash, verified: true, found: true, bodyStart: 1, bodyEnd: 3, name: 'work', kind: 'function' } } };
    } });
    assert.deepEqual(defaultRequests[0].args, { path: target, name: 'work' }, 'sourceText presence must not opt normal reads into captured mode');
    assert.equal(defaultRequests[0].root, root);
    await resolveSourceSelector({ ...selectorParams, selector: 'guide#1', lines: ['# Guide', 'An authored reference.'], display: owner, absolutePath: owner, sourceText: await fs.readFile(owner, 'utf8'), callNative: async request => {
      defaultRequests.push(request);
      return { structured: { data: { files: [{ sourceHash: ownerHash, sections: [{ selector: 'guide#1', title: 'Guide', level: 1, headingStartLine: 1, subtreeEndLine: 2 }] }] } } };
    } });
    assert.deepEqual(defaultRequests[1].args, { path: owner, markdownStructure: true, includeSections: true });
    assert.deepEqual(await resolveSourceSelector({ ...selectorParams, selector: '2-3', capturedSourceRoot: root, callNative: () => { throw Error('line ranges must not invoke native'); } }), { intervals: [{ start: 2, end: 3 }], context: [] });
    for (const failure of ['basis', 'stale', 'legacy', 'unavailable']) {
      mode = failure;
      for (const reference of ['src/target.ts::work', 'docs/guide.md::guide#1']) {
        const previousCalls = calls.length;
        const refused = await run(reference);
        assert.equal(refused.status, 'unverified', failure + ': ' + reference);
        assert.equal(refused.target, undefined);
        assert.equal(refused.reference.value, reference);
        assert.equal(calls.length, previousCalls + 1, 'captured refusal must never retry path-backed');
      }
    }
    mode = 'absent';
    assert.equal((await run('src/target.ts::missing')).status, 'invalid');
    mode = 'unsupported';
    assert.equal((await run('src/target.ts::work')).status, 'unverified');
    mode = 'valid';

    // One bounded-read scenario: short-read control, growth sentinel, then premature EOF.
    const originalTarget = await fs.readFile(target);
    boundedSize = originalTarget.length;
    for (const reading of ['short', 'grow', 'truncate']) {
      boundedMode = reading;
      boundedReads = boundedBytes = boundedCapacity = 0;
      const nativeCallsBefore = calls.length;
      const result = await run('src/target.ts');
      assert.equal(boundedCapacity, boundedSize + 1);
      assert.ok(boundedReads > 1, 'legal short reads must be looped, not mistaken for EOF');
      assert.equal(calls.length, nativeCallsBefore);
      if (reading === 'short') {
        assert.equal(result.status, 'valid');
        assert.equal(result.target.sourceHash, targetHash, 'whole-file hash requires the complete short-read loop');
        assert.equal(boundedBytes, boundedSize);
      } else {
        assert.equal(result.status, 'unverified');
        assert.equal(result.target, undefined, 'changed content must not receive a whole-file hash');
        assert.match(result.reason, /changed while reading/);
        assert.equal(boundedBytes, reading === 'grow' ? boundedSize + 1 : 1);
      }
      boundedMode = undefined;
      await fs.writeFile(target, originalTarget);
    }

    const noRead = async action => {
      const previousOpens = opens, previousCalls = calls.length;
      const result = await action();
      assert.notEqual(result.status, 'valid');
      assert.equal(opens, previousOpens, 'blocked target must not be opened for content');
      assert.equal(calls.length, previousCalls, 'blocked target must not reach native resolution');
      return result;
    };
    assert.equal((await noRead(() => run('../../../outside.cpp::Owner::method'))).status, 'invalid', 'lexical escape stays invalid before probing content');
    await noRead(() => run('src/target.cpp::Owner::method', 'project', { admit: request => request.role === 'document' }));
    await fs.symlink('/etc/hosts', join(root, 'feature/src/escape.cpp'));
    await noRead(() => run('src/escape.cpp::Owner::method'));
    await fs.writeFile(join(root, 'feature/src/target.cpp::Owner'), 'legacy winner');
    await noRead(() => run('src/target.cpp::Owner::method', 'project', { admit: request => request.role === 'document' || request.path.endsWith('target.cpp') }));
    assert.equal((await noRead(() => run('src/target.cpp::Owner::Nested::method'))).status, 'ambiguous');
    await fs.unlink(join(root, 'feature/src/target.cpp::Owner'));
    await fs.symlink(join(root, 'missing-destination'), join(root, 'feature/src/target.cpp::Owner'));
    await noRead(() => run('src/target.cpp::Owner::method'));
    assert.equal((await noRead(() => run('src/target.cpp::Owner::Nested::method'))).status, 'ambiguous', 'dangling recovered prefix still competes');
    await fs.unlink(join(root, 'feature/src/target.cpp::Owner'));
    await noRead(() => run('src/target.cpp::Owner:::method'));
    assert.equal((await noRead(() => run('../src/target.cpp#Owner::method', 'markdown'))).status, 'unverified');
    const denied = await noRead(() => run('src/target.ts::work', 'project', { admit: request => request.role === 'document' }));
    assert.match(denied.reason, /not admitted/);
    await noRead(() => run('../foreign/secret.ts', 'project', { admit: request => !request.path.includes('/foreign/') }));
    await fs.symlink(join(root, 'foreign/secret.ts'), join(root, 'feature/src/foreign.ts'));
    await noRead(() => run('src/foreign.ts::secret', 'project', { admit: request => !request.path.includes('/foreign/') }));
    await fs.symlink('/etc/hosts', join(root, 'feature/src/escape.ts'));
    assert.match((await noRead(() => run('src/escape.ts'))).reason, /escapes/);
    await noRead(() => run('src/target.ts::work', 'project', { admit: () => false }));
    await fs.writeFile(join(root, 'feature/src/race.ts'), 'admitted before swap');
    await noRead(() => run('src/race.ts::work', 'project', { admit: async request => {
      if (request.role === 'target') { await fs.unlink(request.path); await fs.symlink(join(root, 'foreign/secret.ts'), request.path); }
      return true;
    } }));

    mode = 'ambiguous';
    assert.equal((await run('src/target.ts::work')).status, 'ambiguous');
    mode = 'stale';
    const stale = await run('src/target.ts::work');
    assert.equal(stale.status, 'unverified');
    assert.equal(stale.target, undefined);
    mode = 'mutate';
    assert.equal((await run('src/target.ts::work')).status, 'unverified');
    await fs.writeFile(target, 'export function work() {\\n  return 1;\\n}\\n');
    mode = 'swap';
    const beforeSwapCalls = calls.length;
    const swapped = await run('src/target.ts::work');
    assert.equal(swapped.status, 'unverified');
    assert.equal(swapped.target, undefined);
    assert.equal(calls.length, beforeSwapCalls + 1);
    assert.equal(digest(calls.at(-1).args.capturedSource.text), targetHash, 'request carries pinned bytes, not replacement pathname content');
    await fs.unlink(target);
    await fs.writeFile(target, 'export function work() {\\n  return 1;\\n}\\n');
    const controller = new AbortController();
    mode = 'cancel';
    await assert.rejects(() => run('src/target.ts::work', 'project', { signal: controller.signal }), { name: 'AbortError' });
    const previousOpens = opens;
    await assert.rejects(() => run('src/target.ts', 'project', { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(opens, previousOpens);
    assert.equal(defaultCalls, 0, 'neither code nor Markdown selector branch may hit the poisoned default');
    assert.deepEqual(new Set(calls.map(item => item.operation)), new Set(['pi_nav_symbol_range', 'pi_nav_read']));
    console.log('association admission, bases, identity, both injected branches, large range, drift and cancellation verified');
  `], { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /association admission, bases, identity/);
});

test("read keeps numeric range multi-selectors on one file while still splitting comma-packed multi-file paths", async () => {
  const pi = makePi();
  jeitoCodeweavePiExtension(pi);
  const cwd = await mkdtemp(join(tmpdir(), "read-split-multi-"));
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`);
  await writeFile(join(cwd, "file.md"), `${lines.join("\n")}\n`);
  await writeFile(join(cwd, "code.ts"), [
    ...Array.from({ length: 10 }, (_, i) => `// pad ${i + 1}`),
    "function splitMultiFilePaths(raw: string) {",
    "  return raw;",
    "}",
    ...Array.from({ length: 100 }, (_, i) => `const v${i + 14} = ${i + 14};`),
  ].join("\n") + "\n");
  await writeFile(join(cwd, "a.ts"), "a1\na2\na3\n");
  await writeFile(join(cwd, "b.ts"), "b1\nb2\nb3\n");

  const rawChunks = await pi.tool("read").execute("test-raw-chunks", { path: "file.md:33..35,249..251:raw" }, undefined, undefined, { cwd });
  assert.equal(rawChunks.details.files, undefined, "single-file numeric range chunks must not split into batch read");
  assert.equal(rawChunks.details.raw, true);
  const rawText = rawChunks.content[0].text;
  assert.match(rawText, /line 33/);
  assert.match(rawText, /line 249/);
  assert.doesNotMatch(rawText, /file not found/i);

  const symAndRange = await pi.tool("read").execute("test-sym-range", { path: "code.ts::splitMultiFilePaths,96..98" }, undefined, undefined, { cwd });
  assert.equal(symAndRange.details.files, undefined, "symbol + numeric range chunk must stay a single-file read");
  const symText = symAndRange.content[0].text;
  assert.match(symText, /function splitMultiFilePaths/);
  assert.match(symText, /96:const v96 = 96;/);
  assert.doesNotMatch(symText, /file not found/i);

  const packedFiles = await pi.tool("read").execute("test-packed-files", { path: "a.ts:1..2,b.ts:2..3" }, undefined, undefined, { cwd });
  assert.ok(Array.isArray(packedFiles.details.files), "comma-packed distinct files must still split into a batch read");
  assert.equal(packedFiles.details.files.length, 2);
  const packedText = packedFiles.content[0].text;
  assert.match(packedText, /1:a1/);
  assert.match(packedText, /2:b2/);
});
