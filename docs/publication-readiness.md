---
title: "jeito public Git publication readiness"
description: "What blocks a public GitHub release, what is intentionally deferred, and the exact proofs that close each item."
tags: [jeito, publication, git, release-readiness, blockers]
created: 2026-08-28
updated: "2026-12-01"
status: active
owns: "The public-Git publication gap register"
audience: maintainer
related: [README.md, docs/getting-started.md, SECURITY.md, THIRD_PARTY_NOTICES.md]
---

# jeito public Git publication readiness

> **Two different milestones:** the owner may present this source publicly as work in progress without promising an installable release. A supported Git distribution still needs the proofs in §1. Neither milestone permits leaking credentials or host-private material, misrepresenting licensing, or pushing unreviewed refs.

Before making the repository public, review the exact proposed tree **and ancestry** for private material, retained third-party notices and inaccurate public claims. `.pi/goals/`, `.pi/plans/` and `agents/findings/` are now ignored and absent from the current tree, but earlier commits still contain them. Do not push this history as a privacy-clean public ref. A clean-machine install, immutable release ref, Core payload and platform matrix are not prerequisites for an explicitly in-development source presentation.

This document also tracks the separate path to a supported Git distribution. It does not claim npm publication readiness. Local goal files are intentionally outside the public repository.

## 1 — Pending work by publication milestone

The owner selected the public GitHub identity for first-party license notices (§1.2), and `darwin-arm64` `pi-nav` binaries are rebuilt with `--remap-path-prefix` (`0` host-path bytes; stale `linux-arm64` prebuilts removed so Linux/Intel cleanly compile from shipped Rust source without `postinstall` failing `npm install`). Tracked-tree hygiene (`gitleaks dir` = 0 leaks, zero personal project names, `.pi/experiments/` excluded, `THIRD_PARTY_NOTICES.md` synced, broken first-party Markdown links fixed, Node 24 `--experimental-strip-types` 9/9 load parity, dynamic `ego.*` textbook gating, and `user:*` + `kit:*` reconciliation) is sealed on the release-prep branch. The remaining pre-push gate is publishing **only** a single clean squashed commit onto `origin/main` (never pushing raw dev history, §1.3), followed by clean-host immutable-ref Git install verification (§1.5). Private vulnerability reporting (§1.4) remains deferred by the owner.

### 1.1 Repository identity selected; first immutable ref and remote proof pending

- **Why it blocks:** Every release-shaped Git install and rollback needs an immutable ref that a clean machine can acquire.
- **Current evidence (2026-12-01):** The owner selected `git@github.com:alehdezp/jeito.git`, configured locally as `origin`. `git ls-remote --heads origin` advertises `refs/heads/main` (`bcfdf5d08026e98d717ab52feb589505f922caba`). Before publishing the V5 candidate onto `origin/main`, fetch and inspect `origin/main` and stage a single clean squashed tree (zero ancestry from private development branches).
- **Decision required:** Owner selects the first release ref and confirms remote visibility; do not publish or tag a dirty candidate.
- **Closes when:** A reviewed candidate is pushed only as the intended `main` ref, the remote's visibility is verified, and a clean machine installs an immutable candidate via `pi install git:github.com/alehdezp/jeito@<immutable-ref>` before the update/removal journey in §1.5.

### 1.2 MIT identity selected for first-party notices

- **Owner decision:** The root and each of the nine current workspaces carry `LICENSE` and `"license": "MIT"`. The owner selected public GitHub handle `alehdezp` instead of the former local username for first-party copyright notices. The FFF Search notice derived from upstream remains unchanged rather than assigning its fork's original code a guessed holder.
- **Boundary:** Package `"private": true` prevents npm publication. The MIT grant covers only rights held in first-party material; retained third-party licenses and attribution remain separate in `THIRD_PARTY_NOTICES.md` and extension-owned notices. No personal email was added: the proposed Gmail address was not present in tracked content or Git author metadata, so ownership of it was not inferred.
- **Presentation check:** Review first-party license notices and third-party attribution on the exact public tree. The selected handle is not a grant of rights over upstream code.

