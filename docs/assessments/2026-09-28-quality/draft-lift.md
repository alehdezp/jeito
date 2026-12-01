---
title: "Draft Lift: preserve the request, then repair recovery"
description: "Verified request defects and bounded refinement work for Draft Lift, with separate editor-policy decisions."
created: 2026-09-28
status: proposal
owns: "Second-pass Draft Lift assessment and proposed acceptance checks"
---

# Draft Lift: preserve the request, then repair recovery

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

Keep Draft Lift experimental and repair its direct request path before extending its interface. The strongest defect is that, for message-based provider payloads, its cache-mirroring code can replace the rewrite request with the previous main conversation. Recovery also fails its documented promise. Both have deterministic, offline reproductions. Whether accepting a reviewed candidate should replace a changed editor draft is a separate product decision.

The useful product remains small: use the conversation to improve a draft, review the candidate, and return a chosen version to the editor without submitting it. Preserve that boundary. The [current README](../../../extensions/draft-lift/README.md) already acknowledges uncertain meaning preservation and unproven cache benefit; neither needs an invented performance claim. Shared execution receipts and dependency identities are in [verification](verification.md); broader packaging and editor choices belong in [decisions](decisions.md).

## First repair: preserve the newly constructed rewrite

**Confirmed defect.** In [the entrypoint](../../../extensions/draft-lift/index.ts), `stripProviderInputFields` at lines 729–733 removes only `input` and `previous_response_id` from the latest main provider body. `mirrorLatestMainBodyWithoutInput`, lines 736–750, replaces the side request with that stored body and restores only the new `input`. The direct request invokes this helper in `onPayload` at lines 1107–1110.

This works differently across payload shapes. With a Responses-style `input`, the new conversation survives. With a `messages` payload, the stored main `messages` survive and the new rewrite instruction disappears. The installed Pi AI implementation uses `messages` for Anthropic and chat-completions requests and accepts the replacement returned by `onPayload`. This is therefore a concrete request-shape problem, although no live model outcome was measured.

An offline probe registered the real extension, captured its command and `before_provider_request` hook, and supplied a fake registered provider. The main hook received `OLD MAIN USER TASK`; the provider then passed an outgoing payload containing `NEW REWRITE INSTRUCTION` through the real callback. The final message-based body contained the old task and no new instruction. An input-based control retained the new instruction. Both restored the main request's tools.

**Bounded change.** Remove whole-body mirroring from unsupported payload shapes. If retaining it for a named provider is necessary, establish which fields may be copied and preserve all request-specific conversation fields. Do not infer safety from matching provider/model names. Avoid a generic provider abstraction solely to keep an optimization whose cache benefit is still unproven.

Acceptance requires a distinctive rewrite sentinel to survive final payload processing for `input`, `messages`, and the absence of any captured main request. Include session/model changes. Inspect the final payload rather than only the arguments passed to `streamSimple`.

## Second repair: make recovery one attempt sequence

**Confirmed defect.** The README promises a retry without tool definitions after empty output. `doEnhance` always constructs tools at lines 1034–1037 and sends them at line 1100. `noTools` appears in the options type and recovery branch but never changes that construction. `enhanceWithRecovery`, lines 1211–1229, re-enters the same user-invocation cooldown on its second attempt.

The same registered-command probe produced these results:

| Synthetic response | Actual behavior |
|---|---|
| Immediate empty response | One provider request; final notice says `duplicate_draft_cooldown` |
| Immediate authentication exception | One provider request; the cooldown notice replaces the original cause |
| Empty response after advancing the logical clock eleven seconds | Two requests; both contain one tool definition |

Reproduction needs no credentials or network: use a fake model registry with `getApiKeyAndHeaders` returning a deliberately invalid fixture key and `getRegisteredProviderConfig` returning the fake stream. Redirect `PI_CODING_AGENT_DIR` to a temporary directory before importing the extension, intercept clipboard execution, and supply the SessionManager methods used by context preparation. Capture the registered command, request arguments, final payloads and notices. Advance `Date.now` only for the delayed case; restore it afterward. [Verification](verification.md) records the executed probe and its limits.

**Bounded change.** Apply cooldown once to an independent user invocation. Retry only eligible empty/tool-only output, at most once. Preserve authentication, cancellation and other terminal causes. Make the no-tools attempt effective after payload hooks as well as before them: the existing mirror can restore tools even after an early array fix.

Acceptance covers fast and delayed empty output, tool-only output, authentication failure, cancellation and an independent repeated invocation. Compare the final serialized retry payload and require no tool declarations. The comparison view should either use the same recovery behavior or describe its intentional difference accurately.

## Cancellation and editor acceptance have different evidence

**Confirmed missing cancellation ownership.** The comparison view's `cancel()` at lines 338–345 closes the view without aborting an owned controller. Generation receives `ctx.signal` at line 255; Pi documents that signal as undefined while the main agent is idle. A local controller should settle the side request when the view closes. Check with a delayed fake stream that cancellation is observed and late output cannot replace editor content. Real provider termination and billing remain separate proof.

**Product choice, not demonstrated loss.** Explicit-text command acceptance, comparison acceptance and revert replace the editor directly at lines 1363, 1382 and 1433. The README discloses the first two, and explicit acceptance can reasonably mean replacement. Do not promote this to a confirmed data-loss incident. Decide how acceptance behaves after an editor change or session switch, then exercise that chosen policy. A conditional replacement and visible retained candidate may suffice; a new draft-history system would exceed this need.

After the concrete fixes, consider sharing request preparation, recovery and cancellation between the two interfaces. Consolidation should remove proven divergence, without making a large entrypoint rewrite a prerequisite for fixing payload loss. Keep focused provider and editor checks separate from any later experiment on cache savings or rewritten-prompt quality.
