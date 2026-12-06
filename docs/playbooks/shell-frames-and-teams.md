# Shell, Frames, Jobs, Context & Teams Playbook

Executed recipes for choosing `codemode` runtimes, zero-retype cell patching, `FrameStore`/`spill` piping, background job barriers, multi-agent delegation, and signal-preserving context compression.

---

## 1. Choosing the Right `codemode` Runtime (`v8` | `node` | `python3`)

| Runtime | Use When | Key Strengths |
|---|---|---|
| `v8` persistent REPL *(default)* | Parallel tool orchestration, file/graph/doc/web pipelines, persistent heap fixtures & iterative probes | Persistent in-process V8 REPL with `[heap:]` live binding footer across turns (define large specs/helpers once, iterate `5L` follow-up cells); 1:1 stripped TS; verbatim `r'''...'''` raw strings; fluent `Pipe` verbs (`read`, `grep`, `find`, `refs`, `docs_search`, `all`, `batch`); carrier-safe `{{@...}}` piping & `@ping` zero-ingestion delegation. |
| Workspace helper libs (`ws.*`) | Calling pure project `.mjs`/`.ts`/`.js` helpers in `./lib/`, `./src/lib/`, `./apply/`, `./scripts/`, `./` | Fail-closed `<5ms` AST import-safety check (pure local helpers/IIFEs allowed, transitive across local relative imports); typed signature previews in `[Workspace libs: ws.gmail (fetchMail({ sinceDays?, limit? }), ...)]` & `ws.$signatures`; lazy auto-import + automatic mtime reload cached in `[heap: ws.<stem>]`; refuses unsafe CLI scripts before `import()` with offending `file:line`. |
| `node` | Importing project `.ts`/`.tsx`/`.mjs` modules directly, SQLite, crypto, AST/JSON transforms, live repro probes | Native Node 24 in `ctx.cwd` with `--import` ambient globals (`tools`, `read`, `grep`, `refs`, `fs`, `s1`, `spill`, `store`, `load`), resilient `.tsx`/CSS/alias loader, structured tool return parity, 1:1 error lines. |
| `python3` | Python repos, `pytest`/hypothesis fuzzing, data/CSV/JSONL analysis, calling project Python packages directly | Native Python 3 (`builtins.jeito` / `import jeito`) over Unix-socket bridge with structured tool parity, notebook carry-forward, zero temporary files left in repo. |

Always pass structured payloads cleanly via `codemode({ data: { ... } })` (`globalThis.data` in QuickJS/Node, `jeito.data` in Python 3) or verbatim `r'''...'''` (`r#'''...'''#` when the body contains `'''`) instead of escaping nested backticks or `${}`.

---

## 2. Zero-Retype Notebook Iteration & `// @patch`

