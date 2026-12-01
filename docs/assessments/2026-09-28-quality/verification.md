---
title: "What the second pass actually verified"
description: "Evidence identity, decisive reproductions, limits, and the remaining Herdr interaction checks."
created: 2026-09-28
status: assessment
owns: "Dated verification receipt for this assessment packet"
---

# What the second pass actually verified

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

This packet was revised after three additional reviewers challenged the first pass independently: execution/policy, provider/editor integration, and publication/product design. They then reviewed recommendations outside their original area. Agent agreement was not treated as proof: claims below rest on inspected source, executed boundaries, or explicitly named existing receipts.

The review did not read every repository line or establish complete product quality. It covered all nine first-party extension packages at differing depths, public installation/documentation, selected skills, shared UI, assets, and publication/history boundaries. Codeweave's Rust implementation and active coherent-update work were excluded; one existing TypeScript source-authority test was used to correct public wording.

## September 29 repair verification

The earlier Pi 0.87.1 capture below remains failure evidence. The installed runtime subsequently changed to **0.99.1**; no earlier success was reused as proof for that version.

A complete disposable copy of 0.99.1, with the revised Tooltap adaptation, passed both the SDK fixture and bundled CLI fixture in Herdr sibling panes. Four actual serialized transport bodies per fixture covered baseline, activation continuation, execution continuation and the following user turn. Instructions and ordinary declarations were identical to baseline; existing input prefixes were preserved. The late schema appeared in `additional_tools`, both guidance markers appeared in the activation result rather than system instructions, and the target executed through the native route.

The fixtures used synthetic authentication and in-memory SSE responses, intercepted all HTTP, and did not contact a provider. This proves the selected request path, not model compliance, paid cache reuse, broad platform support or a provider request spanning a model switch. The owner subsequently approved activation and explicitly declined further verification. The Pi launcher was switched to a separate prepared copy; the predecessor and a rollback backup remain available. Existing processes were not stopped. The new launcher target was not exercised after activation.

Draft Lift's current SDK checks passed **18/18** with no skips. Actual 0.99.1 TUI in a Herdr sibling pane verified comparison, Enter insertion without another confirmation, dismissal followed by a different draft, and a fresh result for that draft. Model responses were synthetic. The source uses the complete captured request identity to share pending work, rather than reopening an old completed candidate.

## Identity and scope

| Item | Observed identity |
|---|---|
| Date | 2026-09-28 |
| Repository HEAD | `f24d741897585ef227ab1dd1c090930e96141d94`, with substantial existing working-tree changes |
| Node | 24.15.0 |
| Pi executable on PATH | 0.87.1 |
| Repository-resolved Pi SDK | 0.84.3 |
| Repository-resolved Pi TUI | 0.82.1 |
| Root declared Pi development / peer range | `^0.87.1` / `>=0.87.1` |
| Dependency inspection | `npm ls … --depth=0` returned `ELSPROBLEMS` for the local mismatch |

The working tree is the assessed source, not an immutable release candidate. Printing the CLI version does not identify the SDK imported by local tests. No dependency repair was attempted. Later support proof needs a coherent isolated candidate with exact loaded extension and runtime paths.

This assessment edited only its own artifacts. It did not write implementation, host configuration, active goals, installed runtimes, or Git history. The first-pass documents were backed up outside the repository before their replacement.

The final document check resolved 136 local links, including the proposed README's links from the repository root. A comparison against 1,080 preexisting tracked-file hashes found three files changing concurrently: `.agents/skills/jeito-setup/SKILL.md`, `tests/codeweave-pi-checkout-install.test.mjs`, and `tests/pi-resource-contract.test.mjs`. This assessment did not write those files and left that ongoing work intact. The remaining 1,077 tracked contents matched the baseline. Re-read the current setup owner before implementing the installation proposal.

## Decisive second-pass checks

