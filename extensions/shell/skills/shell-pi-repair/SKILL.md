---
name: shell-pi-repair
description: Diagnose incompatible Pi internals or failed codemode continuation behavior. Routine compatible Pi updates receive the in-memory bridge automatically when Shell loads; repair is exceptional, not onboarding.
disable-model-invocation: false
status: active
owns: "Shell-specific Pi patch diagnosis and repair workflow; not permission to replace a loaded runtime"
created: 2026-10-06
updated: "2026-10-15 20Z"
---

# Repair Shell's Pi caller-retention support

Use this only when incompatible Pi internals or a failed behavior check prevents detached native codemode from preserving tool-call identity, scheduling, permissions, cancellation or progress. Routine compatible updates receive the in-memory bridge during ordinary extension startup and do not require this skill. Preserve a small adaptation to native support, not a maintained evaluator fork.

## Establish the effective implementation

Read [Shell's manifest](../../package.json), [runtime documentation](../../README.md#native-codemode-continuation-applies-automatically-at-startup), and [the in-memory bridge](../../codemode-runtime.ts). Discover the actual test and diagnostic commands from those owners; do not substitute the checkout's development SDK for the running CLI. Resolve relative paths from this skill's directory.

[`codemode-runtime.ts`](../../codemode-runtime.ts), `installCodemodeRuntime`, owns live caller retention. The [native adapter](../../codemode-adapter.ts), `createCodemodeAdapter`, owns native composition and the optional first-line `// @background`. [ShellSession](../../shell-session.ts), `executeCodemode` and `readJobOutput`, owns waiting, jobs and unread progress.

## Keep diagnosis separate from ordinary startup

- Reproduce in an isolated process using the actual stock CLI and its extension loader first. A separately modified runtime may aid diagnosis but is not the selected delivery model. Do not introduce a command wrapper, PATH facade or alternate launcher.
- Never rewrite installed Pi, the loaded Shell runtime, shell startup files, global executable links or host settings as a repair shortcut. Host activation is a separate decision after proof; this skill does not grant it.
- Startup may augment the loaded runtime in memory through the first-party bridge; it must not install, download or rewrite Pi package state. No configured bootstrap is needed. Keep source-copy preparation and doctor commands exceptional and explicit.
- Preserve pristine upstream files and documentation. Change first-party transforms and tests, then generate a new candidate. Do not edit cached/vendor trees in place.
- Keep Pi-generated runtime state separate from LeanCTX's `.runtime`, whose installer replaces that directory as a unit. Never let a LeanCTX publication erase Pi's verified predecessor.

## Diagnose before adapting

Capture the rejected base version, exact target/anchor or fingerprint, and the smallest failed contract. Inspect the current upstream bytes at that owner. Separate a changed source shape from a behavior change, a mismatched SDK/CLI from a genuinely unsupported API, and a failed fixture from failed runtime semantics.

An API marker alone is insufficient: Pi's bundled CLI may contain old internals even when a library export advertises the new API. Check the entrypoint that really executes and the SDK alias used by loaded extensions. Do not mark a candidate ready because importing its library works.

First check whether released Pi already supplies equivalent retained-caller behavior. Reuse native support rather than maintaining a redundant patch. Otherwise adapt only the necessary bridge hooks and behavior evidence. Do not admit a broken implementation by weakening valid tests or replace the native evaluator/dispatcher.

## Preserve the retained-caller contract

The caller context must stay valid after an outer job receipt and subsequent agent turns, until the native script and its pending tool calls settle:

- Preserve unique call IDs, parent lineage and inherited sequential queue ownership.
- Use Pi's normal argument validation, permission hooks and registered tool execution. Never bypass them with raw tool-definition calls or force protected tools to parallel execution.
- Release and drain calls safely; cancel on session disposal or branch/session change so old work cannot write into a new native store.
- Report late call/usage data without double charging the original result or repeated job inspections.
- Expose actual caller identity independently of a gateway's synthetic execution label. Do not infer it by parsing labels.

Keep private-runtime adaptation confined to `codemode-runtime.ts`; ordinary Shell code uses the resulting context lease. Native dispatch and recorder methods remain the execution and arithmetic owners. Do not merely remove cleanup: that leaks callers and can hide usage/session-cleanup failures.

## Prove the candidate and stop on failure

Run the owning patch/installer tests and real CLI compatibility gate in an isolated temporary agent directory with the local fixture provider. No real credentials or external model calls are needed. Keep source hashes, failure output and the candidate's actual entrypoint beside the result.

The decisive checks are:

1. The same protected nested-tool chain completes attached and detached, after an actual agent turn ends. Late IDs stay unique and a denied tool's body does not execute.
2. Raw code beginning with `// @background` produces an immediate Shell job receipt while leaving native options, evaluation and instructions intact. A short test wait may exercise mechanics; a separate production-default check must establish the 60-second promise when that default changes.
3. Foreground native progress remains live. Successful background inspections return only the latest unread snapshot; concurrent and failed/cancelled reads do not lose or repeat it. Native final data and media remain recoverable.
4. Cancellation and session changes settle scripts and awaited Bash; installer failure and incompatible sources leave the predecessor intact. Doctor rejects missing or altered candidate components.
5. Native MCP recognizes the composed codemode tool, auto-activates it and waits for pending local server discovery. Exercise the real consumer, not just a predicate; preserve native schema identity on older Pi and native `reachesTools` admission metadata on newer Pi.
6. Proof paths remain readable after candidate selection. A copied or renamed runtime must not leave its recorded evidence pointing to a deleted staging directory.

A library overlay, simple successful background Bash example, metadata marker, or retry after an unexplained failure is not sufficient proof. After two failed corrections, stop changing anchors and test the shared premise.

Only after all affected checks pass may preparation publish its verified candidate. Report exactly which base version/source shape and platform were exercised. Do not claim all future Pi versions are compatible. If checks remain red, retain the working predecessor, give the concrete blocker and leave activation untouched.
