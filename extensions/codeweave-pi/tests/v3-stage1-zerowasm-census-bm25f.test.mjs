import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { enumerateNavigationCorpus } from "../src/core/navigation-corpus-policy.ts";
import { callPiNav } from "../src/core/pi-nav-native.ts";
import { isEphemeralWorktreePath, isUnsafePreparationRoot } from "../src/core/project-root.ts";
import {
  resolveStructuralBlocks,
  resolveSyntaxDiagnostics,
  shutdownStructuralBlockResolver,
} from "../src/core/structural-block-resolver.ts";

test("(a) native pi_nav_outline resolves blocks & syntax with zero worker process and <20ms warm parse", async t => {
  t.after(() => shutdownStructuralBlockResolver());
  const samples = [
    ["stage1.ts", "export function compute(x: number) {\n  return x * 2;\n}\n", "export const broken: number = ;\n", "function"],
    ["stage1.rs", "pub fn compute(x: i32) -> i32 {\n  x * 2\n}\n", "pub fn broken( { }\n", "function"],
    ["stage1.py", "def compute(x):\n    return x * 2\n", "def broken(:\n    pass\n", "function"],
    ["stage1.go", "package main\nfunc compute(x int) int {\n  return x * 2\n}\n", "package main\nfunc broken( {\n}\n", "function"],
    ["stage1.md", "# Overview\nSome body text.\n## Details\nMore body text.\n", "# Valid heading\n", "heading"],
  ];

  for (const [file, cleanSource, brokenSource, expectedKind] of samples) {
    const cold = await resolveStructuralBlocks({ path: file, text: cleanSource, timeoutMs: 5_000 });
    assert.ok(cold, `${file} cold outline failed`);
    assert.equal(cold.workerPid, undefined, `${file} must not spawn a child worker`);
    assert.ok(
      cold.blocks.some(b => b.kind === expectedKind && b.end > b.start && b.parser === "pi-nav-native"),
      `${file}: unexpected blocks ${JSON.stringify(cold.blocks)}`,
    );

    const warmStart = performance.now();
    const warm = await resolveStructuralBlocks({ path: file, text: cleanSource, timeoutMs: 5_000 });
    const warmMs = performance.now() - warmStart;
    assert.ok(warm);
    assert.equal(warm.workerPid, undefined);
    assert.equal(warm.cache, "hit");
    assert.ok(warmMs < 20, `${file} warm parse took ${warmMs.toFixed(2)}ms (>= 20ms)`);

    const cleanDiag = await resolveSyntaxDiagnostics({ path: file, text: cleanSource, timeoutMs: 5_000 });
    assert.ok(cleanDiag);
    assert.equal(cleanDiag.workerPid, undefined);
    assert.deepEqual(cleanDiag.diagnostics, [], `${file} clean source had diagnostics`);

    if (!file.endsWith(".md")) {
      const brokenDiag = await resolveSyntaxDiagnostics({ path: file, text: brokenSource, timeoutMs: 5_000 });
      assert.ok(brokenDiag);
      assert.equal(brokenDiag.workerPid, undefined);
      assert.ok(brokenDiag.diagnostics.length > 0, `${file} broken source should report syntax diagnostics`);
    }
  }
});

test("(b) 5,000-file synthetic repo census succeeds with zero 240 KiB transport crashes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-nav-stage1-census-")));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dirCount = 50;
  const filesPerDir = 100;
  await Promise.all(
    Array.from({ length: dirCount }, async (_, d) => {
      const sub = join(root, `packages/pkg-${String(d).padStart(2, "0")}/src`);
      await mkdir(sub, { recursive: true });
      await Promise.all(
        Array.from({ length: filesPerDir }, (_, f) =>
          writeFile(
            join(sub, `module_${String(f).padStart(3, "0")}.ts`),
            `export const v_${d}_${f} = ${d * 1000 + f};\n`,
          ),
        ),
      );
    }),
  );

  const started = performance.now();
  const census = await enumerateNavigationCorpus(root, "code", callPiNav, { timeoutMs: 25_000 });
  const elapsedMs = performance.now() - started;

  assert.equal(census.files.length, 5_000, `expected 5,000 admitted files, got ${census.files.length}`);
  assert.equal(census.binaryFiles, 0);
  t.diagnostic(`5,000-file native census + parallel binary filter completed in ${elapsedMs.toFixed(1)}ms`);
});

