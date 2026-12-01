---
title: "guidepin append-only reminder delivery"
description: "Persistent reminder insertion, Pi hook ownership, prefix-cache invariants, and the rejected payload/system rewrite designs."
tags: [jeito, guidepin, pi-hooks, cache-stability, reminders]
created: 2026-08-25
updated: "2026-09-23 14Z"
status: active
owns: "Reminder insertion rationale, Pi persistence boundary, cache verification, and rejected designs"
audience: contributor
code: [../index.ts, ../append-salience.ts]
related: [../README.md, ../../../config/APPEND_SYSTEM.md, ../skills/goal-management/SKILL.md]
---

# Pi hook pipeline and guidepin design

The hook/transport observations below came from Pi's extension documentation and the August 2026 headless probes. Current reminder assembly and scaffolding are verified through deterministic contract tests, not agent-behavior studies. Historical observations do not prove the currently loaded host or every provider route. Preserve the delivery boundaries: most were bought with a broken request.

## Insert reminders at Pi's persistent conversation boundary

`index.ts::promptRuntime` registers only `before_agent_start`. Its returned `message` is persisted by Pi as a custom conversation message after the new user message. Pi converts custom messages into its ordinary model context and owns provider-specific serialization; guidepin does not guess transport fields or modify `instructions`, `messages[]`, or Responses `input`.

The message is hidden from normal conversation display (`display:false`), not hidden from the model. It contains the partner lens and, when due, the salience capsule. Display-only `pi.appendEntry` records render the two familiar borderless labels. Plain custom state entries are not model messages; custom **message** entries are.

Only a new agent run inserts a reminder. Tool continuations and asynchronous subagent-result delivery do not regenerate or reposition prior reminders. Changes to the authored payloads affect new insertions after module reload; earlier conversation bytes remain the authority for replay and resume. Eligibility at a token threshold does not guarantee delivery during an uninterrupted tool loop.

## Preserve lens meaning and refresh cadence

- The input lens skips prompt text beginning with `/steer` or `steer:` and skips a prompt already containing its explicit marker. `INPUT_REMINDER` in `append-salience.ts` reinforces shared understanding, independent assessment, and ambitious alternatives across domains. The periodic payload reinforces reassessment of the agent's own approach, accumulated assumptions, drift, and evidence. Both explicitly avoid initiating goal-file maintenance; the skill owns selective persistence and decomposition.
- The refresh becomes eligible at 50k context tokens and then each 50k bucket: 100k, 150k, and so on. Finite, nonnegative `ctx.getContextUsage().tokens` is primary; `collectSessionMetrics` is fallback. These are context tokens, not cumulative billing usage. A jump across several thresholds inserts one current checkpoint, not catch-up messages for each missed threshold.
- `latestRefreshBucket` reads branch-local marker entries scoped by the latest compaction identity. It maps stored `contextTokens` onto the current cadence. Legacy markers without valid token positions are interpreted using their original 50k start and 30k interval, not as new 50k bucket numbers. History is never rewritten. Every new marker retains its actual token position, so restart does not depend on remembering the old cadence.
- `buildReminderCapsule` returns a complete, explicitly authored periodic payload and enforces the 1200-estimated-token limit without truncating boundary sentences. APPEND still owns baseline behavior, but the capsule no longer extracts heading-dependent excerpts or reads the host APPEND file. Missing APPEND therefore no longer suppresses a due refresh; this is an intentional change from the previous extraction contract. Host-specific APPEND additions are not copied into reminders.
- A compaction explicitly changes the conversation boundary; the next eligible refresh belongs to that new boundary. It never rewrites earlier retained messages. Refresh accounting failures do not suppress the independent input lens, and no fallback changes system instructions or provider fields.

## Why per-request decoration and transient system refresh were removed

The old `before_provider_request` implementation decorated only the last user-shaped message in each freshly rebuilt payload. When another user message arrived, the previous one lost its decoration. Pi also maps custom subagent results to user-shaped messages, so asynchronous delivery could invalidate a cached prefix during an otherwise normal tool loop. Deduplicating a single already-decorated payload did not detect this cross-request defect.

The old refresh appended a capsule to `event.systemPrompt` for one run. Pi supplies its base prompt again on the next run and resets to it when no override is returned. Adding and then removing the capsule changed the early cacheable prefix twice. A transport-valid system override is not necessarily cache-safe.

The replacement deliberately accepts persistent reminder messages instead of temporary instructions. This is the approved cache-preservation tradeoff: messages grow only at the tail, rather than apparently saving a little history by invalidating reuse of much more history.

The earlier historical transport fixes—handling Responses `input_text` instead of chat `text`, and never inventing system fields for opaque transports—remain useful lessons, but no longer define the current insertion mechanism. There is no provider-payload rewrite hook to maintain.

## Verify previous prefixes, not just tool declarations

`append-salience.test.ts` includes regressions that failed against the old implementation: rebuild requests from original persisted history, append a tool result and a new user/custom result, and require every earlier item to remain identical. A second regression crosses a refresh boundary and requires the system prompt to remain unchanged while reminder content is delivered.

The root `npm run test:cache-prefix` runs `tests/tooltap-prompt-prefix.test.mjs` against real Pi session persistence/conversion and the installed Responses serializer/deferral classifier, with a mocked tool registry and fixed system instructions. Both native and gateway fixtures preserve complete previous input prefixes across enablement, repeated execution, custom results, refresh and same-model reminder-extension restart. This proves reminder/serialization behavior, not native activation's effect on Pi's generated system prompt.

Additional checks cover capsule meaning, steering exclusions, display markers, same-model restart, and compaction-scoped cadence. Final-stack verification must also inspect provider serialization after all extension hooks: stable tool declarations/order, system instructions, cache key, and the previous input prefix. A Tooltap-only snapshot before another extension runs is insufficient.

Live verification used `openai-codex/gpt-5.6-luna` with fixed system instructions: ordinary-tool, native deferred and gateway sessions preserved request prefixes and measured cache reuse. A separate normal-Pi-system preflight found a remaining native-activation defect: `setActiveToolsByName` rebuilds the system prompt with a late tool's snippet/guidelines. The fixed-system runs do not clear that defect or authorize expanding native routing. Cache usage is supporting evidence, not a guarantee of provider availability or retention.

## Diagnostics and rollout limits

`GUIDEPIN_DEBUG=<path>` writes newly inserted reminder text only. It does not dump user input, host APPEND, or final provider requests. Keep diagnostics outside version control.

Restart Pi to load the repaired module. Prior payload-only decorations were never persisted, so deployment into an old session is a one-time cache boundary; do not fabricate historical messages to imitate them. Future reminders are replayed unchanged. Other extensions, deliberate model switches, compaction, and provider-side cache lifetime remain separate boundaries. Persistent delivery proves neither model adherence nor every custom provider's request semantics.
