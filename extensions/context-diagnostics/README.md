<!--
---
title: "Context Diagnostics: inspect what Pi assembled"
description: "A development-only command for inspecting Pi's prompt, registered tools and messages without mistaking them for the final provider request."
tags: [jeito, context-diagnostics, privacy, debugging]
created: 2026-07-26
status: development-only
owns: "Context Diagnostics usage, installation, and privacy boundary"
audience: contributor
related: [../../SECURITY.md, ../../docs/getting-started.md]
updated: "2026-09-23 13Z"
---
-->
# context diagnostics

![Context Diagnostics — inspect Pi's assembled context.](docs/images/v2-banner.svg)

When an instruction seems to have been ignored, first check whether Pi assembled it at all. Context Diagnostics writes a structured snapshot of Pi's current system prompt, prompt options, registered tool descriptions and schemas, available messages, model and context usage. It helps find a missing instruction or an unexpected tool definition before you rewrite a prompt to solve the wrong problem.

This is **Pi-side state**, not a record of the final provider request. A registered tool might not be active or sent to the model; fields collected through optional APIs can be empty, and an absent field proves nothing about what the provider saw. The snapshot cannot explain a model's answer. Pi's own session export may already answer the question. Use this extension when you need structured files or captures at specific stages of a turn.

## Choose the observation point

`/dump-context` writes one file on request. Its `messages` resolve the selected active session branch and compaction through Pi's public context builder. `messageCapture` names the observation source and marks unavailable capture explicitly with `messages: null`; an empty captured array remains a valid empty array. Context-hook and end-of-turn arrays carry separate source labels.

`toolCapture` distinguishes a successfully empty registry (`status: "available"`) from a failed or missing `getAllTools()` API (`status: "unavailable"` with an error); `toolDefinitions` remains an array in both cases. Manual notifications flag unavailable message or tool capture.

If timing matters, start a debugging session with `PI_CONTEXT_DIAGNOSTICS_AUTO=1 pi`: the extension then captures before agent start, at the context hook and after the turn. Without that environment variable, those three hooks are not registered. Automatic captures are best effort and failures are swallowed so diagnosis cannot interrupt the work; an expected file may simply be missing. Restart without the flag for normal use.

Tooltap's `/stow-dump-context` answers a different question: what provider payload did *tooltap* observe on the last request, and which tools did it route? That dump still cannot rule out changes by later handlers. Context Diagnostics is useful earlier, while checking what Pi assembled and how that state changed between hook points. No shipped skill invokes `/dump-context`; install this package for a focused development investigation rather than loading it with the default suite.

## Handle the capture as private data

Files are written in `context-dumps/` beneath Pi's agent directory (`~/.pi/agent/` by default, or `PI_CODING_AGENT_DIR`). An optional command label is reduced to letters, digits, dots, underscores and dashes, truncated at 60 characters, with `manual` as fallback. New directories request mode `0700` and new files `0600`. Existing directory permissions are not repaired. Each capture uses a random filename component and exclusive creation, so repeated labels do not overwrite earlier captures.

A dump can contain private instructions, conversation, code and credentials. The extension neither redacts nor encrypts nor deletes it. Save only what you need, keep the result out of commits and issues, and delete it after the investigation. See the [security policy](../../SECURITY.md).

## Install for development

Context Diagnostics is not part of the jeito aggregate. It requires Node.js 22.19 or newer, npm and Pi (`@earendil-works/pi-coding-agent`) 0.82.1 or newer. Prepare the checkout first:

```bash
cd /absolute/path/to/jeito
npm install --omit=dev \
  --workspace @alehdezp/context-diagnostics \
  --include-workspace-root=false
```

Only if npm succeeds, register the prepared checkout:

```bash
pi install "$PWD/extensions/context-diagnostics"
```

Restart Pi after registration and keep the checkout at that path. It can run beside jeito because the aggregate does not register this command; do not load a second copy. Standalone installation does not apply the suite's host settings. See [installation and updates](../../docs/getting-started.md) or `/skill:jeito-setup` for guided setup and removal.

## Verification

```bash
npm test --workspace @alehdezp/context-diagnostics
```

The tests use Pi's actual `AgentSession.getAllTools()` method to check tool schemas, prompt guidelines and `sourceInfo` metadata in the saved dump. Pi's in-memory session manager checks branch and compaction projection; other cases cover event observation labels, unavailable capture, repeated labels, private permissions and conditional hook registration. Set `CONTEXT_DIAGNOSTICS_TEST_PI_MODULE` to an installed Pi SDK's module URL to repeat the tool-metadata boundary check against that version. These tests do not exercise complete capture during a real Pi session. The package remains private to prevent accidental npm publication, but its first-party code is [MIT licensed](LICENSE); keep diagnostic output private.
