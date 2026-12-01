# Explain the suite through the work it makes possible

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

This brief records the rationale for the root README and focused editorial pass. The selected copy was implemented; further root README wording is reserved for discussion with the user. Later instruction-authoring corrections and separate choices are summarized in the guidance status page. Use [installation and publication](installation-and-publication.md) for delivery decisions, [visuals](visuals-and-retirement.md) for artwork, and [shared verification](verification.md) for proof. Broader alternatives belong in [decisions](decisions.md).

## Preserve the idea; correct the boundary

The strongest idea is that an agent can act on source it has inspected and return evidence the next step can reuse. The current root introduction explains that concern, but ties discovery to retired Explore and describes every search result as merely a lead. The first assessment's proposed README repeated that error.

Current Grep can provide complete, current source rows certified under a file hash. Those displayed rows can authorize an edit without another Read. Locations, summaries, omitted rows and unverified snippets do not earn that authority. [The Grep implementation](../../../extensions/codeweave-pi/src/tools/grep.ts) prepares and commits it; [the focused test](../../../extensions/codeweave-pi/tests/v3-live-source-authority.test.mjs) edits a Grep-displayed row directly and refuses an unseen/stale row. The second pass executed that named test successfully: one pass. This is bounded TypeScript contract proof, not a new native build or a claim about the currently loaded host.

State that distinction once in ordinary language. Put an available adoption route near the start. Explain implementation depth without promising measured speed, better agent outcomes, universal cache savings or completed public distribution.

## Implemented root README

The selected narrative now lives in the [root README](../../../README.md), with current installation qualifications and static artwork. Its former full-copy proposal has been removed here to avoid maintaining two versions. The rationale below remains a dated editorial assessment.

## Extension pages: edit for reader decisions

Keep each page's strongest explanation and its owned setup path. Readers should learn why the extension exists, what changes in ordinary Pi use, and what they must choose before using it. Tool parameters and complete recovery procedures belong in focused references. A short example is useful when it answers a real question; a mandatory opening scenario or ban on all examples is equally unhelpful.

Prioritize concrete corrections: Shell's distinction between captured and exact output; Websift's automatic model-call conditions; Tooltap's required runtime APIs; Draft Lift's review/replace behavior; Guidepin's reminder cadence and cumulative cost; FFF's editor-only scope; Stall Guard's watchdog prerequisite. Their current owners already contain much of this material. Move conditions beside the promise they qualify and remove repeated caveats elsewhere.

The [README authoring guide](../../../docs/extension-readme-writing.md) imposes categorical project-voice and scenario rules. Retain its evidence, attribution and layout checks. Simplify style rules when they obstruct a concrete explanation. Do not turn this task into a repository-wide forbidden-word rewrite.

## Acceptance and strongest counterargument

A reader can explain the suite's purpose and identify an available route before reaching detailed contracts. Copy preserves Grep-derived authority, names no retired tool, and makes no unsupported comparative claim. Each relative link resolves from the root. An independent reader should review the proposal without implementation context and identify confusing wording; this is an editorial check, not a product benchmark.

The strongest objection is that a restrained homepage can undersell substantial integration work. Address that with one legible, real Pi interaction or a useful retained diagram, not additional adjectives or internal machinery. Keep the text explanation complete when images do not load.
