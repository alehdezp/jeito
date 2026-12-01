---
title: "draft-lift architecture and request flow"
description: "One captured rewrite operation shared by direct commands and comparison."
updated: 2026-09-28
status: active
owns: "Sidequest context building, operation ownership, and request flow"
---

# Architecture and request flow

`operation.ts` owns capture, SDK dispatch, execution, cancellation and terminal outcomes. `index.ts` owns editor review/application, diagnostics, templates and interaction. `instruction.ts` owns the approved rewrite wording; `clean.ts` owns bounded output cleanup. Public command/shortcut names and the instruction wording remain unchanged.

## High-level flow

1. Capture the draft, template/feedback, exact editor baseline, session/revision, model, thinking level, system prompt, messages and declarations before asynchronous authentication.
2. If the same request is pending, share it. Otherwise cancel the previous operation and start a new one.
3. Resolve authentication for the captured model and send the SDK-native context through the registered/native provider or builtin SDK fallback.
4. Observe streamed progress and one terminal outcome. A cancellation settles the operation immediately even if a provider fails to honor its signal; late output cannot publish or apply.
5. Insert the current successful result directly, or when accepted in comparison, without a confirmation dialog. Save the actual replaced text for revert. Cancelled, superseded and other-session operations cannot insert; later invocations start from the current editor.

Both direct commands and comparison use this operation. A repeated direct command does not duplicate notification/application. Opening comparison while the same direct request is pending transfers application to review. An old operation's finalizer cannot clear its successor's indicator.

## Context construction

Capture uses `getSystemPrompt()`, `buildSessionContext(sessionManager.getEntries(), sessionManager.getLeafId())`, active declarations and Pi's `convertToLlm()`. The source message history remains untouched. Tool observations retain their associated tool calls, errors, images and evidence locators.

Before conversion, the extension synchronously emits `tooltap:project-context:v1` on this Pi instance's public event bus with `{sessionId, model, messages, tools, reply}`. Tooltap alone owns its restoration/epoch/history transformations. One reply supplies projected messages/tools or an explicit error. No reply means Tooltap is absent and native capture applies. Multiple replies or a rejected/malformed projection prevent dispatch. Tooltap's listener cannot defer its reply.

This is a narrow Tooltap integration, not replay of all extension hooks. The request includes the main system prompt and declarations but does not promise byte identity with the full main provider request. The model's rewrite instruction remains the final user message. No tool call is executed.

## Provider stream resolution

Pi 0.87.1 or newer supplies the bound `ctx.modelRegistry.streamSimple` operation. The registry owns configured provider selection, request-time authentication, endpoint/header/environment composition and SDK transcript normalization. Draft Lift does not resolve API keys itself or invoke a raw registered provider behind that owner. The provider receives the captured session/reasoning options and operation abort signal.

The side request takes one current representation: the effective `getSystemPrompt()` string and captured declarations. After Tooltap projection, historical `role:system` patch records are removed from the message history before conversion; replaying them would append the old prompt twice and override the captured tools. Current unsent prompt changes remain present. User/assistant/tool observations remain in order.

## Provider request mirroring

Whole-body mirroring has been removed. Copying a previous body could restore stale `messages` and erase the new rewrite request. A new final instruction now reaches both messages-based and input-based SDK payloads; focused tests intercept both serializers before network dispatch.

## Output handling

Empty content, unexpected tool calls (including mixed text/tool output), truncated responses, provider failures and streams without a terminal response are distinct failures. Output markers are extracted when supplied; the existing plain-text fallback and bounded cleanup remain. These rules do not establish semantic fidelity.

## Public API limitation

Pi's public extension context does not expose a generic side-request clone of its entire main request chain. Draft Lift uses supported session/model/provider interfaces and Tooltap's narrow projection. Provider caching and interactions with other context-changing extensions still require live evidence.
