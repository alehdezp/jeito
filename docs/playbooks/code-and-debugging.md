# Code, Refactoring & Debugging Playbook

Executed recipes for multi-file refactors, worktree setup, 1-strike runtime debugging, locked-test graduation, concurrency verification, and real-path break testing.

---

## 1. Multi-File Refactor Flow (`refs` -> Atomic `edit` -> `lsp_validate`)

On unfamiliar or multi-file modules, pull the symbol body, unwrapped 1-hop types, and edit-ready `[caller#HASH]` windows in one pass instead of chaining `:start..end` slices or bulk `:full` reads:

```ts
// Turn 1: owner + 1-hop types + top production caller windows (pre-authorized in SnapshotStore)
const [owner, callers] = await all([
  read("src/orders/pricing.ts::applyDiscount"),
  refs("src/orders/pricing.ts::applyDiscount"),
]);
// -> callers includes [callerPath#HASH] ±3L windows ready for immediate Turn-2 edit
// Starting from an unknown clue or prop name? Trace directly without blind greps:
// const topo = await refs("src/orders/");                                      // subsystem topology map
// const fused = await refs({ queries: ["applyDiscount", "checkout", "tax"] }); // bridge/subgraph fusion
// const spine = await refs("how pricing syncs to checkout");                   // plain-English cluster pinning
// const propFlow = await refs("OptionSwitcher.config");                        // prop/value-trace
```

Apply all coupled files in **one** atomic `edit` call so preflight and Tree-sitter syntax validation check every file before any byte hits disk:

```text
[src/orders/pricing.ts#A1B2C3D4]
REPLACE SYMBOL applyDiscount:
+export function applyDiscount(cents: number, bps: number): number {
+  const clamped = Math.max(0, Math.min(10_000, bps));
+  return Math.round((cents * (10_000 - clamped)) / 10_000);
+}

[src/orders/checkout.ts#E5F60718]
REPLACE MATCH:
   const subtotal = sumItems(cart.items);
-  const total = applyDiscount(subtotal, cart.couponRate);
+  const total = applyDiscount(subtotal, cart.couponBps);
   return { subtotal, total };
```

Validate types on the touched files immediately after interface, prop, TSX, or multi-file edits (`node --test` strips types without type-checking them):

```ts
// Zero-arg auto-validates all git-modified/untracked .ts/.tsx/.mts/.cts/.py files
// PLUS up to 12 direct 1-hop workspace .ts/.tsx importers!
await lsp_validate({});
// Or target explicit paths:
await lsp_validate(["src/orders/pricing.ts", "src/orders/checkout.ts"]);
```

### Targeted In-File Search & Large JSON/JSONL Slicing (`read({ grep })` & `ShapeDigest v2`)

Never drop into `bash: cat big.ts | grep -n -C 3 pat` (which loses `[path#HASH]` authority and costs a follow-up `read`). Search inside 1–8 explicitly named files directly with `read`:

```ts
// Merged ±context windows + enclosing AST `Within: Class > method` + instant SnapshotStore edit authority!
const hits = await read({ path: "src/store.ts", grep: "CREATE TABLE", context: 3 });
// Or inline shorthand:
const hits2 = await read("src/store.ts?/CREATE TABLE/");
// Turn 2: edit immediately using hits.hash — 0 extra read calls!

// Large JSON/JSONL (>32 KB, >=20 rows): auto-renders Anomaly-First ShapeDigest v2 + ⚠ PARTIAL: banner
const digest = await read("artifacts/events.jsonl");
const filtered = await read("artifacts/jobs.json::rows[status~interview]{id,company}");
const outlier = await read("artifacts/events.jsonl::rows:@r712"); // 0-based outlier row
const page = await read("artifacts/events.jsonl::rows{id,status}:1..20"); // 1-based slice
```

For cross-file symbol renames or module moves, delegate mechanical updates to the AST/LSP refactor helpers:

```ts
await refactor.rename({ path: "src/orders/pricing.ts", line: 12, newName: "applyDiscountBps", dryRun: true });
await refactor.moveFile({ from: "src/orders/legacy.ts", to: "src/orders/pricing.ts" });
```

