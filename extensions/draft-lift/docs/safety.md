---
title: "draft-lift editor and operation safety"
updated: 2026-09-28
status: active
owns: "Editor replacement, cancellation, duplicate requests and revert"
---

# Safety behavior

## Safe editor replacement

The operation captures the draft, session and conversation revision before awaiting credentials. A successful direct request inserts its result; comparison inserts when you accept it. Neither asks for a second confirmation. This can replace text edited while the request was pending; revert saves the actual text replaced. Only the current operation in its original session may insert. Opening comparison after changing the draft starts a new request and cancels the previous one.

Revert restores the exact text replaced by the accepted operation only when the current editor still equals that operation's replacement in the same session. It does not overwrite later unrelated work. Failed or cancelled operations leave the editor untouched.

## Pending operation ownership

Identical pending invocations share one request. A distinct invocation supersedes and cancels the prior operation. This replaces the former clock-based cooldown and ineffective hidden retry. After a terminal failure, invoking again is an explicit new attempt.

Comparison Esc/disposal, Pi cancellation, a model change and session shutdown cancel owned work. Only the current operation may publish or apply. A provider that ignores cancellation may continue remotely; its later result cannot affect the editor. No tool execution loop exists.

## Recovery and private state

Completed candidates are not reused by later invocations. The accepted replacement has a guarded one-step revert. A new operation/session or reload replaces this transient state. The extension does not automatically overwrite the system clipboard.

Diagnostic failures do not fail rewriting. New directories/files use 0700/0600 modes. Diagnostics persist hashes, counts, categories and usage rather than raw content, provider error text or credentials. Existing log permissions are not changed automatically.

## No Ctrl+E

Ctrl+E remains available for terminal/editor navigation. Public entry points remain Ctrl+Shift+E, Ctrl+Alt+E, Ctrl+Shift+Q, Ctrl+Shift+Z and `/prompt-sidequest`.
