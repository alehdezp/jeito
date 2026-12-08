---
title: "Dynamic Hooks, Situational Redirects & Teaching Salience Contract"
description: "How dynamic runtime hooks earn action without false alarms, and how pre-compiled mastery in SYSTEM.md and codemode-textbook sticks across Go, Rust, Python, TypeScript, Docs, and Web sessions."
tags: [jeito, behavioral-contract, hooks, teaching, salience, freeze-frame]
created: 2026-12-07
updated: "2026-12-07"
status: active
owns: "Hook outcome taxonomy (HELPED/IGNORED/DERAILED), behavioral edge-case redirect design, pre-compiled teaching laws, and Freeze-Frame audit protocol"
audience: contributor
related: [README.md, mentality-and-reasoning.md, tools-and-handoffs.md, probes.md]
---

# Dynamic Hooks, Situational Redirects & Teaching Salience

Our live Freeze-Frames across Go (`k6`), Rust (`arazu`), and Python (`recli`) established a sharp empirical law:
- **Passive advice buried inside a 115 KB JS-centric manual or appended to a green tool receipt (`[shape] 7 duplicated blocks`) is ignored ~90% of the time.**
- **False-positive hooks (`MONEY_SCALING_RE` on `audit.ts` or Rust `* 100.0`) destroy trust and derail closeouts.**
- **Crisp, exact-boundary runtime hooks (`[completion-claim-gate]`, 4 lines at the exact moment of an unverified claim) stay 100% alive across 50+ turns and permanently improve behavior.**

---

## 1. Dynamic Hook Outcome Taxonomy (Audited on Every Trace)

Every time a hook or recommendation fires in a trace, classify its real behavioral effect into one of three outcomes:

| Outcome | Definition | Required Action |
|---|---|---|
| **`HELPED`** | Agent changed course in response and caught a real bug, extracted a rotting coordinator, verified an unread config key, or avoided a dead end. | Keep and protect with regression tests. |
| **`IGNORED`** | Hook fired accurately, but agent read right past it with zero behavioral change (e.g., `[shape]` lines on `recli` Waves 1–4). | Fix delivery timing, authority phrasing (e.g., explicit in-scope refactoring permission), or delete passive noise. |
| **`DERAILED`** | False positive or mis-scoped warning that wasted turns or pulled closeout attention away from real defects (`MONEY_SCALING_RE` on `audit.ts`, Rust `* 100.0`, `[Zoom-Out Check]` on fixed-interface specs). | Immediate bug — tighten predicate strictly or demote/delete. |

---

## 2. Behavioral Edge Cases Worth Dynamic Redirects (Precision Bar: `<= 5%` FP)

Rather than adding generic reminders, target exact high-leverage behavioral failure boundaries:

1. **Unverified Completion Claim (`[completion-claim-gate]` — Proven `HELPED`):** Fires 1 concise receipt-backed nudge if the agent claims tests/checks passed after a code edit without a clean post-edit run or with unresolved LSP/test failures.
2. **Coordinator Growth & Duplication Cliff (`[coordinator-cohesion]`):** Fires when a session appends `>=25` net lines into a tracked production file already `>600L` across `>=2` edits (or `>=3` duplicated `>=8L` blocks), explicitly stating that **extracting a cohesive sibling module/helper is in-scope maintenance, never scope creep** (directly addressing `recli` Turn 54).
3. **Orphan Added Config / Env Key (`[orphan-config-key]`):** Fires pre-settle if the session added a new `UPPER_SNAKE_CASE` env/config key in compose/env/config files that has `0` production code readers (directly addressing `s5` `QUOTA_ENFORCEMENT_MODE`).
4. **Repeated Search-Tool Escape (`[tool-escape-redirect]`):** Fires once per session if an agent runs `>=3` consecutive `bash("git grep")` / `bash("rg")` commands — both redirecting to `grep({ patterns, expandTests: true })` / `refs` AND logging the escape as a tool-quality defect for us to investigate.
5. **Unproven Speculative Workaround (Open Exploration Area):** Explore clean, non-noisy detection when a greenfield library-adapter session writes `>300L` into a single entrypoint before compiling/running a minimal native-library build once.

---

## 3. Teaching & Pre-Compiled Mastery Laws (Making Upfront Mastery Stick)

`config/SYSTEM.md`, `config/APPEND_SYSTEM.md`, and `extensions/shell/codemode-textbook.ts` act together with tool descriptions, tool outputs, and hooks as **one whole ecosystem**. **Warning:** Never cut prompt or textbook size for line-count or byte-count vanity — unisolated prompt cuts can silently strip load-bearing depth habits and cross-organ idioms even when turn counts look faster. Every change to upfront guidance must be verified on full turn-by-turn transcripts and 3-way blind quality comparisons (`Prior jeito` vs `Candidate` vs `Stock Pi`):

1. **Workspace-Matched Mastery Delivery (Zero Monoculture Pollution):** Detect the active repo's stack at session start (`Cargo.toml`, `go.mod`, `pyproject.toml`, `package.json`/`.tsx`, `ego-browser`, docs vault). Preserve full rich JS/TS/React/Browser/Vault mastery on JS/TS/Web repos while giving Rust, Go, and Python sessions clean polyglot mastery without 49 KB of React `useEffect` / `ego.fillReact` / `ws.gmail` / `?rev=HEAD` wallpaper.
2. **State Every Law Once — Zero 5× Repetition & Zero Slogan Jargon:** Stacking overlapping taxonomies (`Byte-0` → `Operating Soul` → `Fast Router` → `Oracle Compass` → `Partner Stance` → `8 Scenarios` → `6 Flows` → `<addendum>`) with internal slogans (`20× elevation`, `Beyond-Orthodoxy Rival`, `100-Run`, `Anomaly-First ShapeDigest v2`) triggers immediate boilerplate-blindness. Use plain, direct engineering English.
3. **Concrete, Un-Rationalizable Rules Over Abstract Adjectives:**
   - *Tuned out:* `"Write deep, maintainable modules and keep code clean."`
   - *Followed:* `"Before adding >30L to a file already >600L or with >=3 duplicated blocks, extract the seam — splitting an overgrown coordinator across waves is in-scope maintenance."`
4. **Discovery-by-Response Over Upfront Memorization:** Surface exact recovery syntax inside tool responses at the exact moment of need (`RESUME patch_draft_N` achieved `100%` adoption with near-zero upfront text) rather than asking agents to memorize 20 pages of edge-case DSLs on Turn 1.
5. **Zero Unresolved STOP-Rule Collisions:** Distinguish clearly between genuinely silent/contradictory public contract forks (STOP in `<=5` lines) vs. explicit complete specifications / locked test suites (execute crisply with zero STOP paralysis).

---

## 4. Freeze-Frame Salience Audit Protocol

Never assume a prompt edit or hook works because it reads well to a human. After any significant change to `SYSTEM.md`, `codemode-textbook.ts`, or `guidepin`, freeze a real Tier-1 or Tier-2 trajectory at Turn 1 and a mid-run turning point via `scripts/eval/freeze-frame-interview.mjs` (`question:` parameter) and ask:
1. *Which lines in the system manual actually guided your decision at this turn?*
2. *Which sections did you mentally tune out, find confusing, or dismiss as irrelevant — and why?*
3. *Why did you skip tool X or ignore hook Y here?*