Every executed `codemode` script is saved as a monotonic cell (`cm-N#HASH`). Top-level variables (`<=8MB`, JSON-serializable) auto-carry forward across cells, `export async function helper()` auto-imports into later cells, and `$last` reads `load("_last")` (the previous cell's return value).

Never rewrite a 50-line script to fix 2 lines — patch the previous cell directly with bare `// @patch` + `REPLACE MATCH:` (supporting unified-diff `' '` context lines, `-old`, `+new`, or `REPLACE N..M:`):

```js
// @patch
REPLACE MATCH:
 async function audit(files) {
-  const limit = 10;
+  const limit = 50;
   return files.slice(0, limit);
 }
```

Target an older cell explicitly with `// @patch cm-3#A1B2C3D4`, inspect a saved cell without running it via `codemode({ id: "cm-3", action: ["show"] })`, or replay with cached read-only tool calls via `codemode({ id: "cm-3", action: ["run"], resume: true })`.

For long scripts, patch only a specific line slice while preserving original 1-based line numbers (zero off-by-N math!), or splice reusable setup from another cell:

```js
// codemode slice patch (exact original coordinates 10..30 of cm-3):
// @patch cm-3:10..30
REPLACE MATCH:
-  const limit = 10;
+  const limit = 50;

// Splice lines 5..18 from cm-2 verbatim before running new logic:
// @include cm-2:5..18
return runAudit(items);
```

```bash
# bash slice patch over saved sh-3 lines 10..30:
# @patch sh-3:10..30
REPLACE MATCH:
-  --timeout 5
+  --timeout 30
```

---

## 3. Frames, Auto-Spills & Zero-Copy Piping

Every non-secret tool result (including failed `bash`, `grep`, `refs`, `diff`, `docs_search`, `codemode`, and `web_fetch` pages) is captured in `FrameStore` (`frames.sqlite` WAL + FTS5; `$TMPDIR` `bash`/`jobs` logs snapshotted durably under `blobs/` up to 4 MB so they survive cleanup and `compress` folds). Child subagents automatically mount their parent's `frames.sqlite` read-only (`parent:*` handles and `ev_xxx` resolve in `0ms`). Any `codemode` return over `42KB` (`~10.5K` tokens) auto-spills to `ev_xxx` with named section keys:

```ts
// 1-arg handle-free FTS5 cross-frame search across self + read-only parent frames (<2ms, survives compress)
const recall   = await frames.search("TS2322", { scope: "tree", limit: 10 });
await frames.pin("Use strict key isolation for cache entries", { kind: "ruling" });
const pinned   = await frames.pins();

// Read or search the last bash/grep/codemode output without re-running the command
const lastBash = await frames.last("bash");
const slice    = await frames.slice("last:bash", 1, 80);
const errs     = await frames.search("last:bash", "FAIL|Error:");

// Pipe a captured frame straight to a workspace file (guarded against secret paths)
await frames.pipe("last:bash", "tmp/test-summary.txt");

// Query an auto-spilled ev_xxx artifact by section key, JSON path, or regex
const sec  = await spill.slice("ev_xxx", "sectionKey");
const item = await spill.get("ev_xxx", "hits[0..4].path");
const hits = await spill.search("ev_xxx", "ERR_MODULE_NOT_FOUND");

// Carrier-safe zero-copy {{@<ns>:<selector>}} piping (0 re-typed bytes, 0 JS syntax errors, 0 shell RCE):
// - In codemode({ data }): { report: "{{@sa:scout}}", draft: "{{@draft:last}}", slice: "{{@file:src/a.ts:10..40:raw}}" }
// - In bash({ command, stdin }): bash({ command: "jq '.items[]' | sort -u", stdin: "{{@last:codemode.json}}" })
// - In bash inline path refs: diff -u {{@sh:1}} {{@sh:2}} (expands to read-only single-quoted snapshot files)
```

---

## 4. Shell Discipline, `cwd` & Background Jobs

- **Pass `cwd` explicitly (`~/...` and sibling worktrees supported uniformly)** on `read`, `grep`, `find`, `ls`, `refs`, `diff`, `edit`, `write`, `lsp_validate`, `codemode`, `git.*`, and `bash` instead of running `cd ../other-worktree && ...`.
- **Chain independent verification suites with `&&`** in one `bash` command (`npm --prefix extensions/guidepin test && npm --prefix extensions/shell test`) instead of 4 sequential tool turns.
- **Remote SSH & `docker --context` builds:** Use `bash({ command, wait: 60 })` (or `{ background: true, wait: 60 }`) and follow up with `jobs({ id, wait: 60, delta: true, untilMatch })` — never redirect to `> /tmp/*.log` with manual `tail` polling loops. Always pass `-o BatchMode=yes` on non-interactive SSH commands so broken auth fails fast instead of hanging, and `-f -N -o ExitOnForwardFailure=yes` for SSH port-forwarding tunnels.
- **Background long builds, dev servers, or full suites — never spin-poll with `wait: 0` or `sleep` loops:**

```ts
// Start in background, then wake immediately on pattern match or completion
const started = await tools.bash({ command: "npm run dev -- --port 4173", background: true, cwd: "." });
const ready = await jobs(started.jobId, { wait: 60, delta: true, untilMatch: "Listening|Local:|EADDRINUSE|ERROR" });

// Wait across multiple parallel jobs in one barrier call
const done = await jobs(["job-1", "job-2"], { mode: "all", wait: 180 });
// Cancel cleanly when done
await jobs(started.jobId, { signal: "term" });
```

---

## 5. Multi-Agent Delegation & Conflict Resolution

Work directly on contained tasks when `prompt + git diff` suffices. On hard, multi-round, or multi-subsystem work, reuse 1–2 persistent teammates (`challenger` for adversarial verification, `zone-<area>` for a disjoint code zone, `research-lead` for external specs):

- **Match the active delegation host:**
  - **T3 Code** (`mcp__t3-code__delegate_task` present): call `orchestrator_capabilities` once, delegate with `isolation: "worktree"` for writers, and continue via `t3_thread_send`. Never launch async Herdr `subagent` wakeups inside a T3 RPC thread.
  - **Standalone Herdr Pi:** use `subagent` (`persistent: true`, `isolation: "worktree"` for parallel writers) and continue via `subagent_send` / `subagent_resume({ sessionPath, message })`.
- **On-demand `@ping` delegation & blind review (`0 B` ingested into parent context):**
  - Pass typed `delivery: "ping"` and `attach: ["prompt:last", "diff:HEAD"]` on `subagent(...)` (or prefix `subagent.task` / `mcp__t3-code__delegate_task.prompt` with `@ping\n`) to save the child's full report to `frames.sqlite` as `sa:<slug>` while returning only a compact `<=320`-byte Ping Receipt + Host Receipt (keeping `Ctrl+O` UI card 100% intact).
  - Pipe the saved report straight into a cross-family blind reviewer without ingesting or summarizing it yourself:
    ```text
    subagent({ name: "impl-auth", delivery: "ping", attach: ["prompt:last", "diff:HEAD"], isolation: "worktree", task: "Implement auth fix" })
    subagent({ name: "audit-auth", task: "Verify {{@sa:impl-auth}} & git diff against:\n{{@prompt:last}}" })
    ```
  - Recover or forward draft text cleanly with `{{@draft:last}}` / `{{@draft:last:1..80}}` (and `JEITO_ATTACH: prompt:last, sa:<slug>` remains supported as a compat alias).
- **Handoff hygiene:** Always pass the verbatim user prompt, exact disjoint file scope, governing ADR clauses only, and explicit drift traps. Treat Turn-1 replies as opening hypotheses; push back across 2–4 turns with concrete `path:line` falsifiers, never praise concessions, and verify `git status` / `git diff` / tests yourself.
- **Check model routing first:** Read `~/.pi/agent/APPEND_SYSTEM.md` (`user:model-routing`) or `~/.config/<project>/AGENTS.md` before choosing subagent models.
- **Merge conflicts:** Inspect or apply structured merge resolution via `git.resolveConflict({ path: "src/a.ts", apply: false })` (preview) -> `apply: true` once verified.

---

## 6. Context Hygiene (`compress`) & Session Forensics (`sessions.*`)

- **Compress by signal quality, not arbitrary token counters:** Keep active code, traces, and live constraints raw. Fold completed task phases or large dead-end logs via `compress` in one batched call.
- **Never write sterile changelog stubs (`"landed SHA X"`):** Every compressed block must preserve:
  1. Overall goal & how it evolved,
  2. Decisions + causal *why*,
  3. Rejected approaches + *why not*,
  4. Exact `path:line`s, signatures, error strings, and magic values,
  5. Verbatim `Open objectives:` with `mNNNNN` anchors and any media refs.
- Use `search_context` before `decompress`.
- **Zero-drift `compress({ content, keep, rehydrate })`:**
  - Pass `keep: ["m07056", "m07181"]` (or inline header `m07000–m07200 [keep: m07056]`) to preserve pivotal user rulings or governing file reads verbatim in place across folds.
  - Pass `rehydrate: ["docs/spec.md:1..80", "src/owner.ts", "sa:scout"]` so `guidepin` immediately attaches those files/frames (`<=48 KB`, with live `[path#HASH]` `SnapshotStore` edit authority!) plus the compact `<=4 KB` Standing Policy (`user:model-routing` bans) & Active Working-Set Capsule inside the `compress` result itself.
- **Session transcript forensics (zero manual JSONL parsers):**
  ```ts
  const recent = await sessions.list({ limit: 10 });
  // -> { ok: true, rootDir, totalFound, sessions: [{ id, path, cwd, mtimeMs, sizeBytes }] }
  const digest = await sessions.digest(recent.sessions[0].path);
  // -> { turns, toolCalls, toolCounts, errorCount, nonZeroExitCount, errorsPreview }
  const errs   = await sessions.errors(recent.sessions[0].path);
  // -> { ok: true, totalErrors, errors: [{ line, turn, toolName, isError, exitCode?, snippet }] }
  const turns  = await sessions.turns(recent.sessions[0].path, { includeThinking: true, limit: 20 });
  const why    = await intent.why("src/tools/edit.ts::execute");
  ```

---

## 7. Turning Repeated V8 Logic Into 1-Line Session Functions

Whenever you run a `>=15`-line inspection, query, or check in `codemode` and realize you will run it again with a different file, query, or ID — bind a parameterized function on the live V8 heap once instead of rewriting 30 lines every turn:

```ts
// Cell 1: define a clear, reusable helper on the live V8 heap
const inspectRoute = async (routePath: string) => {
  const [sym, nb] = await all([read(routePath), refs(routePath)]);
  return { hash: sym.hash, callers: nb.callers?.items?.length ?? 0, docs: nb.docs?.items?.length ?? 0 };
};
// Or `export async function inspectRoute(...)` to also expose it via tools({ request: "lib:inspectRoute" })
return await inspectRoute("src/routes/billing.ts");
```

```ts
// Cell 2+: 1-line follow-ups with zero boilerplate
return await all(["src/routes/auth.ts", "src/routes/webhooks.ts"].map(inspectRoute));
```

**Quality rule:** Prioritize clarity and correctness first — bind a helper when it makes your reasoning cleaner and eliminates real duplication, and never compress code into cryptic one-liners if readability or safety drops.

---

## 8. Logical Sparring Pair Pattern (Major Architecture, Stack & Research Calls)

On high-stakes design, stack-selection, or deep research decisions where conventional consensus could silently trap you at a `1×` ceiling, pair two persistent teammates around the user's sacred goal:

1. **Advocate / Builder:** Protects working constraints, checks concrete implementation feasibility, and designs the maintainable production build.
2. **Zoom-Out First-Principles Challenger:** Treats the initial sketch as **Hypothesis #0**, proves from concrete mechanics where it breaks or plateaus, and tests at least one non-obvious rival that dissolves multiple constraints at once (never random contrarianism for novelty's sake).

Run 2–4 short turns of direct byte-backed cross-examination, reject polite concessions, and report one clear `➡️` recommendation with the exact falsifier that would flip it.

---

## 9. Zero-Wall V8 Memory (`last.<tool>`, `$frame()`, `sh.json`) & Zero-Disk vs. Disk Discipline

Every prior tool call is already held as a live, decorated object inside the V8 REPL — never re-read a file or re-parse stdout you already captured:

```ts
// Direct zero-wall access to prior tool outputs (with automatic [STALE: ...] notice if disk changed):
const callerPaths = last.refs.callers.map((c) => `${c.path}:${c.line}`);
const readHistory = last.all("read").map((r) => r.path);
const scoutNote   = $frame("sa:scout");
const parsedJson  = (await read("data/large.json")).json();
const npmTree     = await sh.json`npm ls --json --depth=0`;
```

**Zero-Disk vs. Real-Disk Verification Discipline:**
- Staging edits in `const p = patch()` (`p.edit`, `p.replaceSymbol`, `p.rewrite`, `await p.lsp()`, `await p.import()`) or inside `cwd: "@lab"` / `"@lab:a"` **never writes to the real workspace checkout**.
- Always close the loop before claiming completion:
  1. Call `await p.commit({ verify: "npm test" })` (for virtual `Patch`) or `await lab.promote()` (for `@lab`),
  2. Confirm real workspace state via `await git.status()` or `diff({})`,
  3. Never ship a green typecheck or test result that ran strictly against an uncommitted virtual overlay without explicitly labeling it uncommitted.

---

## 10. Topology-Split Multi-Agent Orchestration & Invariant-Only Blind Verification

When coordinating parallel builders and blind verifiers across a multi-subsystem feature:

1. **Cut writer ownership along low-coupling `refs("dir/")` seams (never gut feel):**
   ```ts
   const topo = await refs("src/subsystem/");
   // Assign disjoint directory/file boundaries along the lowest cross-edge cuts in `topo`.
   ```
2. **Freeze cross-stack contracts BEFORE launching parallel writers:**
   - Lock shared TypeScript interfaces, API routes (`POST /api/...`), SQL table columns, and query parameters up front in the parent checkout (or a shared contract commit) so two parallel worktrees never silently drift across a boundary.
3. **Give blind verifiers properties and invariants — never implementation walkthroughs:**
   ```text
   subagent({
     name: "verify-billing",
     task: "Blind-verify {{@sa:impl-billing}} against the user's request:\n{{@prompt:last}}\nTest these invariants directly (do NOT trust the summary): (1) half-cent rounding matches Decimal.ROUND_HALF_UP across 0..10000 bps, (2) crash mid-write recovers cleanly, (3) zero unrequested edits outside src/billing/**."
   })
   ```
4. **Parent re-runs key oracles and compares competing branches via `lab.compare`:**
   - Treat child reports as hypotheses: re-run critical tests, `lsp_validate({})`, and `diff({ view: "seams" })` in the parent checkout, and when two candidate implementations compete compare them objectively with `await lab.compare(["a", "b"], { test: "npm test", lsp: true })`.
