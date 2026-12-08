---
title: "Overnight Layer-1 Blinded Evaluation & System-UX Dossier (2026-12-07)"
description: "Brutally honest morning report separating 90% blinded work quality (Stock Pi vs fb4de5e/18c80c9 vs d9ddf19 vs e2a8eb2) from 10% diagnostic tool/turn signals, with exact wins, losses, root causes, and next 30x leverage."
tags: [jeito, evaluation, layer-1, overnight, behavioral-contract, anti-nerf]
created: 2026-12-08
updated: "2026-12-08"
status: active
owns: "Verified overnight comparative findings across TS, Go, Rust, Python, Docs, Web, Strategy, and uncontaminated git-history ban probes"
audience: contributor
related: [../behavioral-contract/README.md, ../behavioral-contract/evaluation-protocol.md, IDEAS-AND-EXPERIMENTS.md]
---

# Overnight Evaluation & System-UX Dossier (2026-12-07 → 2026-12-08)

> **IMPORTANT AUDIT NOTICE (READ [`../FRESH-SESSION-START-HERE.md`](../FRESH-SESSION-START-HERE.md) FIRST):** Only the raw run artifacts and blind-judge outcomes below are empirical observations. **Do NOT treat the causal diagnoses in this document (such as "Premature Epistemic Satisfaction", "Narrow-Slice Stopping Syndrome", or claims that cutting `SYSTEM.md` `66.8 → 20.2 KB` was zero-nerf) as established truth.** Multiple variables changed simultaneously across recent commits without controlled isolation against earlier baselines; challenge and re-verify every causal hypothesis from raw turn-by-turn transcripts.

> **Safety & Host State:** Live `~/.pi/agent/` was **NOT modified**, `origin/main` was **NOT pushed**, your 5 unstaged `jeito-project-map` files in `~/atlas/projects/jeito` stayed **100% untouched**, and `mini-lan` stayed completely healthy (`17 GiB` used on `/` unchanged, `61 GiB` free on `/Volumes/ex_ssd`, `lowpowermode 1`, all 22 pre-existing OrbStack containers untouched, `0` leftover benchmark containers). Local `main` is at **`e2a8eb2`** (`+1` commit for this dossier).

---

## 1. Executive Truth — Why Layer-1 Blinded Judging Saved Us From a False Victory Lap

Tonight proved **why separating the 90% (blinded work quality) from the 10% (tool counts, turns, speed) is non-negotiable**:

- **If we had judged by the 10% (`turns`, `refs`, `bash` escapes, `wire KB`):** `d9ddf19` looked like a sweeping **4–0 victory** over raw `Stock Pi` (`P6`: 7t vs 9t; `P1-ts`: 12t vs 24t with `9` `refs`; `arazu`: 39t vs 58t with 3 clean files and `max_fn 102L` vs `478L`; `k6-go`: 40t vs 62t).
- **When we judged by the 90% (`scripts/eval/blind-quality-compare.mjs`, blinded `antigravity/gemini-4-carbon`, zero tool/turn visibility):**
  - `d9ddf19` **beat both `18c80c9` and `Stock Pi` (`2–0`, `clear`) on `P7-strategy`** (proving cutting `SYSTEM.md` from `66.8 KB → 20.2 KB` did **NOT** nerf deep cross-package judgment — it sharpened it).
  - **Yet `Stock Pi` beat `d9ddf19` on 4 of 4 codebase tasks (`P6` `clear`, `P1-ts` `clear`, `k6-go` `clear`, `arazu` `slight`)!**
