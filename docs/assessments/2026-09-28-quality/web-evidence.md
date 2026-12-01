---
title: "Websift: truthful source output and bounded retrieval"
description: "Confirmed rendering and receipt defects, plus bounded responsiveness and retention work that preserves accepted retrieval policy."
created: 2026-09-28
status: proposal
owns: "Second-pass Websift runtime and output assessment"
---

# Websift: truthful source output and bounded retrieval

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

Keep Websift's existing retrieval model and improve the information users need to trust each result. Repair misleading source status and an expansion promise that cannot reveal hidden entries. Disclose and account for the accepted automatic model rescue at the calling boundary. Then address synchronous YouTube metadata retrieval and unbounded crawl retention, with measurements before making performance claims.

Preserve the distinction between search leads, catalog records, fetched sources and generated interpretation. The source cache, destination checks and explicit provider methods already support that distinction. The refinements below do not require a new tool family or framework. [Verification](verification.md) owns common receipts and proof limits; changes to research depth or accepted automation belong in [decisions](decisions.md).

## Make the visible source states correct

**Confirmed defect.** [The renderer](../../../extensions/websift/src/ui/tui-render.ts), line 428, computes:

```ts
String(entry?.status ?? entry?.fetched ? "fetched" : "lead")
```

The conditional tests `status ?? fetched`. Any nonempty status, including `error` or `cache_hit`, becomes `fetched`. The subsequent color/icon branches therefore present failed entries as successfully fetched and remove cache-hit identity. Meanwhile the footer counts failures separately. One card can contradict itself.

The same function slices entries to five at line 426 and promises “Ctrl+U to show” at line 436. `renderWebFetchResult`, lines 549–556, uses that body at every density. Enlarging the frame cannot recover entries already discarded. This is independent of whether a narrower frame also truncates text.

The first-pass exported-renderer probe used a synthetic seven-entry batch: one failure, one cache hit and five fresh sources. The failed entry displayed as fetched and sources six and seven remained absent from the expanded view. The second pass verified the current expression and complete rendering path. This establishes renderer behavior, not live terminal ergonomics.

**Bounded change.** Preserve an explicit source status before applying the boolean fallback. Make source selection depend on the actual expansion mechanism, or change the hint to an available route that reveals the rest. Keep tool completion separate from source success: a completed partial batch should make its failed sources identifiable without claiming the whole operation failed.

Acceptance uses the same mixed batch and checks every supported density. Require distinct fresh/cache/error states, consistent counts, and an expansion route that actually reveals the omitted entries. Include a failed URL's reason and useful next action in the inspectable view. Retain model-visible content and structured details; shortening the human card is not permission to discard evidence.

## Account for rescue without reopening its policy

**Confirmed contract omission; accepted behavior.** [The fetch-pipeline ADR](../../../extensions/websift/docs/adr/0002-internal-architecture/0003-fetch-pipeline.md), line 59, expressly retains single-URL automatic LLM rescue for large pages with absent or weak lexical matches. Its existence is not an unauthorized retry defect.

In [Web Fetch](../../../extensions/websift/src/tools/web-fetch.ts), lines 524–535 trigger rescue; `llmRescue`, lines 317–324, obtains the configured DeepSeek credential and asks webclaw to read the URL again. The appended prose identifies the model fallback. However, the tool description and active guidance at lines 721–731 omit this trigger, while structured `attempts` and result construction at lines 562–583 describe extraction work only.

**Bounded change.** Teach the automatic trigger where the agent chooses the call. Add a distinct generation receipt with reason, model, outcome, input identity and usage/cost when available; say when these are unknown. A reread URL must not imply interpretation of the exact retained snapshot. Rescue failure should leave a successfully fetched source usable and report the failed generation separately.

Acceptance uses injected extraction and process boundaries, not a paid provider call. A large weak-match page exercises successful, unavailable and failed rescue; a strong-match page exercises the no-rescue control. Check final text and structured metadata together. Making rescue opt-in is an alternative product decision, not the default correction for missing disclosure.

## Remove blocking work and bound retained bytes

**Source-proven responsiveness risk.** [YouTube extraction](../../../extensions/websift/src/fetch-handlers/youtube.ts), line 49, calls `execFileSync` for metadata. `extractYouTube` starts this before its own abort check at lines 132–137. The path is reachable through [the webclaw adapter](../../../extensions/websift/src/adapters/webclaw.ts), line 58. During that subprocess, JavaScript UI events and normal abort callbacks cannot run. No representative latency benchmark was taken.

Use asynchronous, abortable metadata retrieval with the existing failure vocabulary. Exercise an intentionally delayed process and cancellation before and during acquisition. The English-only subtitle selection at line 69 also constrains the result: absence of selected English captions should not become a universal claim that the video has no captions.

**Confirmed missing byte bound; unmeasured resource impact.** [The cache owner](../../../extensions/websift/src/fetch-cache.ts), line 17, declares `MAX_CRAWL_BYTES` as 50 MiB, but the inspected acquisition path does not use it. [The subprocess owner](../../../extensions/websift/src/webclaw-spawn.ts), line 53, allows 256 MiB of buffered output. [Crawl jobs](../../../extensions/websift/src/crawl-jobs.ts), lines 298–324, parse complete output and retain page bodies in completed jobs. The session map at line 269 has no completed-job bound. A page-count ceiling does not establish a byte ceiling.

First choose and enforce the actual acquisition budget. Then bound completed-job memory while preserving repeat-call semantics. Avoid simply replacing bodies with reads from existing paths: cache paths depend on URL/extract identity (`fetch-cache.ts`, lines 148–153) and refresh overwrites them (lines 269–271). An old job could silently read new content. Retain snapshot identity and handle changed/missing content explicitly, or select a bounded job-retention policy that preserves the current snapshot while retained.

Acceptance covers oversized output, partial results, repeated completed-job inspection, refresh of a retained page and shutdown. Measure process memory and cold/warm latency only for the selected change. A lower retained-byte count can establish that local improvement; it does not prove better provider quality or universally faster research.
