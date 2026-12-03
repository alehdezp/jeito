<!--
---
title: "stall-guard: resume a session cut off by a stalled provider stream"
description: "Detects the watchdog-tagged stalled-stream failure and continues the session, bounded at ten consecutive resumes that reset on progress."
tags: [jeito, pi, extension, stall-recovery, provider-resilience, codex]
created: 2026-09-15
updated: "2026-11-17 21Z"
status: active
owns: "Continuation of runs cut short by a stalled provider stream"
audience: contributor
related: [index.ts, ../../docs/recommendations.md]
code: [index.ts]
---
-->

# stall-guard

## Why it exists

A provider can stop sending data while Pi is working on a turn. A separate stall watchdog aborts the silent request, but that abort also prevents Pi's ordinary retry from running. The agent goes idle and waits for someone to type `continue`. A stalled connection has now stopped work that the user never asked to stop.

stall-guard waits until Pi has settled and then resumes the tagged turn, provided no one has moved the conversation on. The watchdog marks the failure like this:

```
Error: Request was aborted

[stall-watchdog-retry] provider returned error; treating stalled provider stream as retryable.
```

## How it resumes safely

Pi cannot retry while the abort is active. On `agent_settled`, when no automatic retry, compaction or queued continuation will run, stall-guard checks that the stalled message is still the newest message on the active branch. Only then does it request one continuation. This prevents a late recovery from interrupting a user reply or another turn.

Bounds and resets:

- At most **10 consecutive resumes**. After the cap it stops and notifies `stall-guard: 10 resumes in a row made no progress; waiting for your input`, so a permanently dead provider cannot burn tokens in a loop while surviving ~15+ minute transient stall/503 waves.
- A completed turn (any assistant message that is not a tagged stall) resets the bound.
- Input that did not come from an extension — a human typing, or an RPC client — resets the bound. The guard's own continuation is `source: "extension"` and deliberately does not.
- A new session resets the bound.
- If anything was appended after the stall (the user replied, a tool result landed, a newer turn started), the guard does nothing.

## What it deliberately does not do

- It never resumes a user-initiated abort. A user abort carries no watchdog tag, and resuming one would fight the escape key.
- It never downgrades `thinkingLevel`. Recovering a stalled provider stream, continuation limit, length limit, or degenerate thinking loop always preserves the model's active thinking level so deep reasoning is never throttled.
- It does not implement retries and reads no retry settings. Pi's retry scheduling cannot act on a watchdog abort, so this guard — not Pi's retry — is what recovers a stalled turn; the `pi-retry` watchdog is the piece that stays silent when `retry.enabled` is false.
- It does not detect stalls. The watchdog tag is the classification input; without a stall watchdog installed, no tag is produced and this guard stays silent.

## Install from an editable checkout

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace @alehdezp/stall-guard \
  --include-workspace-root=false &&
pi install "$PWD/extensions/stall-guard"
```

Register it through the aggregate manifest or standalone, never both.

## Verification

```bash
cd extensions/stall-guard
npm install --omit=dev
npm test
```

The suite drives the extension with fake harness events and asserts classification, the single resume, staleness, the resume cap, and each reset condition.