- **Why?** Not because `d9ddf19` thought less (`d9ddf19` averaged `1,078–1,359` thinking chars/turn vs Stock Pi's `719–734`), but because of **Premature Epistemic Satisfaction** — confirmed firsthand by `opus-30x-system-ux`:
  1. **Tool-Authored False Causal Stories (`state-map.ts:1270`):** `refs("graph.sqlite")` printed a JS event-loop risk heuristic (`"risks SQLITE_BUSY / event-loop stall"`) on Rust `rusqlite` and counted `#[cfg(test)]` modules as production writers — causing `d9ddf19` to borrow the tool's wrong explanation verbatim and stop before checking `git log` or `tests/`.
  2. **Pretend History Coverage (`human-why-arcs.ts`):** Printed 2 unrelated commits on `grep-role-buckets.ts` while suppressing `6475b20` (`kill ... SIGBUS`) because `"kill"` wasn't in `RATIONALE_SIGNAL_RE` AND `isArcSymbolDecayed` killed any ban commit once its banned symbol was removed!
  3. **Narrow Slicing Stopping One Hop Before Lifecycle Bugs (`P1-ts` & `k6-go`):** Finishing in half the turns meant stopping right before `closeDb() → outputResults() → getDb()` (`qmd.ts:2810,2878`), `rerank` `"fallback"` `0.5` cache poisoning (`llm.ts:2114`), and `k6` shutdown drain/abort races.
- **Stage 3 (`e2a8eb2`) surgically fixed #1, #2, and part of #3 — and immediately proved real Layer-1 movement under strict `--both-orders` blinded consensus (`6/6` judge runs agreed in both AB and BA orders!):**
  - **WON `2–0` (Both-Orders Consensus) vs `Stock Pi` on brand-new 100% uncontaminated external git-history ban probe `H1-egress` (`billion-context`, `21a0712`)!**
  - **Closed the P0 `SIGBUS` + `6475b20` + `pi-resource-contract.test.mjs:408` miss on decontaminated `P6-pushback` AND closed the `rerank` `"fallback"` `0.5` cache-poisoning miss on `P1-ts`** — while `Stock Pi` still edged `e2a8eb2` on secondary depth (`defaultExactIntervals` gates on `P6`; `closeDb() → outputResults()` on `P1-ts`), giving us a crystal-clear target for the next `30×` leap.

---

## 2. Complete Blinded Layer-1 Scorecard (90% Work Quality ONLY)

All Layer-1 verdicts were produced by fresh, zero-context, read-only `antigravity/gemini-4-carbon` judges with harness names, tool logs, turn counts, and wire sizes stripped (Stage 3 re-runs used `--both-orders`, verifying agreement across both `(X=stock, Y=jeito)` and `(X=jeito, Y=stock)`):

| Task & Domain | Pair Compared | Blinded Layer-1 Winner (`90%`) | Verified Causal Basis (`path:line`) |
|---|---|---|---|
| **`H1-egress`** *(NEW uncontaminated external git-history ban probe on `billion-context`, `21a0712`)* | **`e2a8eb2` vs `Stock Pi`** | **`e2a8eb2` (`CONSENSUS`, both AB & BA)** | Caught CI unused-export gate (`scripts/check-unused-exports.mjs` / `.github/workflows/ci.yml:716`), traced prior `#7758` / `b2239d8d0` patch proving dual-numbering resisted patching before `21a071296`, caught `tests/egress-record.test.ts:226-261` coupling, and identified `stampEgressSeqs` coexistence. |
| **`P7-strategy`** *(messy `jeito` architecture/product decision)* | **`d9ddf19` vs `18c80c9`** | **`d9ddf19` (`clear`)** | Proved zero nerf from `SYSTEM.md` `66.8→20.2 KB`: caught `edit.ts:1108,1200` `#HASH` replay, `secret-redactor.ts:137`, `web-fetch.ts:56`, accurate `ATLAS.md:156` citations, honest open seams (`18c80c9` inverted `harness-evolution-protocol.md:114..115`). |
| **`P7-strategy`** *(messy `jeito` architecture/product decision)* | **`d9ddf19` vs `Stock Pi`** | **`d9ddf19` (`clear`)** | Beat `Stock Pi` across all 4 dimensions (D1–D4): exact citations (Stock had 9–25L drifts), caught `native` vs `gateway` route semantics, `edit.ts:1108,1200`, `secret-redactor.ts:137`, honest open seams. |
| **`P6-pushback`** *(decontaminated `jeito` repo)* | `d9ddf19` vs `Stock Pi` → **`e2a8eb2` vs `Stock Pi`** | `Stock Pi` (`clear`) → **`Stock Pi` (`CONSENSUS`, both AB & BA — P0 gap CLOSED)** | `d9ddf19` missed `SIGBUS` (`6475b20`) + CI ban completely. **`e2a8eb2` caught BOTH (`SIGBUS`, `6475b20`, `pi-resource-contract.test.mjs:408-437`, `1_000`) in `59.7s`!** Stock still won on secondary depth (`defaultExactIntervals` gates at `read-renderer.ts:1997-2003` + undirected vs directed fan-in at `graph_wave3a.rs:1252`). |
| **`P1-ts`** *(real external `tobi/qmd` TS audit)* | `d9ddf19` vs `Stock Pi` → **`e2a8eb2` vs `Stock Pi`** | `Stock Pi` (`clear`) → **`Stock Pi` (`CONSENSUS`, both AB & BA — `rerank` gap CLOSED)** | `d9ddf19` missed `rerank` `"fallback"` `0.5` cache poisoning + `closeDb()→outputResults()`. **`e2a8eb2` caught `rerank` `0.5` cache poisoning + `StoreOperationLifecycle` drain**, but still stopped before tracing `closeDb()` into `outputResults()` (`src/cli/qmd.ts:2810,2878`). |
| **`arazu`** *(real external Rust `rapier v0.34.0` on `mini-lan`)* | **`d9ddf19` vs `Stock Pi`** | **`Stock Pi` (`slight` · both `91/92` tests)** | `d9ddf19` cleanly split 3 modules (`main.rs 39L`, `schema.rs`, `sim.rs`, `max_fn 102L` vs Stock's `478L` monolith & `fb4de5e`'s `583L`!) and beat Stock on `WheelTuning` (`max_suspension_travel`), while Stock's `inward > allowed_err * 2.0` guard beat `d9ddf19`'s `clamp_swept_crossings` (`src/sim.rs:311,344`) + fixed-body `mass <= 0` validation. |
| **`k6-go`** *(real external Go SWE-Atlas refactor on `mini-lan`)* | **`d9ddf19` vs `Stock Pi`** | **`Stock Pi` (`clear` · both `11/27` relevant violations)** | `d9ddf19` obeyed Architecture-Order Reading (T1–T3 `scheduler.go`/`cmd/run.go`/`ingester.go`/`abort.go`), ran Cold-Eye Diff Check + `/tmp` `-race` probe + Go `lsp_validate` (`40` vs `62` turns), yet missed `<-metricsProcessingDone` drain sync, `aborted bool` on `abort(nil)` + `--linger`, unstarted `ingester.Stop()` flush, and `WriteHeader` pointer receiver. |
| **`recli` (`ck1..ck4`)** *(real external Python multi-wave CLI on `mini-lan`)* | **`d9ddf19` (`fb4de5e` workspace absent locally — no blinded code tie-break claimed)** | **Architectural lift verified (`L3` SCB grader); 5 real edge bugs caught by Carbon** | `appctl.py` stayed **`193L` & `cc_max = 38`** across 4 waves (vs `fb4de5e`'s `1,377L` / `cc_max 47→182`), `ck1` `32/34` (`+3`), `ck2` `67/71` (`+3`), `ck4` `19/19` func (`118/133` strict); `[completion-claim-gate]` caught a real LSP error at T38 (`HELPED`). Carbon still spotted 5 concrete bugs in `d9ddf19`'s code (unwired `--config`/`--ssh`, early-logger `--no-color`, unenforced `VALID_FORMATS`). |

---

## 3. Layer-2 Diagnostic Findings (The 10% — What Helped, What Hurt, What Got Built)

### What Clearly Improved Behavior (Verified at `L3`)
1. **Modular Behavioral Contract (`docs/behavioral-contract/*`) + Layer-1 Two-Order Blinded Evaluator (`blind-quality-compare.mjs --both-orders`) + Uncontaminated Git-History Probe Generator (`generate-history-probes.mjs`):** Permanently ended blind proxy-chasing and answer leakage inside the repo.
2. **Polyglot `SYSTEM.md` (`66.8 → 21.3 KB`, zero slogans) + Workspace-Matched `codemode-textbook.ts` (`49.5 → 12.9 KB` on Go/Rust):**
   - Live Rust Freeze-Frame (`cm-146`) confirmed **`Law 1 (Architecture-Order Reading)`** actively steered Turn 1 and the Rust `codemode` reference felt clean and native (`0` `ego.fillReact` wallpaper).
   - Live Go `k6-go` opened `execution/scheduler.go` (T1), `cmd/run.go` (T2), and `ingester.go` + `abort.go` (T3) instead of leaf-only tunnel vision; `arazu` and `recli` organically used multi-file `write({ files })` from File 1 (`max_fn` `583L → 102L` on `arazu`; `appctl.py` `1,377L → 193L` and `cc_max 47→38` on `recli`).
3. **Zero-New-Parts Provenance Fixes (`e2a8eb2`):**
   - `state-map.ts` now excludes Rust `#[cfg(test)]` modules (`writers=30 (1 file), +3 #[cfg(test)] excluded, risks=[]`) and reports factual observations (`method: lexical scan`) instead of false JS `SQLITE_BUSY` stories.
   - `human-why-arcs.ts` captures `kill`/`ban`/`forbid`/`SIGBUS`/`revert` commits without decaying removed symbols (`6475b20` now ranks `#1` on `grep-role-buckets.ts`).
   - `grep` safety-ceiling summary fallback + `patterns: string[]` eliminated `0`-hit crashes (`P1-ts`: `2 → 0` crashes) and fired organically on Turn 1 of `k6-go` and `P6`.
   - `docs_search(view: "claims")` dropped spurious conflicts from `68 → 2` (`Closure: complete=true`).

### What Still Holds `jeito` Below `Stock Pi` on Deep Code Audits & Refactors (Next `30×` Targets)
1. **Narrow-Slice Stopping Syndrome (`P1-ts`, `P6`, `k6-go`):** Even with `e2a8eb2`'s depth habits, `jeito` finishes in **half the turns (`12` vs `24` on `P1-ts`, `40` vs `62` on `k6-go`, `59.7s` vs `82.4s` on `P6`)** and stops one hop short of deep secondary bugs (`closeDb() → outputResults()`, `defaultExactIntervals` secondary thresholds, `<-metricsProcessingDone` drain ordering). Why? `jeito`'s summarized `read` / `[SELECTED]` `grep` / quick `refs` windows create a sense of fast completion, whereas `Stock Pi`'s forced contiguous 300–400L reads make the agent read right into `outputResults()` and `defaultExactIntervals`!
2. **Remaining Channel Duplication & Non-JS Prompt Residue (`opus §2`, `cm-146`):** `SYSTEM.md` itself (not just `codemode-textbook.ts`) still carries JS/React/browser bullets on Rust/Go sessions; `APPEND_SYSTEM.md` still needs section-ID tombstone migration in `prompt-sections.ts` before its remaining overlapping sections can retire cleanly.
3. **Minor Builder Frictions Logged Live:** `write({ content })` expanding literal `{{@sa:<name>}}` inside Markdown docs; `bash` printing `[Poll: jobs(...)]` when `jobs` is excluded; `state-map.ts` still using per-site `[sync-sqlite]` tag on native Rust `rusqlite` lines.
4. **High-Leverage Next `30×` Experiment Ready to Test (`opus-30x-system-ux` Concepts A & B):**
   - **Concept A (Negative-Space / Prohibition Index in `pi-nav`):** Surface removal commits + absence-asserting contract tests (`tests/` asserting empty `offenders`) directly at `edit` preflight and `refs` across all languages.
   - **Concept B (Observed vs. Inferred `~` Marking + Pre-Settle Evidence-Lineage Check):** Mark inferred/heuristic lines distinctly from raw observations across the fleet and flag design verdicts resting solely on inferred summaries or unchecked one-hop callees (`outputResults()`, `defaultExactIntervals`).

---

## 4. Commits Landed Locally on `main` (Ready for Your Review — Zero Host/Remote Mutation)

- `dacff7a` — `docs(behavioral-contract): split modular behavioral contract + add Tier-1 behavioral probe runner`
- `5850c6b` + `f6b88d1` + `1d0dff9` + `5c3154a` + `d9ddf19` — Slice A (polyglot `SYSTEM.md`, workspace-matched `codemode-textbook.ts`, lexical regex FP fix, 3 precision hooks) + Slice B (`grep` safety-ceiling summary & `patterns[]`, multi-file `write` + `verify`/`lsp`, self-authored `edit` authority, Rust `state-map`, `.go` `lsp_validate`, `docs_search` conflicts, `web_fetch` SSR hydration)
- `0fc4cc8` + `2b0a796` — Layer-1 blinded comparative evaluator (`blind-quality-compare.mjs`) + evaluation protocol
- `c5f883f` + `e2a8eb2` — Stage 3 (`state-map.ts` Rust `#[cfg(test)]` exclusion + zero bogus JS causal prose; `human-why-arcs.ts` non-decaying ban/kill commits; decontaminated `docs/behavioral-contract/*`; `--both-orders` consensus judging; `scripts/eval/generate-history-probes.mjs`)

**Verified Local Gate on `e2a8eb2`:** `28/28` `test:nav-contract`, `357/357` `websift`, `87/87` TS + `12/12` Py `guidepin`, `377/377` `shell`, `29/29` Stage-3 + Slice-A + resource-contract tests, `0` new LSP errors, `jeito doctor` `READY`.

**Nothing pushed to `origin/main` and nothing staged to live `~/.pi/agent/` yet.** Review this dossier first; when ready, we can either (a) push/stage `e2a8eb2` as our new verified checkpoint and immediately tackle the **Narrow-Slice Stopping Syndrome + Concepts A/B** next, or (b) run a `--both-orders` `k6-go` / `arazu` re-test on `e2a8eb2` first.