### 1.3 Current history still exposes local work records

- **Why it matters:** A normal `main` push exposes **every ancestor**, including files removed from the tip. Earlier `main` commits contain now-untracked goals, plans and agent audits with maintainer-local paths. A mirror or `--all` would also publish local branches with historical scanner findings.
- **Current evidence (2026-09-23):** A redacted Gitleaks scan through `a4e0d62` found zero pattern findings in 205 commits and in that ref's tree. This is not a privacy review. The last all-ref scan found 98 findings in two commits retained by other local refs. A current-tree exclusion check confirms that goals, plans, agent findings and `.cache/` are not tracked at the tip; their past contents remain reachable in `main` history.
- **Action boundary:** Do not push this `main` history publicly. Select a curated publication-history strategy and verify the exact intended ref, without rewriting local history or deleting ignored work until the owner chooses the approach. Never push `--all`, `--mirror`, tags or old agent branches by accident.
- **Closes when:** The exact public ref's full reachable history and tree contain only material intended for publication, with source/rights review and a redacted scan; the remote advertises only intended refs.

### 1.4 Private reporting deferred for this source presentation

`SECURITY.md` currently has no private contact and asks readers not to disclose sensitive reports publicly. The owner deferred selecting a reporting channel; this review does not change that policy or use the missing channel as a source-presentation gate. Revisit it before claiming a supported distribution.

### 1.5 No immutable-ref installation proof yet

- **Why it blocks:** A local checkout proves package contents and registration mechanics, not GitHub acquisition, update, rollback, or removal.
- **Current evidence:** the earlier editable-checkout `npm run test:installation` receipt passed **16/17** (1 skipped). It covered package/lock contracts, registration lifecycle, workspace preparation isolation, project-local installs, the eight aggregate extension paths and skill discovery, not a remote immutable-ref journey. `tests/v3-root-aggregate-git-install.test.mjs` retains the aggregate Git gate. Standalone Codeweave prepared archives instead use `extensions/codeweave-pi/tests/v3-release-local-install.test.mjs`: actual private Git installation reran dependency lifecycle scripts and invalidated the sealed manifest, so immutable local-path registration is the selected standalone route. This does not close or remove the aggregate Git publication obligation below.

