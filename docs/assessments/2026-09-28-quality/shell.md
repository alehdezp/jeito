---
title: "Shell: predictable cancellation and session ownership"
description: "Focused implementation brief for verified Shell lifecycle defects, with separate measurement and retirement decisions."
created: 2026-09-28
status: proposed
audience: contributor
owns: "Assessment proposal only; Shell source and current documentation remain authoritative"
---

# Shell: predictable cancellation and session ownership

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

Keep Shell's soft waiting and recoverable output. Fix ownership and cancellation before expanding its interface. A user should be able to cancel foreground work or close one Pi session without leaving stopped children behind or deleting another session's scripts. These expectations are more valuable than a shorter footer or another execution mode.

The useful design already exists: a long command can become a job, bounded previews identify the retained log, and raw capture explicitly bypasses compression. The log contains what LeanCTX emitted; it cannot recover bytes that compression removed. Preserve that distinction and the rule that completion cards inform the human, while the agent must inspect a result before relying on it.

This brief proposes implementation; it does not change runtime behavior. [Verification](verification.md) records the shared evidence limits and missing loaded-session proof. [Decisions](decisions.md) owns compatibility and retirement choices.

## Make process and file ownership explicit

The highest-value change is a private resource owner for each loaded Shell instance. [Directory declarations](../../../extensions/shell/index.ts#L10) use shared `/tmp/jeito-shell` paths. [Shutdown](../../../extensions/shell/index.ts#L830) deletes every script in that shared directory and sends TERM only to jobs marked `running`. [The supported stop action](../../../extensions/shell/index.ts#L821) marks a job `stopped`, so shutdown skips it. These are direct source mechanisms, not inferred consequences of file size or style.

There is also an inventory gap: [job exposure](../../../extensions/shell/index.ts#L651) adds a job to the map, but [foreground execution](../../../extensions/shell/index.ts#L691) does not expose it until its wait expires. Cleanup should know about a process from the moment it starts, independently of whether the model has received a job ID.

Give the instance an owned temporary directory and track every child immediately. Move [module-level maps and counters](../../../extensions/shell/index.ts#L343), plus completion timers, into that same owner; directory isolation alone is insufficient. Keep public `job-N` exposure separate from internal ownership. On shutdown, settle owned running and stopped processes through a bounded termination sequence, then remove only owned material. Account for LeanCTX's descendant process groups using the existing process-control boundary; introducing a general process supervisor is unnecessary. Do not add automatic stale-directory deletion in this task.

Acceptance should exercise two isolated instances simultaneously: shutting down one must preserve the other's saved cell, log and command. Also cover a foreground child, a stopped child, and a TERM-resistant descendant, with cleanup of every probe. Include a parent that exits on TERM while its detached child survives: the current `killGroup` rediscovers descendants on each call, so later escalation can miss a reparented child. Preserve trustworthy process-group/descendant ownership through cleanup; blindly reusing stale PIDs is not sufficient. Check session switch and reload through Herdr before choosing whether an instance should survive those events. Module lifetime alone does not establish Pi session lifetime.

## Make explicit cancellation work during a call

[The Bash executor](../../../extensions/shell/index.ts#L778) ignores its abort signal. [Foreground waiting](../../../extensions/shell/index.ts#L694) and [job waiting](../../../extensions/shell/index.ts#L822) race only process completion against a timer. Once a call has started, receiving cancellation cannot shorten either wait through this implementation.

The original pre-aborted direct-executor probe needs a narrower interpretation. Both inspected Pi 0.84.3 and 0.87.1 agent loops check the signal before invoking a tool. Calling Shell directly bypasses those guards; that probe does not demonstrate the normal Pi pre-cancellation journey. A guard inside Shell remains inexpensive defense, but the concrete user-facing gap is cancellation during execution.

Use the passed signal to cancel foreground work according to an explicit process policy. The conservative default is to terminate foreground work and settle cleanup promptly. Cancelling `jobs.wait` should stop the wait while preserving the job unless termination was explicitly requested. Already-detached background work needs its own lifetime; it should not accidentally inherit a discarded foreground listener. Soft-wait expiry must continue to preserve the process.

Acceptance: cancellation after a harmless command starts settles promptly and leaves the documented process state; cancelling a job poll preserves the job; ordinary soft waiting still returns a usable job. Add the pre-aborted extension check without treating it as a substitute for a real Herdr cancellation interaction.

## Close two smaller correctness gaps

Saved-cell retention has two insertion paths. [Creation](../../../extensions/shell/index.ts#L439) enforces twenty cells; [cloning](../../../extensions/shell/index.ts#L446) adds a cell without enforcing the same limit. Put insertion and eviction in one helper. Mixed create/clone operations should obey the documented count, retain unique identifiers and avoid invalidating an execution that still needs its input script. Keep the current public actions; this does not justify a persistent script manager.

[Output capture](../../../extensions/shell/index.ts#L666) writes synchronously from stream callbacks without a local write-failure path. A capture error should settle the owned job, preserve the useful error reason and avoid claiming that the log is complete. A bounded injected write failure is sufficient initial validation. It does not require filling a disk or imposing a new storage quota.

## Repair replacement safely within setup ownership

[The LeanCTX installer](../../../extensions/shell/scripts/install-lean-ctx.mjs#L52) validates a candidate, then deletes the predecessor before renaming the candidate. Failure between those operations loses the previous runtime. This affects explicit replacement: [valid same-version reuse](../../../extensions/shell/scripts/install-lean-ctx.mjs#L30) already avoids that path, and first installation has no predecessor.

Retain a recoverable predecessor until replacement succeeds and restore it on failure. Inject failure at the publication boundary using a disposable runtime. Decide explicitly whether contained mutable data should survive replacement. Follow the existing setup owner for staging and authorized activation; this task must not repair loaded paths automatically. Source checks cannot establish which runtime a restarted Pi process loaded.

## Measure before redesigning output recovery

[Filtered reads](../../../extensions/shell/index.ts#L505) synchronously scan the requested snapshot and apply JavaScript regexes to complete lines. Memory therefore depends on the longest line, and a small returned preview does not bound scan time. These mechanisms justify measurement, not a claim that ordinary sessions already freeze.

Measure representative multiline and long-line logs, repeated delta reads and cancellation responsiveness in isolated processes with deadlines. Choose literal matching, an off-thread filter or bounded ranges only if the observed cost warrants that complexity. Similarly, bounded previews never promised bounded disk retention; storage quotas and completed-job expiry are separate product choices.

After correctness, shorten repeated recovery prose while keeping changing facts: job state, exit status, omitted bytes, cursor and exact log path. Verify that an agent can still find an early failure outside the tail. Fewer tokens are useful only when they preserve the next correct action.
