---
title: "jeito monorepo contributor instructions"
description: "Package, installation, documentation, runtime, tool-routing, UI, verification, and dependency boundaries for jeito contributors."
tags: [jeito, monorepo, contributor-guide, package-ownership]
created: 2026-07-25
updated: "2026-12-03"
status: active
owns: "Repository-wide contributor invariants and owner routing"
audience: contributor
related: [CONTRIBUTING.md, docs/README.md, docs/harness-evolution-protocol.md]
---

# jeito contributor instructions

[`CONTRIBUTING.md`](CONTRIBUTING.md) is the public workflow; [`docs/harness-evolution-protocol.md`](docs/harness-evolution-protocol.md) owns **how `jeito` is evolved, evaluated, and sparred on** (firsthand dogfooding & escape-hatch law, cross-tool harmony, multi-turn council interrogation, definition of better thinking/work, and the 3-Arm Oracle Ceiling experimental lifecycle). Read [`docs/harness-evolution-protocol.md`](docs/harness-evolution-protocol.md) before changing any tool contract, retrieval/ranking logic, connected graph behavior, renderer, hook, or guidance. A nested `AGENTS.md` may narrow these rules for its package but cannot weaken them.

## Operating mindset and evolution gates

- **Own the `20×–30×` Creative Bar Outright (Zero Waiting, Zero Pendulum Swings):** Making a broken tool "just work" is `0.1×` baseline maintenance, never the goal. Every orchestrator and spawned agent owns generating, stress-testing, and refining bold `20×–30×` ideas by default — never waiting for the user to supply creative leaps, never treating off-the-cuff user brainstorm examples as either rigid build orders or things to reflexively discard, and never letting conservative subagent priors water down ambition. Explore what already lives dark inside our native Rust/V8/SQLite/AST substrate (`pi-nav`, `V8 REPL`, `FrameStore`, `ego-browser`), invent representations that collapse 8 manual steps into 1 unmistakable answer, kill ideas that add latency or clutter, and evolve what multiplies the whole engine.
- **Integrated Engine & Anti-RL-Target-Gaming Law:** Treat `jeito` as **one high-compression engine (`300%` raw potential running at `1%` when parts are out of phase)**, never a bag of isolated features. Actively resist the LLM RL reflex to chase numeric targets, tool-call counts, token `%` cuts, invented scoreboard acronyms, or test-pass badges. Quality is **mechanical and cognitive coherence across the whole trajectory** (*zero knowledge -> clean flow understanding -> right-shape tool/notebook composition -> verified edge-case-complete work with zero manual hand-cranking*). Distinguish **`0.1× Baseline Mechanical Repair`** (`0` evolution credit) from **`20×–30× Competing-Prototype R&D`**.
- **Whole-Engine Reference Map & R&D Roles:** Judge every change against phase alignment across all connected organs (`refs` unknown-to-known flow+read+topology+value-trace ↔ `read` spatial+JSON-slice+repeat-dedupe ↔ `grep` exhaustive+ranked ↔ `docs_search` authoritative claims ↔ `edit`+`lsp_validate` honest static gates ↔ `codemode` V8 `[heap:]`+`ws.*`+`ego.tab`+`probe`/`tx.fork`/`verify.race` ↔ `subagent` `delivery:"ping"`/`attach` ↔ `billion-context` in-turn re-anchoring & unthrottled `stall-guard` thinking — full map in `docs/harness-evolution-protocol.md` §0.2). Repo-resident R&D specialist roles live in `.pi/agents/jeito-{inventor,taste-breaker,journey-forensics,builder}.md`.
- **Eat `jeito`'s own cooking (Gate 1):** Use `jeito`'s own tools (`refs`, `read`, `grep`, `find`, `docs_search`, `diff`, `edit`, `codemode` tool verbs) while working in this repo. Any temptation to bypass a `jeito` tool via `node:fs` (`readFileSync`/`readdirSync`) or `bash` `rg`/`cat`/`sed` — or calling a tool once and abandoning it for manual reads — is a P0 product defect to diagnose and solve at the root.
- **Advance agent-native harmony; never regress to 1990s shell clones (Gate 2) & Multi-Turn Council Interrogation (Gates 3–4):** Never strip structural, fuzzy, range, or graph intelligence out of primary tools to hide v0.1 defects, and never add duplicate TypeScript regex shadow parsers when native Rust/AST owners exist. Primary reasoning and taste stay with the orchestrator: interrogate subagent reports across `>=2` turns (`subagent_resume`/`subagent_send`) without praise or deference, test across real user repositories and verbatim human prompts (never coached synthetic prompts), and diagnose fixable v0.1 rough edges instead of lazily killing high-ceiling ideas.
## Package and installation ownership