| Claim | What was actually checked | What that establishes |
|---|---|---|
| Draft Lift can lose a rewrite instruction | Real registration and payload hook with a synthetic provider; old main-message sentinel and new rewrite sentinel | Final `messages` payload contained the old task and omitted the new instruction. An `input` control preserved the instruction. No model response was used. |
| Draft Lift recovery is ineffective | Registered command with empty response, thrown authentication error, and a logically delayed empty response | Fast failures made one request then reported cooldown. Delayed recovery made two requests with tools in both. Both payload shapes could restore main tools through mirroring. |
| Tooltap displays a failed target as successful | Actual exported renderer with `{content, details}` plus `context.isError:true` | The footer displayed a success marker beside “target failed.” Global Pi 0.87.1 call sites confirmed this interactive argument shape. |
| Diagnostics uses a nonexistent property | Repository command probe from pass one; fresh 0.87.1 in-memory SessionManager check | A real manager had one branch/context message and no `.messages` property. Manual capture's fallback is invalid on both inspected versions. |
| Grep can supply edit authority | Existing focused source-authority test, run by reviewer and independently by coordinator | One test passed: complete hash-certified Grep rows authorized an edit without a Read; unseen/stale rows remained refused. |
| Private model acquisition is already proved within its scope | Existing completed goal and retained September 25 acquisition receipt inspected | One isolated empty-cache acquisition, embedding/reranking and cleanup were recorded. This is retained private evidence, not a new download or public-release proof. |

The Draft Lift probe ran as `node --experimental-strip-types /tmp/jeito-secondpass-tools.mjs`. It used a temporary agent directory, a fake registered provider, intercepted clipboard execution, and public sentinels. No provider or real clipboard was used. Its reconstruction procedure and final-payload assertions are in [Draft Lift](draft-lift.md); the temporary script is a local convenience, not a durable repository dependency.

The exact existing source-authority check was:

```bash
node --experimental-strip-types --test \
  --test-name-pattern='grep automatically certifies only complete typed pi-nav rows without duplicating source' \
  extensions/codeweave-pi/tests/v3-live-source-authority.test.mjs
```

It produced **1 pass, 0 failures**. It does not certify the native stack or a release install.

## Existing checks retained from the first pass

These were not all rerun in the second pass. They remain bounded evidence from the same assessment, alongside current source rechecks:

| Check | Recorded result | Important limit |
|---|---|---|
| Shared UI contract | 6/6 pass | Geometry and inventory can pass while status semantics are wrong. |
| Shell, isolated copied source | 16/16 pass; extra retention/shutdown probes reproduced defects | Copied log root and matching test paths prevented interference with active sessions. Modified-path evidence is not an unmodified loaded-session test. |
| Tooltap isolated harness/typecheck | Passed; 4/4 patch tests passed | Route fixtures and patch fixtures do not certify an active host. |
| Websift workspace | 283/284 pass | One mocked SkillsMP registration case depended on credential state. |
| SkillsMP registration rerun | 13/14 without a test key; 14/14 with an explicit fake key | Test isolation defect; no live provider-quality conclusion. |
| Draft Lift / Stall Guard / Diagnostics | 7/7, 16/16, 2/2 pass | Fixtures omitted the failing payload and real session-manager boundaries. |
| FFF | 2/2 pass using installed native engine | Index behavior, not editor coexistence or comparative performance. |
| Guidepin | 17 JavaScript and 12 Python tests pass | Delivery/persistence and scaffolding, not improved agent judgment. |

Websift, FFF and Stall Guard typechecks also passed. Renderer probes reproduced false fetched status and unrecoverable omitted rows.

The SkillsMP fixture should own fake credentials and a temporary configuration root. [Its injected response](../../../extensions/websift/tests/registration.test.mjs), lines 222–233, still traverses a credential requirement. Fix that fixture in its existing owner; never make the suite require a maintainer's account. Distinguish ambient test state from a product regression.

## What source inspection establishes, and what it does not

Shell's missing in-flight abort handling, shared cleanup, uncaught capture writes, and clone-retention bypass are concrete mechanisms. FFF's dispose-during-initialization race is also concrete. Their full user interactions still require execution at the relevant boundary.

Synchronous YouTube metadata retrieval, synchronous filtered log scans, full payload cloning, and retained crawl bodies establish potential responsiveness/resource costs. No production latency distribution, exhaustion event, universal token saving, cache-hit gain, or productivity improvement was measured. The briefs propose bounded measurements before architectural remedies.

Asset dimensions, links, SVG text, animation and rendered previews were inspected. This does not establish visual accessibility across all hosting surfaces. Repository history review did not constitute a complete secret, license, or vulnerability audit. No history rewrite is proposed merely to conceal untidy development.