- **September 28 refinement:** 18 focused installation/resource tests passed using isolated Pi CLI registrations and lifecycle fixtures; shared UI and affected extension checks are recorded in the [implementation receipt](assessments/2026-09-28-quality/implementation-results.md). These prove their local boundaries. Subsequent focused checks in a real Herdr pane exercised installed Pi 0.87.1 startup/reload, autocomplete, native activation and direct tool execution, and Shell filter recovery. They do not close the immutable Git journey or establish external provider/model behavior. A separate isolated SDK and bundled-CLI request capture reproduced native Tooltap prefix drift: late guidance and schemas move into leading instructions and ordinary declarations after activation. A September 29 disposable Pi 0.99.1 candidate passes the same SDK and bundled-CLI request paths after repair: stable ordinary declarations/instructions, deferred target, complete activation guidance and successful execution across the next user turn. The owner approved activation on September 29: the Pi launcher now selects a separate prepared 0.99.1 runtime, with the predecessor preserved for running processes and rollback. Post-activation verification was explicitly skipped; loaded-session adoption and the release journey remain unproved. See the [request evidence](assessments/2026-09-28-quality/verification.md#native-request-capture).

- **Standalone checkout probe:** A `git archive` of `c00e867` was prepared in a temporary directory with `npm install --omit=dev --workspace @alehdezp/websift --include-workspace-root=false`, then registered as a local path under an isolated `PI_CODING_AGENT_DIR`; npm added 215 packages, `pi install` succeeded, and `pi list` reported that path (2026-09-23). The temporary checkout and settings were removed. This exercises one optional workspace's preparation and Pi registration, not its provider behavior, the full aggregate's native payload, or a GitHub immutable-ref journey.
- **Decision required:** After §1.1 and §1.3, run the full journey on **Darwin ARM64 and Linux ARM64** (the existing native targets): `pi install git:<remote>@<immutable-ref>`, `pi update` staying on the pinned ref, install-then-remove transaction, and `pi install` of a newer tag. Verify the V5 lean footprint (zero QMD GGUF downloads, zero `node-llama-cpp`, zero `@lumis-sh/wasm-*`, zero `pi-lens`).
- **Closes when:** Both platforms produce green logs for the Git install lifecycle and the focused workspace checks from the immutable candidate ref.

### 1.6 W3/W4 research skill storage — portable guidance committed, installed proof pending

- **Why it blocks:** A skill shipped to another computer must not assume the maintainer's Atlas library is present.
- **Current evidence:** The committed skill guidance defaults to `.research/` under the current Git project and permits an explicitly selected existing absolute `JEITO_RESEARCH_ROOT`; package templates are its fallback. Historic provenance still names the original Atlas paths, but no active instructions require them. No clean-machine Pi session has exercised creation, resume or permissions under the new contract.
- **Closes when:** Active links and `AGENTS.md`-optional behavior are checked, and a clean Pi install runs `skill/research` in an ordinary project without accessing the maintainer's files. Do not silently move an existing Atlas library.

### 1.7 codeweave-pi heavy local model & grammar footprint — CLOSED in V5

- **Resolved in V5:** QMD GGUF local inference (`node-llama-cpp`), the 10 `@lumis-sh/wasm-*` packages, `pi-lens`, and `goldfish-verifier.ts` (including its personal model hardcoding) have all been removed from the codebase.
- **Current source:** [`extensions/codeweave-pi/package.json`](../extensions/codeweave-pi/package.json) runtime `dependencies` now consist solely of `diff`, `js-tiktoken`, and `yaml`. `docs_search` runs zero-key local BM25F out of the box with no mandatory GGUF downloads, no model-terms gate, and no local LLM binary footprint.
- **Remaining boundary:** None for model provisioning; native `pi-nav` binary hygiene and public distribution remain tracked in §1.8 and §2.2.

### 1.8 codeweave-pi Core payload delivery

- **Why it blocks:** Prebuilt `pi-nav` native artifacts for Darwin ARM64 and Linux ARM64 are platform-specific, and public distribution still requires a verified immutable-ref acquisition and platform-matrix proof rather than editable-checkout receipts alone.
- **Current evidence (2026-12-01):** V5 stripped QMD GGUF (`node-llama-cpp`), `@lumis-sh/wasm-*`, `pi-lens`, and `goldfish-verifier.ts`; [`extensions/codeweave-pi/package.json`](../extensions/codeweave-pi/package.json) `postinstall` runs `scripts/pi-nav-build.mjs check --json`, which verifies the path-remapped `darwin-arm64` addon + CLI on Apple Silicon and emits a non-fatal Rust `cargo` build instruction on Intel macOS / Linux instead of failing `npm install`. Stale `linux-arm64` binaries were removed from `native/pi-nav/` and `artifacts.json`.
- **Remaining boundary:** Clean-host immutable-ref Git install/update/rollback/removal verification after the clean squashed commit lands on `origin/main` (§1.5).
- **Closes when:** Path-remapped `pi-nav` artifacts are rebuilt and committed (or supplied via the chosen release channel) and the advertised platform/version lifecycle passes on a clean host (§1.5).

### 1.9 codeweave-pi SQLite portability — closed for built-in Node SQLite

- **Resolved:** `codeweave-pi` uses Node's built-in `node:sqlite` (no native `better_sqlite3.node` addon in production dependencies) and declares `engines.node: ">=22.19.0 <23 || >=24"`. Node 23 is rejected because it lacks required SQLite APIs.
- **Remaining boundary:** Public immutable-ref install verification across Node 22.19+ and Node 24+ on Darwin ARM64 and Linux ARM64 remains covered by §1.5.

## 2 — Improvements and scoped presentation review

### 2.1 No public continuous integration workflow

Select a focused, reproducible matrix after the release boundary is agreed. Keep it minimal: Markdown-link audit over first-party docs, package/resource contract checks, current-tree secret scan, and codeweave-pi's platform-gated provisioning only on its label. Do not make every documentation change pay the full codeweave-pi model cost.

Evidence: no `.github/workflows/` exists at the root.

### 2.2 Repository size and embedded build paths

- **Evidence 2026-08-28:** `git count-objects -vH` reports `count: 1790`, `size: 740.32 MiB`, `size-pack: 296.19 MiB`. The pack is below GitHub's per-file hard limit but clone/install cost matters. Four codeweave-pi native artifacts are ~37 MB each (`native/pi-nav/bin/{aarch64-apple-darwin,aarch64-unknown-linux-gnu}/pi-nav` and `native/pi_nav.{darwin,linux}-arm64.node`), totaling ~145 MB. Local loose objects (~740 MB) will not transfer to the new remote — the remote's initial size will be near `size-pack` plus pack compression.
- **Do not:** move binaries to Git LFS without proving Pi's managed `git:…@<ref>` lifecycle still prepares them. That migration breaks unless the preparation and runtime fetch the LFS object.

- **Local-path exposure (closed on `darwin-arm64`; stale `linux-arm64` removed):** [`extensions/codeweave-pi/scripts/pi-nav-build.mjs`](../extensions/codeweave-pi/scripts/pi-nav-build.mjs) injects `--remap-path-prefix` / `-ffile-prefix-map` flags, and the checked-in `darwin-arm64` addon + CLI have been rebuilt and verified with `0` host-path strings. Stale `linux-arm64` binaries were removed from the tracked tree and `artifacts.json`; Linux and `x86_64` hosts compile from shipped Rust source via `npm --prefix extensions/codeweave-pi run pi-nav:build`.
### 2.3 Temporal internal records excluded from the current tree

`.pi/goals/`, `.pi/plans/` and `agents/findings/` are now ignored and untracked while their local files remain intact. `.cache/` was already ignored and had no tracked files. **Ignoring does not erase Git history.** Public codeweave-pi documentation still links to local goal files, so those links need a public-safe replacement before a curated source tree is presented.

### 2.4 Missing expected root community files

`CODE_OF_CONDUCT.md`, `SUPPORT.md`, `CHANGELOG.md`, and `.github/workflows/` are absent (only `THIRD_PARTY_NOTICES.md`, `CONTRIBUTING.md`, and `SECURITY.md` exist). `package.json` and every workspace remain `"private": true`, consistent with pre-release but a decision point before `npm publish` is ever considered (npm publication is explicitly out of scope).

### 2.5 Compaction compatibility floor — hotfix retired

The owner approved Pi `>=0.87.1` for the aggregate. The checkout's previous 0.84.3 dependency forced `toolChoice: "none"` during compaction; an isolated call to the installed 0.87.1 implementation left it unset (2026-09-23, without a provider request). The suite no longer registers or ships `pi-compaction-hotfix`, and its development dependency now requires the fixed line. This does not prove gateway compaction on every supported provider; verify the changed installation before claiming supported distribution.

### 2.6 Historical ADRs retain removed mechanisms

`extensions/tooltap/docs/adr/` and `extensions/websift/docs/adr/` preserve superseded paths (e.g., `tool_search`/`tool_search_native`/`serper-search`/`skillsmp-search` families removed in favor of `tools` + `web_search`/`web_fetch`/`web_lookup`). The tooltap ADR index and websift ADR `0001`/`0003` label current authority correctly; future link audits must keep historical records readable without making removed paths look current. The patch script `patches/add-client-tool-search.mjs` is intentionally absent — historical bytes live only in pre-ADR-0010 Git history.

### 2.7 stale documentation quality items already repaired this review

For provenance, this review repaired: stale `README.md` routes to removed extensions, retired workspace entries in `package-lock.json` (pruned `extensions/{serper-search,shell-notebook,skillsmp-search}`), the codeweave-pi aggregate Git-install test's expected tools/owners (`bash`/`jobs`/`tools`/`web_search`/`web_fetch`/`web_lookup`/`docs_search`), broken relative ADR links that pointed at the removed patch, maintainer-only absolute paths in `draft-lift/docs/decisions.md` and `codeweave-pi/docs/requirements.md`, and the Tavily provenance "confirm during the Tavily slice" hedge. No further action unless reintroduced.

## 3 — What is already ready (V5 baseline)

- **Lean runtime footprint:** QMD GGUF (`node-llama-cpp`), the 10 `@lumis-sh/wasm-*` packages, `pi-lens`, and `goldfish-verifier.ts` personal model hardcoding are all removed. `extensions/codeweave-pi/package.json` runtime dependencies are strictly `diff`, `js-tiktoken`, and `yaml`.
- **Build-path remapping wired:** `extensions/codeweave-pi/scripts/pi-nav-build.mjs` sets `--remap-path-prefix` in `RUSTFLAGS` for future native builds (prebuilt artifact rebuild/commit remains open in §2.2).
- **Host-default portability & clean-machine smoke gate:** `config/APPEND_SYSTEM.md` and `config/tool.yaml` are structured to remain free of maintainer paths and personal accounts (enforced by `scripts/smoke-clean-install.mjs` and `tests/smoke-clean-install.test.mjs`, which also verify clean-machine zero-key extension load and tool execution).
- **Package and workspace alignment:** Every workspace has a package manifest and a `README.md` with install path, status, and links to deeper documentation. The root aggregate (`package.json` `pi.extensions` + `pi.skills`) and `package-lock.json` workspaces (`extensions/*`) stay in sync. See `docs/README.md` for routing.
- **Ignore hygiene:** Generated caches, navigation state, local research state, logs, backups, `.tmp/`, and host-specific graph data are excluded from future commits by the root `.gitignore`.
- **Documentation routing:** Root documentation separates the public router (`README.md`), two-track installation (`docs/getting-started.md`), optional third-party recommendations (`docs/recommendations.md`), contribution (`CONTRIBUTING.md`/`AGENTS.md`), security (`SECURITY.md`), provenance (`THIRD_PARTY_NOTICES.md` + per-extension notices), and this gap register.

## 4 — Remaining pre-publication checklist

1. ~~Rebuild path-remapped `darwin-arm64` `pi-nav` artifacts, remove stale `linux-arm64` binaries, fix `postinstall` on non-prebuilt platforms, clear all `gitleaks` hits, scrub personal project references & `.pi/experiments/`, update `THIRD_PARTY_NOTICES.md`, and fix broken relative Markdown links~~ — **CLOSED (2026-12-01)**.
2. **Publish ONLY a single clean squashed commit onto `origin/main`** (rooted on fetched `origin/main` `bcfdf5d0`, zero ancestry from private dev branches), verifying `gitleaks dir`, `gitleaks git origin/main..HEAD`, and `scripts/smoke-clean-install.mjs` (§1.3). Never mirror local refs or push `--all`.
3. **Prove the immutable Git ref install journey on a clean host** (`pi install git:github.com/alehdezp/jeito@<immutable-ref>`, `pi update` staying pinned, upgrade to a newer tag, rollback, and `pi remove`) on Darwin ARM64 (and Rust local-build path on Linux / `x86_64`), plus portable `skill/research` execution (§1.5–§1.6).
4. Only then tag the release and advertise immutable-ref Git distribution as verified.

## 5 — How to read pending intent elsewhere

- Local goal and plan files support ongoing work but are not shipped documentation; public pages must not rely on them as link targets.
- Vendored families under `extensions/codeweave-pi/vendor/` are dependency evidence, not first-party documentation to rewrite for presentation.