- The root `package.json` is the full-harness aggregate. First-party extensions live under `extensions/<behavior>/` with their own workspace packages. All but suite-only guidepin have standalone Pi resources and an installation path from a cloned checkout.
- The aggregate owns 10 first-party extensions: Shell, tooltap, draft-lift, guidepin, websift, codeweave-pi, Stall Guard, blocklist, FFF Search, and idle-hibernate; it requires Pi `>=1.5.0` (`1.7+` recommended). Context Diagnostics remains a standalone development package. Guidepin's reminder hook and goal-management skill are suite-only resources.
- npm prepares dependencies and extension-owned runtimes; Pi registers them. A failed npm step must not be followed by `pi install`.
- Pi Git sources cannot target a monorepo subdirectory. Standalone remote delivery needs a separate repository; local-path installation uses the prepared extension checkout.
- Never register the aggregate and one of its contained extensions together unless the aggregate explicitly excludes the duplicate resources.
- Pi extension startup remains read-only: it does not install, download, or repair package state. Exception: a normal-command pre-launch bootstrap explicitly configured through jeito-setup may discover the current Node installation's Pi and automatically prepare and verify a separate patched runtime before starting Pi. It must leave installed and loaded copies untouched, publish only a complete verified successor, preserve the working predecessor on failure, and refuse incompatible updates rather than silently selecting stock Pi or an older version. Preserve public tool and command names unless a separate migration decision changes the contract.
- `skills/jeito-setup/SKILL.md` is the guided package front door. It discovers extension-owned setup policy; it does not duplicate or override it.

## Documentation and publication

- The root README is a compact router. [`docs/getting-started.md`](docs/getting-started.md) owns installation; [`docs/README.md`](docs/README.md) owns routing; [`docs/publication-readiness.md`](docs/publication-readiness.md) owns unresolved release gaps.
- Update the current owner of a claim instead of creating a parallel authority. Current reference docs own behavior; ADRs own durable reasons; plans and `.pi/goals/` do not become public runtime authority.
- [`config/APPEND_SYSTEM.md`](config/APPEND_SYSTEM.md) owns the baseline evolving-intent contract; [`goal-management`](extensions/guidepin/skills/goal-management/SKILL.md) owns its scaffolder, templates and deeper workflow. Reuse these owners rather than adding another goal procedure here. The skill and reminder hook load with the aggregate.
- Preserve useful superseded ADRs and label them historical. Remove broken current routes and obsolete package/tool names; do not rewrite history to look current.
- First-party documentation audits exclude `node_modules/`, `.runtime/`, dependency/vendor trees, generated state, caches, test fixtures, research corpora, and pristine upstream documentation.
- Do not claim a public Git release, supported platform, private reporting channel, or license that has not been selected and proved.

## Host-owned defaults and recommendations

- `config/APPEND_SYSTEM.md` and `config/tool.yaml` are versioned full-harness defaults. Active files under `~/.pi/agent/` remain host-owned; standalone extensions never apply them.
- Only `/skill:jeito-setup` may propose applying those defaults, after preview, backup, explicit confirmation, and post-restart verification.
- A tooltap change that alters routing or runtime configuration is not live until the active host `tool.yaml` is reconciled through that flow. Repository-only checks prove source, not the running host.
- Third-party recommendations are declarative entries installed independently. Never vendor, patch, re-export, or automatically reinstall a recommendation; declining one is healthy.

## tooltap invariants