For multi-step programmatic mutations that must roll back completely on any failure, wrap them in `tx.transaction`:

```ts
await tx.transaction(async (t) => {
  const cfg = await t.read("src/config.ts:1..40");
  await t.edit(`[${cfg.path}#${cfg.hash}]\nREPLACE MATCH:\n-export const MAX_RETRIES = 3;\n+export const MAX_RETRIES = 5;`);
  const check = await sh("npm test");
  if (check.exitCode !== 0) throw new Error(check.output); // auto-restores src/config.ts
});
```

---

## 2. Worktree `node_modules` & `.runtime` Setup

Git worktrees do not copy ignored `node_modules/` or extension `.runtime/` directories. **Node ESM ignores `NODE_PATH`**, so setting `NODE_PATH=../main/node_modules` will fail with `ERR_MODULE_NOT_FOUND` on static `import` statements.

- When a worktree needs dependencies from a sibling checkout for local test runs:
  1. Symlink `ln -sfn <main-checkout>/node_modules node_modules` (or run `npm ci` in isolated worktrees).
  2. Pass `cwd` to tools (`read`, `grep`, `refs`, `edit`, `write`, `diff`, `bash`) rather than prefixing shell commands with `cd ../worktree &&`.
  3. **Always remove any temporary `node_modules` symlink (`rm -f node_modules`) before `git commit`** and verify with `git status --short`.
- For Python repos with a local virtualenv, invoke `.venv/bin/python` or prepend `.venv/bin` to `PATH` when scripts call bare `python3`.

---

## 3. 1-Strike Runtime Debugging (Over Mental Simulation & Bash Bisection)

Never spend 40K characters mentally simulating a stateful/streaming bug or run five sequential `bash` test subsets with temporary `console.log` edits. Import the real module in `codemode` and test your hypothesis directly:

```ts
// interpreter: "node" — runs native Node 24 with TS/.tsx/CSS loader in ctx.cwd
import { mergeWindows } from "./src/session/merger.ts";

const cases = [
  { name: "adjacent", events: [{ ts: 0, id: "a" }, { ts: 1000, id: "b" }] },
  { name: "out-of-order", events: [{ ts: 2000, id: "b" }, { ts: 500, id: "a" }] },
];
return cases.map((c) => ({ name: c.name, out: mergeWindows(c.events) }));
```

```python
# interpreter: "python3" — native Python 3 in ctx.cwd (zero temporary files left in repo)
from app.merger import merge_windows
from app.events import Event

events = [Event(ts=2000, kind="end"), Event(ts=500, kind="start")]
print(merge_windows(events))
```

When a helper is non-exported (private) or a regression spans git history / branching state, use the targeted `probe` helpers:

```ts
// Direct call to an unexported function without modifying source on disk
const res = await probe("src/session/merger.ts?__jeito_probe=normalizeGap", [1000, 999]);

// Continuous <250ms post-edit invariant guard (runs automatically on edits; manage via probe.list/remove/runAll)
const guard = await probe.save("ledger-inv", "async () => { /* throw on violation */ }", { timeoutMs: 250 });
// -> { ok: true, name: "ledger-inv", count: 1, path: "..." }

// Trace why a failing command diverged from HEAD (or across commits via baseRef + targetRef) or intervene at a line
const cause = await probe.why({ cmd: "npm test", baseRef: "HEAD~1", targetRef: "HEAD" });
// -> { ok: true, mode: "whyDid", status: "PROVEN", provenLinks: [...], opaqueDiffs: [...], summary: "..." }
const intervened = await probe.xray({
  at: "src/session/merger.ts:42",
  cmd: "npm test",
  capture: ["skew", "window"],
  do: { skew: 0 },
});
// (probe.why({ at, cmd, capture, do: { skew: 0 } }) also delegates to probe.xray!)