## Material corrections to the first pass

The revised briefs account for Pi's pre-execution abort guard and its independent image rendering. They treat documented editor replacement and automatic fetch rescue as existing policy, with changes offered separately. They recognize Grep's certified source authority and the completed private acquisition proof. Large files, absent CI, and unused npm-archive omissions no longer create unconditional refactor or release gates.

These corrections change the recommendations. Superseded findings were removed from the reading path rather than kept as a second competing report.

## Live Pi interaction

**Correction after implementation:** Codex was running inside Herdr. Its fish parent carried the real pane identity; the MCP server had dropped those environment variables. Forwarding that verified identity allowed a sibling pane in the same tab, without a new workspace or a skill override. The earlier outside-Herdr conclusion was wrong.

Installed Pi 0.87.1 loaded the checkout's Shell, Tooltap and FFF owners. Observed checks passed for startup, `/reload`, `/new`, file/directory completion, native `pi_docs` enablement and direct execution, split-line filtering and regex timeout/retry. The timed pathological filter returned after about one second while a main-thread heartbeat continued; retry read the same unconsumed bytes. Test panes and their Pi processes were closed.

These were bounded interaction checks. Command-driven `getRegisteredTool().execute()` bypasses normal model tool-call/result handling. It does not prove provider compatibility, model interpretation or a full task. Gateway byte stability and wrapper execution have separate SDK/harness evidence; this host selected the native route.

### Repeat the loaded-runtime acceptance check

Use Herdr from a managed pane. Read `herdr --skill`, inspect the caller's layout, and split a sibling with the same cwd and `--no-focus`. Record the returned ID; never target a guessed or focused user pane.

In that owned pane, from the checkout root:

```sh
pi --offline --no-session -e tests/fixtures/pi-acceptance-probe.ts
```

1. Run `/jeito-acceptance`. The command asserts the loaded checkout owners, tool execution, partial-line handling, and regex timeout/retry. Require one fresh-session receipt showing actual native enablement. If pi_docs is already active, the probe labels enablement unexercised; schema shape alone cannot prove the native route. Keep the identity and result receipt.
2. Type `@README`, inspect suggestions and press Tab. Confirm a valid file insertion. Clear the editor with Ctrl+A, Ctrl+K; Ctrl+U changes density.
3. Type `@./extensions/fff-se`, select the directory, and continue with `READ` without inserting a space. Confirm descent into that directory and a valid README selection.
4. Run `/reload`, repeat the probe and file completion. Run `/new`, then repeat. A startup-only check misses rebind/reset failures.
5. Exit Pi from an empty editor with Ctrl+D, confirm its process ended, and close only the owned pane.

The probe is an explicit local test command, not an agent or model conversation; `--no-session` avoids leaving synthetic tool checks in user history. It changes tool activation only within its disposable session. Use a persisted session when evaluating model choices, interpretation or recovery across resumed conversations.

The saved probe passed in the installed CLI on startup, after reload, and after a new session. Native enablement passed on startup/new; reload correctly reported it unexercised because pi_docs was already active. Each run held the initial two bytes until the line was complete, flushed the final unterminated line, timed out the pathological regex in 1002–1021 ms with 45–48 heartbeat ticks, and retried from byte zero. Probe cleanup passed each time; the Pi process exited after the keyboard checks.

### Native request capture

The reusable `tests/fixtures/pi-native-guidance-capture.mjs` runs the installed SDK's actual `session.prompt()`, Tooltap activation, registered sentinel execution and provider serialization. Synthetic authentication and in-memory SSE responses keep requests local; decoded transport bodies must match the observed payload's JSON representation. No host prompts, third-party hooks or runtime patches are introduced.

Both the installed 0.87.1 unbundled SDK and its actual bundled CLI reproduced the same four-request sequence with `openai-codex/gpt-6-astra`:

| Request | Late guidance in leading instructions | Late schema in ordinary declarations |
| --- | --- | --- |
| Baseline | Absent | Absent |
| Continuation after native enablement | Snippet and guideline present | Present |
| Continuation after sentinel execution | Present | Present |
| Following user turn | Present | Present |