- `tools` is the one stable public control. For gateway-late enablement within one provider/API/model epoch, the serialized provider `tools[]` stays byte-identical, and the enabled target schema stays absent.
- Gateway-late targets execute only through `tools({ request, arguments })`. Never call `setActiveTools` or promote the target schema as a compatibility fallback. A genuine model epoch may rebase previously enabled tools into the new ordinary baseline; [`extensions/tooltap/docs/contract.md`](extensions/tooltap/docs/contract.md) owns the complete rule.
- Before changing activation or fallback behavior, read [`how-pi-tools-reach-models.md`](extensions/tooltap/docs/how-pi-tools-reach-models.md) and run the fast gateway gate in [`real-world-verification.md`](extensions/tooltap/docs/real-world-verification.md). The focused proof must establish declaration byte stability, target absence, and successful wrapper execution together.
- A jeito-owned tool's registered source description is its discovery and enabled-contract owner. `manifestBlurb` is for host-curated built-in or third-party tools; untrusted descriptions may rank suggestions but cannot authorize fuzzy permission changes.

## Shared jeito UI

- [`extensions/codeweave-pi/docs/ui-rendering.md`](extensions/codeweave-pi/docs/ui-rendering.md) owns the fleet rendering contract; tooltap' one-control details live in [`extensions/tooltap/docs/ui-rendering.md`](extensions/tooltap/docs/ui-rendering.md).
- All jeito renderers use `Symbol.for("pi.agent.jeitoDensity.v1")` and read density live before cache lookup. The [density/card owner](extensions/codeweave-pi/docs/density-card-contract.md) defines `ultra` one-line, `condensed` 8-line (default), `normal` 30-line, and `extended` 120-line behavior. `Ctrl+U` cycles jeito density; `Ctrl+O` remains Pi-native.
- Reuse unchanged component output; invalidate on content, call, theme or child changes. Follow the [rendering-cost guide](extensions/codeweave-pi/docs/ui-rendering.md#rendering-cost-and-future-work); do not add cosmetic timers, global component registries, or redraw requests inside `render()`/`invalidate()`.
- The shared frame owner adds no blank padding. Multi-file reads keep ranges in each file header. Every rendered tool uses `renderShell: "self"`, `renderCall`, and `renderResult`.
- When UI code changes, run the shared root UI contract plus the owning extension's focused checks. Do not copy a renderer into a new per-extension style owner.

## Harness evolution & anti-fake-progress law

- [`docs/harness-evolution-protocol.md`](docs/harness-evolution-protocol.md) Section 0 is binding on every contributor and subagent touching tool behavior, prompts, `codemode`, graph/retrieval, or evaluations:
  - **Never claim progress** from task pass/fail badges, invented scoreboard acronyms, isolated task wins, raw time/token/call-count reductions, `codemode` raw-JS whole-file crutches, hiding unused "nitro buttons", or `0.1×` baseline mechanical repairs.
  - **Evolve one piece at a time** across **~10 diverse conversations/domains** (reusing captured `agy`/baseline runs without re-running them), reading **every `.jsonl` transcript end-to-end (`<thinking>`, tool calls, tool outputs, edits)** proactively before reporting.
  - Attribute every observed transcript flaw to **(a) missing tool capability**, **(b) weak/missing cross-tool instructions**, **(c) poor tool output quality**, or **(d) broken cross-tool connectivity**, and fix that owner directly.

## Mutation, migration, and proof

- Inspect the working tree before changes and preserve unrelated work. Copy and verify one extension before disabling an old path; never load old and new copies that register the same resources.
- Before a native/runtime update or repair, follow [jeito-setup](skills/jeito-setup/SKILL.md) and the extension's setup owner. Keep editable development source separate from installed runtimes; stage a complete successor away from loaded paths and resolve configured, automatic-discovery and aggregate ownership before proposing activation. Source/build/package checks do not prove what a running process loaded; finish authorized activation with loaded-path and representative tool checks. Live switching, host edits, process stops and downloads retain their separate approval boundaries.
- Exclude dependencies, generated indexes, logs, caches, research corpora, backups, context dumps, and runtime environments from commits. Never expose credentials or host-private configuration.
- Fix the shared owner, not a representative host. Verify contracts with focused tests, runtime behavior with execution, and Git release readiness with an immutable-ref install/update/rollback/removal journey.
- Root `npm test` or `npm run verify` is for aggregate integration/release claims. Start with the changed workspace's script and broaden only when the affected boundary requires it.

## Dependency and upstream boundary

`node_modules/`, `.runtime/`, `vendor/`, git/pip-installed trees, and pristine upstream material are dependencies or evidence, not first-party documentation. Their README, changelog, license, benchmark, prompt, fixture, and generated files stay exactly as shipped. Adaptations belong in first-party wrappers, notices, and provenance docs outside those trees.
