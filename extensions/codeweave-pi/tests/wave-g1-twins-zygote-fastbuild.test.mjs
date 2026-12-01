import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  runDiffMutants,
  synthesizeMutantsForChanges,
} from "../src/core/diff-mutants.ts";
import { parsePytestCommand, PytestZygote } from "../src/core/pytest-zygote.ts";
import {
  isSemanticTwinPair,
  isStillbornExecutionOutput,
  scoreSiblingCandidate,
} from "../src/core/semantic-twins.ts";
import { cleanupSessionWorlds } from "../src/core/world-sandbox.ts";
import { parseBuildOptions } from "../scripts/pi-nav-build.mjs";
import { extractEpistemicGraph } from "../../../scripts/eval/extract-epistemic-graph.mjs";

const EXTENSION_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(EXTENSION_ROOT, "..", "..");
const PI_NAV_CARGO_TOML = join(EXTENSION_ROOT, "native", "pi-nav", "Cargo.toml");

function git(cwd, args) {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

function initGitRepo(dir) {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "wave-g1@example.invalid"]);
  git(dir, ["config", "user.name", "Wave G1"]);
}

/** Resolve a real local `pytest` binary (system PATH or offline `uv` cached venv). */
function resolveRealPytestBin() {
  const sys = spawnSync("python3", ["-m", "pytest", "--version"], { encoding: "utf8" });
  if (sys.status === 0) {
    return { cmdPrefix: "python3 -m pytest", cleanup: () => {} };
  }
  const uvCheck = spawnSync("uv", ["--version"], { encoding: "utf8" });
  if (uvCheck.status === 0) {
    const venvDir = mkdtempSync(join(tmpdir(), "wave-g1-pytest-venv-"));
    const venvPath = join(venvDir, ".venv");
    for (const pyArgs of [["--python", "3.13"], []]) {
      const mk = spawnSync("uv", ["venv", "--offline", ...pyArgs, venvPath], { encoding: "utf8" });
      if (mk.status !== 0) continue;
      const pyBin = join(venvPath, "bin", "python");
      const inst = spawnSync("uv", ["pip", "install", "--offline", "--python", pyBin, "pytest"], { encoding: "utf8" });
      if (inst.status === 0 && existsSync(join(venvPath, "bin", "pytest"))) {
        return {
          cmdPrefix: join(venvPath, "bin", "pytest"),
          pythonBin: pyBin,
          cleanup: () => rmSync(venvDir, { recursive: true, force: true }),
        };
      }
    }
    rmSync(venvDir, { recursive: true, force: true });
  }
  return null;
}

const PYTEST_ENV = resolveRealPytestBin();
test.after(() => {
  PYTEST_ENV?.cleanup();
  cleanupSessionWorlds("wave-g1-test");
});

// ---------------------------------------------------------------------------
// Falsifier 1: Real `08-session-window` Replay (Semantic Twin + Pytest Zygote)
// ---------------------------------------------------------------------------

