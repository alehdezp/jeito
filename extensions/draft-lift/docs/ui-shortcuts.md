---
title: "draft-lift UI and shortcuts"
updated: 2026-09-28
status: active
owns: "Comparison UI, shortcuts and editor review"
---

# UI behavior and shortcuts

| Entry point | Effect |
| --- | --- |
| Ctrl+Shift+E | Rewrite the current editor in comparison; share only its identical pending request. |
| Ctrl+Alt+E / Ctrl+Shift+Q | Rewrite the current editor and insert the result directly. |
| `/prompt-sidequest [draft]` | Rewrite explicit text or the current editor and insert the result directly. |
| Ctrl+Shift+Z | Revert this operation's accepted replacement while it still owns the editor contents. |

Direct requests own only their named status/widget. They do not overwrite Pi's shared working indicator. Comparison displays progress from the same operation owner. Its header shows the captured model/reasoning, even if the selected model later changes.

## Comparison controls

While working, Enter queues typed feedback for the next refinement. Once ready, Enter with feedback refines the candidate; Enter with an empty field accepts it. After failure, Enter explicitly retries. There is no automatic retry for a failure.

Esc from the input closes comparison and cancels an active request. A subsequent invocation starts from the current editor rather than reopening the dismissed candidate. In scroll mode, Esc returns to the input; Enter accepts a ready candidate. Arrow keys or j/k scroll in scroll mode. Shift+Enter and backslash+Enter support multiline feedback.

Acceptance inserts the candidate without a second confirmation. The result stays in the editor until you submit it. New invocations make a fresh request unless the identical draft/context request is still pending. [Safety](safety.md) describes exact ownership and revert guards.
