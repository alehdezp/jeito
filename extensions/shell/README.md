<!--
---
title: "Shell: bounded waiting, recoverable command output"
description: "Run commands without making a slow process block the next decision, and inspect large outputs without losing the underlying log."
tags: [jeito, shell, bash, jobs, leanctx]
created: 2026-07-26
status: pre-release
owns: "The approachable Shell package entrypoint"
audience: mixed
related: [THIRD_PARTY_NOTICES.md]
updated: "2026-11-29"
---
-->
# shell

![Shell — recoverable command output.](docs/images/v2-banner.svg)

A command can take longer than the agent expected without being stuck. Killing it at a timeout wastes useful work; waiting indefinitely prevents the agent from making another decision. A large command log presents the same false choice: send everything into the conversation or risk cutting off the line that explains a failure.

Shell separates **process lifetime**, **waiting time**, and **the amount of output shown to the model**. `bash` waits ten seconds by default. If the process is still running, it returns a job ID while the command continues; the agent can work on something independent or use `jobs` to wait for completion and inspect progress. This does not make dependent work safe to start early: the agent still has to wait for a result before relying on it.

## Read what matters without throwing away the run

Shell applies [LeanCTX](https://github.com/yvgude/lean-ctx) to command output. LeanCTX can reduce routine noise while protecting exact output or passing it through when compression would be unsafe. The model receives a bounded preview; the captured output remains in a named local log, so a later `jobs` check can retrieve new lines, matching lines, or the tail of that run without rerunning the command. A rerun may be expensive or produce different evidence.

The command log contains what LeanCTX produced, **not what compression removed**. When upstream writes a recovery tee, `recovery.tee.paths` names it. Tee output is buffered, redacted by upstream, and subject to upstream capture limits; it is not a live or byte-for-byte raw log. Each LeanCTX run has its own tee state directory, so repeated commands do not overwrite one another. Select `mode: "raw"` before running a command whose uncompressed output matters. Standard and error output are combined. Smaller previews do not promise less context use if the agent later reads the entire log.

A multiline command also becomes a reusable `sh-N` scratch cell. `show` displays its source without running it, `run` repeats it unchanged, `clone` copies it under a new name, and `list` shows the available cells. Twenty are retained; adding another drops the oldest. This helps with local iterations, not durable scripts, which belong in project files.

### Read command source and output in density views

The Shell card retains the supplied command with numbered logical lines and `↳` for width-wrapped continuations, separate from output. Literal tabs display as `\t` rather than indistinguishable spaces; other terminal control bytes display as escapes. When a multiline run creates a saved cell, its identity stays beside the command rather than occupying the first output rows. `Ctrl+U` changes jeito density: condensed reserves room for actual output; normal and extended reveal more retained command and output. Meaningful blank rows remain available. Omission appears only in the footer, and the expansion hint appears only when the next density reveals more; extended never promises another expansion. A saved-cell action whose call/result does not deliver source shows its action and ID, without fetching or guessing the script. Execution, model output and logs are unchanged.

## Select Bash output and compose native scripts

`mode: "auto"` is the default: direct Bash uses LeanCTX; directly dispatched, awaited Bash inside native codemode returns completed raw command output. Startup applies the caller-identity support used by gateway-dispatched calls too. Inner calls do not return a Bash job handle unless the script explicitly selects `background` or a foreground `wait`. `mode: "lean"` and `mode: "raw"` override automatic selection. The legacy `raw` boolean remains supported; contradictory selections fail before execution. A Shell lean invocation clears inherited LeanCTX re-entry/disable flags in its child environment so a parent wrapper cannot silently bypass the selected mode. Host environment and shared upstream configuration stay unchanged.

Bash and jobs return bounded text in `structuredContent.output`, with status, error, capture, and recovery metadata. Parse that field rather than the display header. A cancelled jobs inspection leaves its command or script running. Job completion cards never start an agent turn.

### Native codemode continuation applies automatically at startup

The adapter adds a 60-second foreground wait and automatic script-job continuation. Neither this wait nor the direct Bash 10-second wait stops execution. Pi still owns JavaScript evaluation, native syntax/options, discovery, store, errors, images and output handling. Script output never passes through LeanCTX. `jobs` inspects either kind: `term`/`kill` cancel scripts and their awaited Bash work; `stop`/`cont` remain command-only.

Install Shell and start ordinary Pi. [`index.ts`](index.ts) calls [`codemode-runtime.ts`](codemode-runtime.ts), `installCodemodeRuntime`, to apply retained caller scopes to the running Pi classes in memory. No installed Pi files, launcher, PATH or shell configuration change. Each new process applies support to its own runtime, including after a compatible Pi update. If Pi already supplies the native retention API, it is reused. The native evaluator and dispatcher still own execution, validation, permissions, IDs, queue admission and usage arithmetic; the bridge defers destructive scope cleanup while a script holds a lease. [`codemode-adapter.ts`](codemode-adapter.ts), `createCodemodeAdapter`, adds waiting and background selection while preserving native metadata and MCP `reachesTools` admission. [`shell-session.ts`](shell-session.ts), `executeCodemode`, owns jobs and unread progress. Native call usage is reported once without rewriting `nativeResult`. An incompatible runtime reports the concrete error and leaves native codemode and unrelated Bash/jobs intact.

Native usage remains Pi-owned: `createCodemodeAdapter` preserves the original description prefix, dynamic tool catalog, `promptSnippet` and original `promptGuidelines` array. Shell appends its continuation section only to the static and dynamic descriptions; it does not copy or rewrite Pi's guidelines or append the same section to them. Tooltap's complete contract delivers description and guidelines together, so background usage occurs once. The metadata regression in [`codemode-adapter.test.mjs`](codemode-adapter.test.mjs) covers static and repeated dynamic loadouts.

For immediate backgrounding on raw-script transports, put the optional Shell directive on the first line:

```js
// @background
const result = await tools.bash({command: "sleep 2; printf done"});
text(result.output);
```

Shell removes only that complete first line and passes the remaining body to native codemode unchanged. Native `// @options` may follow it; after removal it is again the first native line. JSON function arguments also accept `background:true`; combining the directive with `background:false` is rejected. Ordinary scripts, raw constrained sampling and native parameter preparation remain intact.

Foreground progress uses Pi's native update channel. After a job receipt, each successful `jobs({id})` inspection returns the latest unread `nativeUpdate` once, in structured data and a bounded model-readable call/status summary. Intervening snapshots coalesce; listings, failed reads and cancelled reads do not consume them. This is native call progress, not streamed `text()` stdout or an unsolicited new model turn. `delta` controls captured text separately. `nativeResult` retains completed canonical data and media; nontext media is emitted only on the first successful completion inspection, while the canonical result stays available.

The [repair skill](skills/shell-pi-repair/SKILL.md) is for actual incompatible internals or failed behavior checks, not installation or routine Pi updates. Stock Pi 1.2.0's bundled CLI is exercised by the owning integration gate; compatibility with every unknown future runtime is not promised.

### V5 dual-gear codemode runtime

Shell extends Pi's native codemode adapter ([`codemode-adapter.ts`](codemode-adapter.ts), [`codemode-store.ts`](codemode-store.ts), [`codemode-node-bridge.ts`](codemode-node-bridge.ts), [`codemode-evidence.ts`](codemode-evidence.ts), [`codemode-patch.ts`](codemode-patch.ts), [`codemode-raw-literals.ts`](codemode-raw-literals.ts), [`codemode-textbook.ts`](codemode-textbook.ts)) with five durable runtime contracts:

- **Dual-gear execution (QuickJS + Unix-socket bridged Node 24 & Python 3):**
  - **QuickJS (default):** runs inside Pi's native QuickJS evaluator with 1:1 line-preserving TypeScript stripping (`stripTypeScriptTypes`), verbatim `r'''...'''` / `r"""..."""` (and `r#'''...'''#`) raw string literals that strip at most one boundary newline without auto-dedenting, a zero-newline fluent verb prelude (`read`/`grep`/`find`/`ls`/`refs`/`diff`/`sh`/`batch`, `Pipe<T>`, `fs.*`, `graph.*`, `git.*`, `gh.*`, `s1.*`, `spill.*`, `lib.*`, `code.*`, `docs.*`, `verify.*`, `tx.*`, `web.*`, `pack()`, `all()`, `data`), and safe 1-line verb auto-return.
  - **Node 24 (`interpreter: "node"`):** executes native ESM/TypeScript via `node --no-warnings --experimental-strip-types --import <bridge-client>` over a per-call authenticated Unix-domain socket (`0o600`, random bearer token checked with `timingSafeEqual`) held open under `ctx.retainToolCalls()`. Ambient `tools.*`, `read`/`grep`/`refs`, `fs.*`, `s1.*`, `spill.*`, `store()`/`load()`, `text()`, `image()`, `pack()`, `all()`, and `data` are injected with zero wrapper lines (1:1 line numbers), while `node:module` `registerHooks` re-parents ESM resolution from the ephemeral temp script back to `ctx.cwd` so relative `./imports` and workspace `node_modules` resolve natively without writing scratch files into the repo.
  - **Python 3 (`interpreter: "python3"`):** injects a temporary `PYTHONPATH` containing `jeito.py` and `sitecustomize.py`, exposing `builtins.jeito` and `import jeito` over the same authenticated Unix-domain socket under `ctx.retainToolCalls()`. When a caller omits `ctx.retainToolCalls()` / `ctx.executeTool`, bridged interpreters fall back cleanly to standalone Bash execution.
- **Cross-interpreter shared KV store (`cm-store.json`):** `CodemodeSharedStore` (`codemode-store.ts`) persists session-scoped JSON values atomically (private temp file + `chmod 0o600` + `rename`) to `cm-store.json` inside the private session directory. QuickJS (`store()`/`load()`, inlining entries `<=64 KB` up to `128 KB` total and bridge-fetching larger keys), Node 24 (`store()`/`load()`), and Python 3 (`jeito.store()`/`jeito.load()`) commit `store()` writes immediately as crash-surviving checkpoints across throws and automatically persist JSON-serializable return values (`<=256 KB`) under both `cm-N` and `"_last"`.
- **`42 KB` (`~10.5K`-token) ACP-safe structural `Evidence` (`ev_xxx` / `spill.*`):** QuickJS keeps an internal `64,000`-token ceiling for in-script computation, while final `codemode` results structurally pack to `<=42,000` bytes (`~10,500` tokens, safely below ACP's `48.8 KB` frame ceiling; overridable via `JEITO_CODEMODE_MAX_BYTES` for tests/diagnostics). Packing never cuts mid-JSON, propagates `complete: false` from nested truncated records, spills full secret-redacted artifacts into private (`0o700` dir / `0o600` file) session-scoped `ev_xxxxxxxx` files, and appends a 3-line manifest sliceable on later turns via `spill.get(id, path)`, `spill.slice(id, start, end)`, `spill.search(id, pattern)`, `spill.rank(id, rubric)`, and `spill.list()`.
- **Persistent `cm-N` workbench cells (`cm-cells.json`):** `CodemodeCellStore` (`codemode-store.ts`) persists every executed script across QuickJS, Node 24, and Python 3 — initial or patched, succeeding or failing — atomically (`0o600`, bounded to `<=50` cells and `<=512 KB`, preserving monotonic `nextCellNumber` across `/reload`) alongside `cm-store.json`. Cells support `codemode({ id, action: ["run"|"show"|"clone"|"list"] })` parity with `bash` (`sh-N`) as well as `// @patch cm-N` edit-tool hunks (`REPLACE N..M:`, `INSERT BEFORE|AFTER N:`, `DELETE N..M`) against the saved cell's original lines without re-sending the whole script.
- **Inner `CapabilityLedger` telemetry:** tracks per-call (`details.capabilityCounts`) and per-session (`details.sessionCapabilityCounts`) invocations of inner `tools.*` and approved `__jeito_rt`/Unix-socket bridge capabilities (`graph.*`, `verify.*`, `spill.*`, `s1.*`, `fs.readJsonl`, `git_query`, `gh_query`, etc.) in structured tool metadata without adding model-visible noise.

## Session and security limits

Each loaded Shell instance owns a private `jeito-shell-*` directory under the operating system temporary directory. Logs are created with private file permissions. Shutdown on quit, reload or session replacement ends owned running and stopped jobs, waits for termination, then removes only that instance's files. If termination fails, cleanup reports the failure and retains the logs and ownership state for another attempt. Other instances keep their own cells and logs. Saved output can contain secrets: Shell does not redact it or isolate commands from the host.

Incremental reads advance over captured text even if a preview omits some of it; retrieve omitted text from the saved log. If capture fails, the result identifies the retained byte count and missing output. Delta cursors retain incomplete trailing UTF-8 bytes; filtered deltas also retain unfinished lines until the line or command completes. Lines above 64 KiB, and fragments starting inside an earlier line, are explicitly reported as unscanned. Their full bytes remain in the log.

Regex filters run in a separate worker with a one-second scan budget. A timed-out or cancelled scan returns an error, leaves the cursor unchanged, and keeps the captured log for another read.

Failed or cancelled job reads leave completion notifications pending. A failed completion-card save is reported on the next job inspection.

Cancelling a foreground call terminates its process groups. Cancelling a `jobs` polling wait only stops that wait: intentionally detached work continues. Soft-wait expiry also leaves the command running. Shutdown and `signal: "term"` resume stopped groups, send TERM, then escalate to KILL after a short grace period. A private Node anchor keeps each launcher group alive while its command or redirected descendants remain, even after the command parent exits. Anchors reserve group identity through TERM/KILL and are released after ordinary work ends; one owner timer checks retained descendants. This adds one small Node process per active launcher group and startup overhead. It is process-group ownership, not a sandbox: programs that deliberately escape into an unrelated daemon are outside that guarantee.

Shell registers `bash` and `jobs`, lifecycle hooks and the capability-gated native codemode adapter. It exposes the `shell-pi-repair` skill, not another evaluator or dispatcher. Pi already saves oversized tool output; Shell adds soft waiting, command-aware handling and selective inspection across job lifetime. Neither total cost nor task speed has been benchmarked here.

## Install from a checkout

Requires Node.js 22.19.0 or newer, npm, Pi satisfying the package's `@earendil-works/pi-coding-agent >=0.82.1` peer dependency, Bash and `tar`. The LeanCTX runtime selector provides macOS and Linux ARM64/x64 artifacts, including Linux GNU and musl; it does not support Windows. These are package targets, not a tested platform matrix. Initial preparation needs network access to the LeanCTX GitHub release. No API key is needed.

Prepare dependencies first:

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace @alehdezp/jeito-shell \
  --include-workspace-root=false
```

Only if npm succeeds, register the prepared checkout:

```bash
pi install "$PWD/extensions/shell"
```

Keep the checkout at the registered path and restart Pi. Do not register it beside the jeito aggregate or another extension that supplies the same tools. Pi local-path registration does not prepare dependencies; Pi Git sources cannot select one monorepo subdirectory. Standalone installation does not apply host-owned prompt or tool-routing defaults. See [installation and updates](../../docs/getting-started.md).

npm `postinstall` prepares LeanCTX 3.10.5, checking the pinned archive SHA-256 and binary version. Preparation snapshots existing runtime data, including symlink targets, then uses upstream `config set tee_mode always` before replacing the runtime; unrelated settings and redaction configuration are preserved. It retains the predecessor until publication succeeds and restores it if publication fails. If restoration also fails, the error names the retained recovery directory. Verified 3.9.12 remains loadable until a stopped-Pi upgrade, but only 3.10.5 is reused by preparation. Startup checks runtime identity, executable status and binary hash; it never downloads, repairs or rewrites configuration. State stays under ignored `.runtime/`, without changing global `PATH` or shell startup files. If the runtime is missing or altered, stop Pi, run `npm run setup:lean-ctx` from this extension directory, and restart after successful preparation.

### Automatic codemode support at startup

No extra setup command follows installation. The TypeScript extension loader supplies Pi's live SDK classes; Shell augments those classes in memory and registers its native codemode adapter. Keep this bridge in a `.ts` module reached by the extension loader: native `.mjs` SDK imports can resolve a different modular copy from Pi's bundled CLI, so patching that copy does not establish running-process support.

The bridge is installed once per live Pi class, survives extension reload without stacking wrappers, and retains only leased caller lineages. Session/branch changes invalidate old contexts; cancellation still uses the native and Shell job signals. It does not download, fork, restart or redirect Pi. Existing processes keep the code they previously loaded until their normal reload/restart; no process is stopped by installation.

### Verify or diagnose an incompatible runtime

`npm run test:stock-pi --workspace @alehdezp/jeito-shell` discovers the current Node installation's Pi and exercises its actual configured CLI with current Shell, a local scripted provider and local MCP server. It checks immediate backgrounding, production 60-second continuation, protected nested work across agent turns, permissions, cancellation, unread progress, native MCP waiting and both Tooltap nesting directions. This is a developer regression check, not an installation step or startup gate.

The legacy `pi-runtime/` separate-source patch helpers were retired once Pi 1.5+ adopted the in-memory bridge (`codemode-runtime.ts`). They are not the ordinary launch path and must not be configured as a command wrapper to obtain this feature. A separately modified SDK passing tests is not proof that stock Pi loaded the in-memory bridge; exercise the actual CLI and its extension SDK mapping. Tests use isolated agent directories and no real provider credentials. They establish the tested runtime behavior, not live-provider raw-grammar acceptance or release readiness.

Direct native MCP discovery is covered. A gateway can still start codemode before a connecting MCP server finishes discovery, also observed with Pi's original native factory. That separate registered-target preparation issue is outside this continuation change; do not treat the two general gateway nesting checks as a guarantee of delayed MCP-through-gateway admission.


## Verification and attribution

The tests use private disposable instances and local archives. They cover cancellation, independent instance cleanup, stopped and resistant descendants, capture failures, output recovery and installer rollback. They do not establish live compression quality or network installation:

```bash
npm test --workspace @alehdezp/jeito-shell
```

LeanCTX owns compression; the shell integration adapts `pi-lean-ctx`. [Third-party notices](THIRD_PARTY_NOTICES.md) record the integration boundary and Apache 2.0 attribution for LeanCTX (Copyright 2026 Yves Gugger). Tests establish command execution and output recording, not a speed advantage, provider behavior, or an improvement in agent outcomes.
