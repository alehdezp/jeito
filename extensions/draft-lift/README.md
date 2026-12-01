<!--
---
title: "draft-lift: review the request before sending it"
description: "Rewrite a Pi editor draft using the current conversation, compare the candidate and keep rejected revisions out of the task history."
tags: [jeito, draft-lift, editor, prompt-enhancement]
created: 2026-07-26
status: experimental
owns: "The approachable draft-lift package entrypoint"
audience: mixed
related: [docs/architecture.md, docs/decisions.md, docs/cache-parity.md]
updated: "2026-09-23 13Z"
---
-->
# draft-lift

![Draft Lift — review the request before you send it.](docs/images/v2-banner.svg)

A request to the coding agent often relies on decisions made earlier in the conversation. Asking the agent to help phrase that request puts rejected drafts and corrections into the same history it will use to perform the work. Writing in a separate app avoids that clutter but loses the context behind the request.

draft-lift uses the conversation as input to a separate rewriting exchange. You can compare its candidate with your original, give feedback and return a chosen version to the Pi editor **without sending it**. Rejected versions stay out of the working conversation. Only your subsequent submission assigns the work.

The hard part is deciding what the rewrite may add. Its instruction asks the model to trace additions to the draft or accepted intent, replace only what later corrections contradict and leave uncertain requirements out. It also asks for a focused question when one missing fact changes safe execution. Those instructions cannot prove the model understood you: the side-by-side comparison is where you catch changed meaning or an inflated assignment. A clear short request needs no extra model call.

## Review, replace and recover

`Ctrl+Shift+E` opens the comparison view. Feedback followed by `Enter` requests another version; an empty feedback field accepts a ready candidate, and `Esc` cancels when that field has focus. `/prompt-sidequest`, `Ctrl+Alt+E`, and `Ctrl+Shift+Q` instead rewrite the current draft directly into the editor; `/prompt-sidequest <draft>` uses explicit text. `Ctrl+Shift+Z` restores the saved original once, not an undo history.

Every entry point captures the session, conversation revision, selected model, current editor text, templates and feedback before requesting credentials. Identical pending invocations share one request. A different invocation cancels and replaces the pending request. Failed requests remain failed: invoke again to retry, or press Enter in the comparison error view. There is no automatic replay or ten-second cooldown.

Direct rewrites insert their result into the editor without a confirmation dialog. In comparison, Enter accepts a ready candidate directly. Each new comparison starts from the current editor; it shares an existing request only while that exact draft and conversation are still pending. It never reopens a previous completed result. Revert restores the text replaced by the accepted operation only while its replacement is still in the same editor; it leaves unrelated later edits alone. Candidates and revert state are held in memory until a new rewrite/session or extension reload replaces them.

Pi supplies the model/provider connection, main system prompt, prepared session history and active tool definitions. When Tooltap is present, its own synchronous context projection applies its history rewrites before Pi converts the captured messages. Other extensions' context/provider hooks are not replayed. The final rewrite instruction is always the new request suffix; old provider bodies are never copied over it.

The rewrite has no tool-execution loop. Empty output, unexpected tool calls, truncated output, authentication errors, interrupted streams and cancellation preserve the draft and report their cause. Esc in comparison cancels its request; a session shutdown, model change or superseding invocation also cancels owned work. Including the main prompt/history/tools permits provider cache reuse but does not prove a hit or exact main-request parity. See [cache verification](docs/cache-parity.md).

## Privacy and limits

Diagnostics at `<PI_CODING_AGENT_DIR>/draft-lift/backlog.jsonl` contain request/session hashes, counts, outcome categories and usage. Raw drafts, conversations, credentials and provider error text are not written. New diagnostic directories/files use private permissions. `/prompt-sidequest log` reports the path; `diag` reports native session-context counts; `cache-diag` runs a rewrite and can replace the editor.

The extension no longer copies drafts to the system clipboard automatically. Recovery uses the current editor and guarded revert. Each actual refinement costs a model call and review time. Tests do not establish faithful meaning, fewer downstream corrections or provider cache reuse.

## Install from a checkout

Requires Node.js 22.19.0 or newer, npm, and an interactive Pi session with a configured model/provider. Requires Pi 0.87.1 or newer: its public model-registry stream owns provider selection and request authentication. Older Pi versions are refused before dispatch. This is not a broad compatibility matrix.

From the repository checkout, prepare dependencies:

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace @alehdezp/draft-lift \
  --include-workspace-root=false
```

Only after npm succeeds, register the prepared checkout:

```bash
pi install "$PWD/extensions/draft-lift"
```

Restart Pi. The jeito aggregate already includes draft-lift; do not register both copies. Standalone installation does not apply host-owned prompt or tool defaults. See [installation and updates](../../docs/getting-started.md#install-one-extension-from-a-checkout). No public standalone release is assumed.

## Verification and provenance

```bash
npm run check --workspace @alehdezp/draft-lift
npm run test --workspace @alehdezp/draft-lift
```

The focused tests exercise registered commands/comparison input, both real SDK request serializers stopped before network dispatch, cancellation/supersession, editor conflicts/revert, Pi model-registry dispatch, Tooltap projection and history preservation. They do not prove live terminal interaction or semantic rewrite quality. [`buildEnhancementInstruction` in `instruction.ts`](instruction.ts) defines the unchanged approved instruction; [architecture](docs/architecture.md), [decisions](docs/decisions.md) and [cache verification](docs/cache-parity.md) explain the boundaries. ADR-006 credits promptsmith's output-marker pattern. The [package manifest](package.json) declares MIT.