// Semantic behavioral diff of a single function vs HEAD (minimized witness inputs)
const witness = await probe.diff("src/session/merger.ts::mergeWindows");
// -> { ok: true, equivalent: false, divergentCount: 1, classes: [...], summary: "..." }
```

**2-Strike Inversion Rule:** After two failed fix attempts on the same fault, stop patching. Run `diff({ source: "HEAD", view: "summary" })`, map shared writers/timers/locks via `refs("state-file-or-db")`, and falsify the shared premise with a minimal probe before attempt #3.

---

## 4. Locked-Test Bugfixes & Zero-Retype Test Graduation

When existing test files are locked or you want to prove a regression fails on unpatched `HEAD` and passes with your worktree fix **without re-typing a 300-line spec**:

```ts
// 1. Run test spec in CoW clone vs HEAD (baseDiff: true proves fail-on-HEAD / pass-on-worktree)
const spec = r'''
import { describe, it, expect } from "vitest";
import { applyDiscount } from "./pricing";

describe("applyDiscount", () => {
  it("rounds half-up at exact cent boundary", () => {
    expect(applyDiscount(1001, 500)).toBe(951);
  });
});
''';
const r1 = await probe.test(spec, { id: "pricing", near: "src/orders/pricing.ts", baseDiff: true });
// -> { ok: true, status: "PASS", probeId: "pricing", discriminating: true, transition: "HEAD_FAIL -> WORKTREE_PASS",
//      head: { passed: false, exitCode: 1 }, worktree: { passed: true, exitCode: 0 }, basePassed: false, worktreePassed: true }
```

```ts
// 2. Iterate on the saved probe draft in place — zero re-typing
const r2 = await probe.edit("pricing", r'''
REPLACE MATCH:
-    expect(applyDiscount(1001, 500)).toBe(951);
+    expect(applyDiscount(1001, 500)).toBe(951);
+    expect(applyDiscount(0, 500)).toBe(0);
''', { run: true });

// 3. Graduate the verified draft straight onto disk with SnapshotStore hash authority
const promoted = await probe.promote("pricing", "specs/orders/pricing.spec.ts");
// -> { ok: true, probeId: "pricing", path: "specs/orders/pricing.spec.ts", hash: "7F2A11C0", lines: 11, bytes: 289 }
```

For single-draft sessions, `probe.promote("specs/orders/pricing.spec.ts")` promotes the `"last"` draft directly.

---

## 5. Concurrency, Shared-State Races & Event-Loop Stalls

Static reading misses TOCTOU races, overlapping timers, and sync-IO stalls. Map writers/readers first, then fuzz schedules deterministically:

```ts
// 1. Auto-routed shared-state writers, readers, locks, and timers map
const writers = await refs("data/index.db"); // or refs("cm-store.json") / refs("src/store.ts", { view: "state" })

// 2. Deterministic multi-actor schedule & event-loop stall verification
const race = await verify.race("npm test", { actors: 4, schedules: 8, stallThresholdMs: 100 });
// Native V8 async closure actors directly in memory:
const memRace = await verify.race([() => debit("a", 50), () => debit("a", 50)], {
  setup: () => reset("a", 60),
  invariant: () => getBalance("a") >= 0,
  schedules: 8,
});
// Or inline multi-process actor mode ({ dir, fs, fsp, path, assert } injected on __ctx):
const inlineRace = await verify.race({
  setup: "async ({ dir, fs, path }) => fs.writeFileSync(path.join(dir, 'store.json'), '{}')",
  actor: "async ({ dir, fsp, path, actorIndex }) => appendEntry(dir, actorIndex)",
  invariant: "async ({ dir, fs, path, assert }) => assertNoLostUpdates(dir, fs, path, assert)",
  actors: 4,
  schedules: 8,
});
// -> reports failing deterministic seed + stall events if any schedule breaks
```

---

## 6. Design Shootouts, Hunk Trimming & Boundary Audits

When two implementation designs compete or a multi-subsystem diff feels bloated:

```ts
// Compare two candidate patches in isolated CoW clones against the same test command
const shootout = await tx.fork(
  {
    cacheMap: "[src/cache.ts#HASH]\nREPLACE MATCH:\n-...\n+...",
    lruRing:  "[src/cache.ts#HASH]\nREPLACE MATCH:\n-...\n+...",
  },
  { test: "npm test" },
);

// Trim unnecessary diff hunks while keeping tests green
const trimmed = await tx.trim("npm test");