test("(c) 2-permit concurrent Promise.all (8 parallel callPiNav + 1 aborted mid-queue) resolves cleanly without starvation", async t => {
  const roots = await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const dir = await realpath(await mkdtemp(join(tmpdir(), `pi-nav-stage1-sem-${i}-`)));
      await writeFile(join(dir, `f${i}.ts`), `export function fn${i}() { return ${i}; }\n`);
      return dir;
    }),
  );
  t.after(() => Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true }))));

  const abortController = new AbortController();
  const jobs = roots.map((dir, index) => {
    if (index === 5) {
      queueMicrotask(() => abortController.abort(new Error("cancelled mid-queue")));
      return callPiNav({
        root: dir,
        operation: "pi_nav_outline",
        args: { path: `f${index}.ts`, mode: "blocks", suppliedSource: `export function fn${index}() {\n  return ${index};\n}\n` },
        timeoutMs: 10_000,
        signal: abortController.signal,
      });
    }
    return callPiNav({
      root: dir,
      operation: "pi_nav_outline",
      args: { path: `f${index}.ts`, mode: "blocks", suppliedSource: `export function fn${index}() {\n  return ${index};\n}\n` },
      timeoutMs: 10_000,
    });
  });

  const settled = await Promise.allSettled(jobs);
  for (let i = 0; i < settled.length; i++) {
    if (i === 5) {
      assert.equal(settled[i].status, "rejected", "mid-queue aborted call must reject");
      assert.equal(settled[i].reason?.name, "AbortError");
    } else {
      assert.equal(settled[i].status, "fulfilled", `call ${i} failed: ${settled[i].reason}`);
      assert.equal(settled[i].value.structured.operation, "pi_nav_outline");
    }
  }
});

test("(d) literal:false regex 'items[0]' surfaces literalHintCount > 0 when items[0] exists in source", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-nav-stage1-literal-hint-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "array-access.ts"),
    "export function first(items: number[]) {\n  const a = items[0];\n  const b = items[0] + items[0];\n  return a + b;\n}\n",
  );

  const output = await callPiNav({
    root,
    operation: "pi_nav_search",
    args: {
      output: "matches",
      pattern: "items[0]",
      literal: false,
      paths: [join(root, "array-access.ts")],
      contextLines: 0,
    },
    timeoutMs: 10_000,
  });

  const data = output.structured.data;
  assert.equal(data.coverage.occurrences, 0, "regex items[0] matches items0, not literal items[0]");
  assert.equal(data.literalHintCount, 3, `expected literalHintCount=3, got ${JSON.stringify(data)}`);
  assert.equal(data.coverage.literalHintCount, 3);
  assert.match(output.text, /appears 3 time\(s\)/);
});

test("(e) zero-disk guards reject dangerous roots and ephemeral .t3/worktrees paths", () => {
  assert.equal(isUnsafePreparationRoot("/"), true);
  assert.equal(isUnsafePreparationRoot(homedir()), true);
  assert.equal(isUnsafePreparationRoot("/tmp"), true);
  assert.equal(isUnsafePreparationRoot("/var"), true);
  assert.equal(isEphemeralWorktreePath("/Users/example/.t3/worktrees/task-123"), true);
  assert.equal(isEphemeralWorktreePath("/Users/example/projects/my-app"), false);
  assert.equal(existsSync(join(import.meta.dirname, "../scripts/structural-block-worker.mjs")), false);
});

test("(f) valid React .jsx parses via TSX grammar with 0 syntax diagnostics and extracts component blocks", async () => {
  const jsxSource = [
    "export function ItemList({ items }) {",
    "  return (",
    '    <div className="x">{items.map(i => <span key={i}>{i}</span>)}</div>',
    "  );",
    "}",
    "",
  ].join("\n");
  const blocks = await resolveStructuralBlocks({ path: "Component.jsx", text: jsxSource, timeoutMs: 5_000 });
  assert.ok(blocks, "Component.jsx outline failed");
  assert.equal(blocks.workerPid, undefined);
  assert.ok(
    blocks.blocks.some(b => b.kind === "function" && b.label === "function ItemList" && b.grammar === "tsx"),
    `expected function ItemList with tsx grammar: ${JSON.stringify(blocks.blocks)}`,
  );
  const syntax = await resolveSyntaxDiagnostics({ path: "Component.jsx", text: jsxSource, timeoutMs: 5_000 });
  assert.ok(syntax);
  assert.deepEqual(syntax.diagnostics, [], `valid React JSX emitted false syntax errors: ${JSON.stringify(syntax.diagnostics)}`);
});