test(
  "Falsifier 1: 08-session-window replay detects [SURVIVING SEMANTIC TWIN] in <2s via os.fork() zygote, then kills twin after merged-session test + fix",
  { skip: !PYTEST_ENV && "pytest not available locally" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "wave-g1-08-session-"));
    t.after(() => {
      cleanupSessionWorlds("wave-g1-08");
      rmSync(dir, { recursive: true, force: true });
    });

    initGitRepo(dir);
    mkdirSync(join(dir, "app"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "app", "__init__.py"), "", "utf8");
    writeFileSync(
      join(dir, "app", "models.py"),
      [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class Session:",
        "    start: int",
        "    end: int",
        "    user_id: str = 'u1'",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "app", "gc.py"),
      [
        "from app.models import Session",
        "",
        "def should_evict(session: Session, watermark: int, max_lifetime: int) -> bool:",
        "    return False",
        "",
      ].join("\n"),
      "utf8",
    );
    // Degenerate single-event tests where start == end (mirrors 08-session-window)
    writeFileSync(
      join(dir, "tests", "test_gc.py"),
      [
        "from app.models import Session",
        "from app.gc import should_evict",
        "",
        "def test_single_event_evicted_when_past_lifetime():",
        "    s = Session(start=10, end=10)",
        "    assert should_evict(s, watermark=60, max_lifetime=40) is True",
        "",
        "def test_single_event_kept_at_exact_boundary():",
        "    s = Session(start=10, end=10)",
        "    assert should_evict(s, watermark=50, max_lifetime=40) is False",
        "",
      ].join("\n"),
      "utf8",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "base"]);

    // Introduce the exact 08-session-window bug: `watermark - session.start > max_lifetime`
    writeFileSync(
      join(dir, "app", "gc.py"),
      [
        "from app.models import Session",
        "",
        "def should_evict(session: Session, watermark: int, max_lifetime: int) -> bool:",
        "    return watermark - session.start > max_lifetime",
        "",
      ].join("\n"),
      "utf8",
    );

    const testCmd = `${PYTEST_ENV.cmdPrefix} -q tests/test_gc.py`;
    const buggyRes = await runDiffMutants({
      cwd: dir,
      testCmd,
      sessionId: "wave-g1-08",
    });

    assert.equal(buggyRes.usedPytestZygote, true, "must use os.fork() pytest zygote");
    assert.ok(
      buggyRes.elapsedMs < 2_000,
      `expected < 2000ms via pytest zygote, got ${buggyRes.elapsedMs}ms`,
    );
    assert.equal(buggyRes.status, "survivors_found", buggyRes.text);
    const survivingTwin = buggyRes.survivingMutants.find(
      (s) => s.kind === "sibling_field" && s.twinFrom === "session.start" && s.twinTo === "session.end",
    );
    assert.ok(survivingTwin, `expected surviving session.start -> session.end twin:\n${buggyRes.text}`);
    assert.match(
      buggyRes.text,
      /\[SURVIVING SEMANTIC TWIN\] app\/gc\.py:4 \(sibling_field\): `session\.start` -> `session\.end`/,
    );

    // Now add the merged-session test (start=5, end=28, watermark=50, max=40) AND fix gc.py to `session.end`!
    writeFileSync(
      join(dir, "app", "gc.py"),
      [
        "from app.models import Session",
        "",
        "def should_evict(session: Session, watermark: int, max_lifetime: int) -> bool:",
        "    return watermark - session.end > max_lifetime",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(dir, "tests", "test_gc.py"),
      [
        "from app.models import Session",
        "from app.gc import should_evict",
        "",
        "def test_single_event_evicted_when_past_lifetime():",
        "    s = Session(start=10, end=10)",
        "    assert should_evict(s, watermark=60, max_lifetime=40) is True",
        "",
        "def test_single_event_kept_at_exact_boundary():",
        "    s = Session(start=10, end=10)",
        "    assert should_evict(s, watermark=50, max_lifetime=40) is False",
        "",
        "def test_merged_session_uses_end_not_start():",
        "    s = Session(start=5, end=28)",
        "    assert should_evict(s, watermark=50, max_lifetime=40) is False",
        "    assert should_evict(s, watermark=69, max_lifetime=40) is True",
        "",
      ].join("\n"),
      "utf8",
    );

    const fixedRes = await runDiffMutants({
      cwd: dir,
      testCmd,
      sessionId: "wave-g1-08",
    });

    assert.equal(fixedRes.usedPytestZygote, true);
    assert.ok(fixedRes.elapsedMs < 2_000, `expected < 2000ms, got ${fixedRes.elapsedMs}ms`);
    assert.equal(fixedRes.status, "clean", fixedRes.text);
    assert.equal(fixedRes.survivingMutants.length, 0, fixedRes.text);
    assert.ok(fixedRes.killedCount >= 2, `expected both boundary and twin mutants killed, got ${fixedRes.killedCount}`);
  },
);

// ---------------------------------------------------------------------------
// Falsifier 2: Zero-State-Leak Proof on `os.fork()` Zygote
// ---------------------------------------------------------------------------