// Multi-subsystem seam & behavioral delta audit (reserve for non-trivial multi-file diffs)
const [seams, behavior] = await all([
  diff({ view: "seams" }),
  diff({ view: "behavior" }),
]);
// Compare two committed refs directly with diff({ source: "HEAD~1..HEAD", view: "behavior" })

// Optional mutation testing & dead-symbol closeout check
const mut = await verify.test({ command: "npm test", mutants: true });
const closeout = await verify.closeout();
```

---

## 7. Adversarial `/tmp` Break-Testing (`L3` Live Proof)

Mocked unit tests (`L2`) prove wiring, not production survival. Before claiming a CLI, parser, server, or migration fix works:

1. Create an isolated temp directory under `/tmp` (or `mkdtempSync(join(tmpdir(), "..."))`) and clean it up in `finally`.
2. Execute the real production entry point or binary against hostile inputs: missing parent dirs, corrupted JSON, symlinks escaping root, concurrent writes, stale hashes, empty files, and Unicode/CRLF payloads.
3. Verify the exact on-disk result, exit code, and clean `git status` after the run.

---

## 8. Unfamiliar Repo Attack (`Turn 1 -> Safe Edit` Without Slurping)

When landing cold in a repo with `>15` files and a fuzzy problem description:

1. **Orient from frozen structure + clue spine in parallel (Turn 1):** Read only the nearest `AGENTS.md`/`README.md` if relevant, and fire `refs("plain English clue")` or `refs("src/subsystem/")` alongside `refs("SuspectSymbol")` — never 8 blind `grep` calls followed by `:full` file dumps.
2. **Trace the real value/state boundary before designing (Turn 2):** If data flows across props, config, or storage, run `refs("Component.prop")` or `refs("state.db")` so you see every producer, consumer, and writer before touching line 1.
3. **Verify Hypothesis #0 against root leverage:** Before patching a symptom, check whether a single root-owner change (or deletion of duplicate plumbing) eliminates the whole failure class cleanly.
4. **Batch coupled edits atomically -> `lsp_validate({})` -> live `L3` check:** Land all dependent files in one `edit` call using the `#HASH` islands already returned by `refs`/`read`, run zero-arg `lsp_validate({})` (which also checks up to 12 direct 1-hop importers), and prove the fix on the real execution path.

---

## 9. Zero-Erosion Multi-Step Feature Evolution

Multi-wave feature work rots when each step bolts another branch onto a keyhole slice without checking existing helpers or cumulative health:

1. **Greenfield Day-1 modularity behind a thin entrypoint:** On multi-command CLIs, compilers/analyzers, parsers, servers, or multi-feature systems, create clean sibling modules (`models`, `lexer`/`parser`, `core`, `cli`) behind a thin root entrypoint from File 1 — never dump a `>400L` single-file monolith first (`python entry.py` stays 100% preserved).
2. **Dispatch-first decomposition (`<=45L`, `CC <= 10`):** Never grow `20–60`-branch `if isinstance(...)` / `elif` / `switch` ladders inside a single function (even inside a clean submodule). Dispatch AST nodes, commands, or protocol variants through a handler map (`HANDLERS[kind]`) or `visit_<Kind>` methods so every handler stays `<=45L` and `CC <= 10`:
   ```python
   HANDLERS = {
       ast.Assign: _handle_assign,
       ast.FunctionDef: _handle_funcdef,
       ast.ImportFrom: _handle_import_from,
   }
   def handle_stmt(node, ctx):
       fn = HANDLERS.get(type(node))
       return fn(node, ctx) if fn else None
   ```
3. **Extend native owners, never sidecar clones:** Before writing a brand-new helper file or duplicating a `create`/`update` validation branch, check existing module exports and sibling files (`refs("src/Peer.tsx", { view: "compare" })`).
4. **Guard against keyhole complexity ratchets:** If you have edited the same non-test file twice in one wave, pause to read the full enclosing function/module so shared validators stay unified instead of growing twin `if/else` blocks.
5. **Keep every wave's regressions cumulative:** Run the previous checkpoints' tests alongside the new feature's tests (`&&` chained) so Wave 3 never silently breaks Wave 1, and prefer clean black-box contract tests over brittle implementation-detail mocks.