The native activation result retained its complete guidance and the tool actually executed. Existing conversation input remained a prefix, but leading instructions and ordinary declarations changed. No deferred declaration container appeared. This is a reproduced drift in the inspected installation, not a measured cache-hit loss or a general claim about upstream Pi.

The SDK receipt records runtime/model identities and relevant module hashes. The separate `tests/fixtures/pi-native-guidance-cli.ts` probe ran the actual `dist/bundle/cli.js` through two RPC user prompts in Herdr. It produced one RESULT, no FAILURE, and four transport bodies matching the captured payloads. Native compatibility flags remained true on every request. Its entry-file SHA-256 was `e79626f2dd6f94aa45d30f3fa63cd84319a6eefcd150b353cfaf274366926774`; this is not a hash of every bundle chunk. Existing compatibility adaptations were present in the installation; neither capture certifies pristine upstream provenance. Authentication and responses were synthetic, so provider-service acceptance and model judgment remain outside the proof.

Run from the owned Herdr sibling shell, selecting the installed package path explicitly:

```sh
env PI_TEST_RUNTIME=/absolute/path/to/pi-coding-agent PI_TEST_MODEL=gpt-6-astra \
  node --experimental-strip-types tests/fixtures/pi-native-guidance-capture.mjs
```

Exit 0 means the captured invariants held; exit 2 reports valid captured contract drift; exit 1 means the fixture failed. A registry/getter check cannot substitute for this actual request trajectory.

#### Repeat the bundled CLI capture

Run this POSIX shell fragment with `sh` in the owned Herdr sibling, from the checkout root. It creates only disposable settings and fake, unexpired OAuth-shaped credentials; Codex preflight does not accept `--api-key` here. The fixture intercepts every request and never delegates to the network.

```sh
fixture_agent_dir="$(mktemp -d)"
python3 - "$fixture_agent_dir" <<'PY'
import base64, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
claim = {"https://api.openai.com/auth": {"chatgpt_account_id": "offline-fixture"}}
token = "fixture." + base64.urlsafe_b64encode(json.dumps(claim).encode()).decode().rstrip("=") + ".unsigned"
(root / "settings.json").write_text(json.dumps({
    "transport": "sse", "cacheWarming": "off",
    "compaction": {"enabled": False}, "retry": {"enabled": False}
}))
(root / "auth.json").write_text(json.dumps({"openai-codex": {
    "type": "oauth", "access": token,
    "refresh": "fixture-never-refresh", "expires": 4102444800000
}}))
PY
env PI_CODING_AGENT_DIR="$fixture_agent_dir" \
  PI_NATIVE_GUIDANCE_AGENT_DIR="$fixture_agent_dir" \
  PI_NATIVE_GUIDANCE_FIXTURE=isolated-rpc \
  pi --offline --mode rpc --no-session --no-builtin-tools \
  --no-context-files --no-extensions --no-skills --no-prompt-templates --no-themes \
  --system-prompt '' --append-system-prompt '' \
  --provider openai-codex --model gpt-6-astra --thinking off \
  -e "$PWD/tests/fixtures/pi-native-guidance-cli.ts"
```

After `NATIVE_GUIDANCE_READY`, submit `{"id":"first","type":"prompt","message":"Fixture first user turn"}`. Wait for `NATIVE_GUIDANCE_FIRST_SETTLED` and `agent_settled`, then submit `{"id":"second","type":"prompt","message":"Fixture following user turn"}`.

Require one `NATIVE_GUIDANCE_RESULT` and no `NATIVE_GUIDANCE_FAILURE`. RESULT proves a completed capture, not a passing prefix contract: inspect its four phase observations. Use Ctrl+D to end RPC, confirm the owned Pi process ended, and remove only this temporary directory with `rm -rf -- "$fixture_agent_dir"`. Close the owned pane. The recorded run cleaned its processes and temporary state.

### Remaining interaction boundaries

- Mixed success/error rendering and expansion with an actual model consuming the result.
- Draft review/retry, intervening user edits and side-request cancellation in a complete interaction.
- Representative full-session recovery and external provider compatibility.
- Immutable-candidate installation/update/rollback/removal, tracked by the existing publication owner.

Use local fixtures to settle mechanics. A model-behavior receipt needs the task, chosen call, complete result, visible outcome, interpretation and recovery. A screenshot or success label alone is insufficient.