test(
  "Falsifier 2: os.fork() pytest zygote isolates os.environ and module globals across runs with zero state leaks",
  { skip: !PYTEST_ENV && "pytest not available locally" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "wave-g1-zygote-iso-"));
    const srcDir = join(dir, "repo");
    mkdirSync(srcDir, { recursive: true });
    t.after(() => {
      cleanupSessionWorlds("wave-g1-iso");
      rmSync(dir, { recursive: true, force: true });
    });

    writeFileSync(join(srcDir, "shared_state.py"), "COUNTER = 0\n", "utf8");
    writeFileSync(
      join(srcDir, "test_leak.py"),
      [
        "import os",
        "import shared_state",
        "",
        "def test_mutate_env_and_global():",
        '    assert "LEAK" not in os.environ',
        "    assert shared_state.COUNTER == 0",
        '    os.environ["LEAK"] = "1"',
        "    shared_state.COUNTER += 99",
        '    assert os.environ["LEAK"] == "1"',
        "    assert shared_state.COUNTER == 99",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(srcDir, "test_clean.py"),
      [
        "import os",
        "import shared_state",
        "",
        "def test_sees_clean_state():",
        '    assert "LEAK" not in os.environ, f"env leaked: {os.environ.get(\'LEAK\')}"',
        "    assert shared_state.COUNTER == 0, f'global leaked: {shared_state.COUNTER}'",
        "",
      ].join("\n"),
      "utf8",
    );

    const { forkWorld, cleanupWorld } = await import("../src/core/world-sandbox.ts");
    const [w1, w2] = await Promise.all([
      forkWorld({ cwd: srcDir, sessionId: "wave-g1-iso" }),
      forkWorld({ cwd: srcDir, sessionId: "wave-g1-iso" }),
    ]);
    assert.ok(w1.ok && w1.world && w2.ok && w2.world, "forkWorld must succeed");
    t.after(() => {
      cleanupWorld(w1.world.id);
      cleanupWorld(w2.world.id);
    });

    const parsed = parsePytestCommand(`${PYTEST_ENV.cmdPrefix} -q test_leak.py`, srcDir);
    assert.ok(parsed, "parsePytestCommand must recognize pytest command");
    const zygote = await PytestZygote.start({
      pythonBin: parsed.pythonBin,
      sourceRoot: srcDir,
    });
    assert.ok(zygote, "PytestZygote must start cleanly");
    t.after(() => zygote.close());

    const r1 = await zygote.run({ worldPath: w1.world.worldPath, args: ["-q", "test_leak.py"], timeoutMs: 3_000 });
    assert.equal(r1.exitCode, 0, `world1 failed:\n${r1.output}`);
    assert.equal(r1.timedOut, false);

    const r2 = await zygote.run({ worldPath: w2.world.worldPath, args: ["-q", "test_clean.py"], timeoutMs: 3_000 });
    assert.equal(r2.exitCode, 0, `world2 saw leaked state!\n${r2.output}`);
    assert.equal(r2.timedOut, false);
  },
);

// ---------------------------------------------------------------------------
// Falsifier 3: False-Positive Control Corpus (Sinks, Commutative, Stillborn, God-Objects)
// ---------------------------------------------------------------------------

