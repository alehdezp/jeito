---
title: "draft-lift cache verification"
updated: 2026-09-28
status: active
owns: "Cache reuse evidence boundary for sidequest requests"
---

# Cache/parity verification strategy

Draft Lift passes the captured main system prompt, prepared history, current declarations, session ID and thinking level through Pi's provider SDK. It adds the rewrite instruction as a new final message. It does not copy a previous provider body, inject provider-specific cache keys or replay arbitrary request hooks.

A reported `cacheRead > 0` establishes that the provider reported cached input for that call. It does not identify which prior request warmed that cache or prove exact main-request parity. Missing usage is recorded as zero and is not evidence that the provider has no caching.

To investigate reuse with authorized provider calls, advance the main conversation, rewrite one fresh draft once, and inspect the matching request hash and first usage result. Compare a controlled repeated call only when needed to distinguish self-cache reuse. Record the provider/model and actual request identity; do not infer parity from visual prompt similarity or recreate removed mirror fields.

Focused offline tests prove that both messages-based and input-based SDK serializers retain the fresh rewrite instruction and captured history. They do not measure provider cache behavior. The request construction and Tooltap-only projection boundary are described in [architecture](architecture.md#context-construction).