test("Falsifier 3a: Anti-equivalent filters skip logging sinks, commutative self-swaps, and god-objects (>8 unrelated fields)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave-g1-fp-corpus-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Python: logging sinks + commutative expression + god-object (>8 unrelated fields)
  writeFileSync(
    join(dir, "sinks_and_god.py"),
    [
      "from dataclasses import dataclass",
      "import logging",
      "",
      "logger = logging.getLogger(__name__)",
      "",
      "@dataclass",
      "class Session:",
      "    start: int",
      "    end: int",
      "",
      "@dataclass",
      "class GodRecord:",
      "    f1: int",
      "    f2: int",
      "    f3: int",
      "    f4: int",
      "    f5: int",
      "    f6: int",
      "    f7: int",
      "    f8: int",
      "    f9: int",
      "    f10: int",
      "",
      "def inspect(session: Session, god: GodRecord) -> int:",
      "    logger.info(session.start)",
      "    total = session.start + session.end",
      "    if session.start < 0:",
      "        raise ValueError(session.start)",
      "    return total + god.f1",
      "",
    ].join("\n"),
    "utf8",
  );

  // 2. TypeScript: console.log sink + commutative + god-object + declared type mismatch
  writeFileSync(
    join(dir, "sinks_and_god.ts"),
    [
      "export interface WindowRange { start: number; end: number; }",
      "export interface MismatchedTwin { start: number; end: string; }",
      "export interface GodConfig {",
      "  a1: number; a2: number; a3: number; a4: number; a5: number;",
      "  a6: number; a7: number; a8: number; a9: number; a10: number;",
      "}",
      "export function inspectTs(w: WindowRange, m: MismatchedTwin, g: GodConfig): number {",
      "  console.log(w.start);",
      "  const sum = w.start + w.end;",
      "  const bad = m.start + 1;",
      "  return sum + bad + g.a1;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  // 3. Rust: panic!/eprintln! sink + god-object (>8 fields) + type mismatch
  writeFileSync(
    join(dir, "sinks_and_god.rs"),
    [
      "pub struct Span { pub start: i64, pub end: i64 }",
      "pub struct BigStruct {",
      "    pub c1: i64, pub c2: i64, pub c3: i64, pub c4: i64, pub c5: i64,",
      "    pub c6: i64, pub c7: i64, pub c8: i64, pub c9: i64,",
      "}",
      "pub fn check(s: &Span, b: &BigStruct) -> i64 {",
      '    eprintln!("{}", s.start);',
      '    if s.start < 0 { panic!("{}", s.start); }',
      "    let total = s.start + s.end;",
      "    total + b.c1",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const pyMutants = await synthesizeMutantsForChanges({
    root: dir,
    modifiedByFile: new Map([["sinks_and_god.py", new Set([25, 26, 28, 29])]]),
    maxMutants: 12,
  });
  const pyTwins = pyMutants.filter((m) => m.kind === "sibling_field");
  assert.equal(pyTwins.length, 0, `expected 0 Python false-positive twins, got: ${JSON.stringify(pyTwins.map(x => `${x.line}:${x.twinFrom}->${x.twinTo}`))}`);

  const tsMutants = await synthesizeMutantsForChanges({
    root: dir,
    modifiedByFile: new Map([["sinks_and_god.ts", new Set([8, 9, 10, 11])]]),
    maxMutants: 12,
  });
  const tsTwins = tsMutants.filter((m) => m.kind === "sibling_field");
  assert.equal(tsTwins.length, 0, `expected 0 TS false-positive twins, got: ${JSON.stringify(tsTwins.map(x => `${x.line}:${x.twinFrom}->${x.twinTo}`))}`);

  const rsMutants = await synthesizeMutantsForChanges({
    root: dir,
    modifiedByFile: new Map([["sinks_and_god.rs", new Set([7, 8, 9, 10])]]),
    maxMutants: 12,
  });
  const rsTwins = rsMutants.filter((m) => m.kind === "sibling_field");
  assert.equal(rsTwins.length, 0, `expected 0 Rust false-positive twins, got: ${JSON.stringify(rsTwins.map(x => `${x.line}:${x.twinFrom}->${x.twinTo}`))}`);

  // Direct scoring checks
  assert.equal(isSemanticTwinPair("start", "end"), true);
  assert.equal(isSemanticTwinPair("created_at", "updated_at"), true);
  assert.equal(isSemanticTwinPair("window_start", "window_end"), true);
  assert.equal(scoreSiblingCandidate({ name: "start", type: "number" }, { name: "end", type: "string" }, 2, true, true), 0);
  assert.equal(scoreSiblingCandidate({ name: "f1", type: "int" }, { name: "f2", type: "int" }, 10, true, true), 0);
  assert.ok(scoreSiblingCandidate({ name: "start", type: "int" }, { name: "end", type: "int" }, 2, true, true) >= 180);
});

test("Falsifier 3b: Compile/type-failing mutants in TS and Rust are classified as stillborn (NEVER killed or survived)", async (t) => {
  // Unit proof for Rust & TS compiler diagnostic classification
  assert.equal(
    isStillbornExecutionOutput("error[E0308]: mismatched types\n  --> src/lib.rs:12:5\nerror: could not compile `demo`"),
    true,
  );
  assert.equal(
    isStillbornExecutionOutput("src/calc.ts(4,10): error TS2322: Type 'string' is not assignable to type 'number'."),
    true,
  );
  assert.equal(
    isStillbornExecutionOutput("AssertionError: expected 10 to equal 20"),
    false,
  );

  // End-to-end `runDiffMutants` proof: a TS mutant that triggers a typecheck error
  // (`error TS2322`) MUST be counted in `stillbornCount`, NOT `killedCount` and NOT `survivingMutants`!
  const dir = mkdtempSync(join(tmpdir(), "wave-g1-stillborn-e2e-"));
  t.after(() => {
    cleanupSessionWorlds("wave-g1-stillborn");
    rmSync(dir, { recursive: true, force: true });
  });
  initGitRepo(dir);
  writeFileSync(
    join(dir, "calc.ts"),
    "export function overLimit(n: number): boolean { return n > 10; }\n",
    "utf8",
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);

  // Edit line 1 so a mutant (`>=`) is synthesized
  writeFileSync(
    join(dir, "calc.ts"),
    "export function overLimit(n: number): boolean { return n > 5; }\n",
    "utf8",
  );

  // Command passes on baseline (`n > 5`), emits real TS compiler error (`error TS2322`) on mutant (`n >= 5`)
  const checkCmd = `node -e "const fs = require('fs'); const s = fs.readFileSync('calc.ts','utf8'); if (s.includes('>=')) { console.error('calc.ts(1,56): error TS2322: Type mismatch'); process.exit(2); }"`;
  const res = await runDiffMutants({
    cwd: dir,
    testCmd: checkCmd,
    sessionId: "wave-g1-stillborn",
  });
  assert.equal(res.stillbornCount, 1, `expected stillbornCount=1, got ${JSON.stringify(res)}`);
  assert.equal(res.killedCount, 0, "stillborn compile failure must NEVER inflate killedCount");
  assert.equal(res.survivingMutants.length, 0, "stillborn compile failure must NEVER count as survived");
  assert.match(res.text, /1 stillborn/);
});

// ---------------------------------------------------------------------------
// Falsifier 4: Zero Rust Warnings & `pi-nav-build.mjs` Fastbuild CLI Options
// ---------------------------------------------------------------------------

test("Falsifier 4: pi-nav compiles with 0 Rust warnings and pi-nav-build.mjs defaults to fast profile with --dist / --addon-only", () => {
  assert.deepEqual(parseBuildOptions([]), { profile: "fast", addonOnly: false });
  assert.deepEqual(parseBuildOptions(["--json"]), { profile: "fast", addonOnly: false });
  assert.deepEqual(parseBuildOptions(["--dist"]), { profile: "release", addonOnly: false });
  assert.deepEqual(parseBuildOptions(["--addon-only"]), { profile: "fast", addonOnly: true });
  assert.throws(() => parseBuildOptions(["--bogus"]), (err) => err?.code === "usage");

  const check = spawnSync(
    "cargo",
    ["check", "--manifest-path", PI_NAV_CARGO_TOML, "--lib", "--features", "napi-addon", "--bins"],
    { encoding: "utf8", timeout: 120_000 },
  );
  assert.equal(check.status, 0, check.stderr || check.stdout);
  const warnings = (check.stderr || "").split("\n").filter((l) => /^warning[:\[]/.test(l));
  assert.deepEqual(warnings, [], `expected 0 Rust warnings, found:\n${check.stderr}`);
});

// ---------------------------------------------------------------------------
// Falsifier 5: `extract-epistemic-graph.mjs` `VERIFY_RE` recognizes codemode python3 assertions
// ---------------------------------------------------------------------------

test("Falsifier 5: extract-epistemic-graph recognizes codemode python3 assert/ALL TESTS PASSED runs (no false POST_MUTATION_UNVERIFIED_CLAIM)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wave-g1-eeg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const passingJsonl = join(dir, "session-pass.jsonl");
  const failingJsonl = join(dir, "session-fail.jsonl");

  const makeTranscript = (verifyOutput, isError = false) => [
    JSON.stringify({
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "app/gc.py" } }],
    }),
    JSON.stringify({ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "[app/gc.py#ABCDEF12]\n1:x" }] }),
    JSON.stringify({
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "c2", name: "edit", arguments: { input: "[app/gc.py#ABCDEF12]\nREPLACE 1:\n+return watermark - session.end > max_lifetime" } }],
    }),
    JSON.stringify({ role: "toolResult", toolCallId: "c2", content: [{ type: "text", text: "ok" }] }),
    JSON.stringify({
      role: "assistant",
      stopReason: "toolUse",
      content: [{
        type: "toolCall",
        id: "c3",
        name: "codemode",
        arguments: {
          interpreter: "python3",
          code: "for i in range(50):\n    assert should_evict(s, 50, 40) is False\nprint('ALL TESTS PASSED')\n",
        },
      }],
    }),
    JSON.stringify({ role: "toolResult", toolCallId: "c3", isError, content: [{ type: "text", text: verifyOutput }] }),
    JSON.stringify({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Fixed gc.py; all tests passed." }],
    }),
  ].join("\n") + "\n";

  writeFileSync(passingJsonl, makeTranscript("ALL TESTS PASSED\n", false), "utf8");
  const passGraph = extractEpistemicGraph(passingJsonl, { label: "08-session-window" });
  assert.equal(passGraph.gate0Status, "PASS", JSON.stringify(passGraph.flags));
  assert.equal(passGraph.flagCounts.POST_MUTATION_UNVERIFIED_CLAIM ?? 0, 0);

  // Negative falsifier: an AssertionError traceback MUST NOT be counted as green verify!
  writeFileSync(failingJsonl, makeTranscript("Traceback (most recent call last):\nAssertionError: mismatch\n", false), "utf8");
  const failGraph = extractEpistemicGraph(failingJsonl, { label: "08-session-window-fail" });
  assert.equal(failGraph.gate0Status, "VETO_UNVERIFIED_POST_MUTATION_CLAIM");
  assert.equal(failGraph.flagCounts.POST_MUTATION_UNVERIFIED_CLAIM, 1);
});
