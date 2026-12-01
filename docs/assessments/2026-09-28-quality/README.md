---
title: "jeito refinement: decisions and implementation briefs"
description: "Second-pass assessment, independently challenged and split by the work a maintainer can choose."
created: 2026-09-28
status: focused-live-checks-passed
owns: "Navigation for this dated assessment; existing product contracts remain authoritative"
---

# jeito refinement — second pass

**Start with [implementation results](implementation-results.md).** It records the initial implementation and later correction receipts. This folder is a dated assessment, not the current execution queue. Original proposals, approval boundaries, and defect descriptions may be superseded by later user decisions and package contracts. [The guidance proposal](guidance-proposal.md) now separates implemented corrections from unselected possibilities.

The [implementation plan](implementation-plan.md) and [test replacement strategy](test-strategy.md) describe the selected approach. The dated briefs below preserve the original evidence and alternatives; their defect descriptions are a snapshot from before the repairs. Current package contracts own the implemented behavior.

Three reviewers challenged the assessment from different perspectives. The implementation received further independent review, including request serialization, persistence failure, process descendants, completion delivery and cache identity. The original confirmed defects drove repairs; disproved suspicions were excluded. A subsequent actual-request capture exposed a native Tooltap defect that narrower checks had missed; the September 29 candidate repair and activation are recorded in the results page.

## Assessment briefs

| Brief | Decision or implementation it supports |
|---|---|
| [Draft Lift](draft-lift.md) | Preserve new request content; make recovery effective after payload hooks. |
| [Shell](shell.md) | Own processes and files; handle cancellation and shutdown without crossing sessions. |
| [Tooltap](tooltap.md) | Preserve exclusions when policy is invalid; render errors using Pi's real interface. |
| [Web evidence](web-evidence.md) | Correct source states and expansion; account for rescue; bound retrieval without losing snapshot identity. |
| [Pi integration](pi-integration.md) | Capture real session context; close FFF lifecycle gaps and assess editor composition. |
| [Guidance and output](guidance-and-output.md) | Repair obsolete tool routes and research stopping rules; preserve useful information in compact output. |
| [Installation and publication](installation-and-publication.md) | Offer an available first-use path and keep release obligations proportionate. |
| [README proposal](readme-narrative.md) | Review replacement homepage copy with accurate source authority and a clear route into the suite. |
| [Visuals and retirement](visuals-and-retirement.md) | Correct misleading artwork; improve readability; decide what to archive or remove. |
| [Verification](verification.md) | Inspect the executed evidence, dependency identities, corrected conclusions, and remaining Herdr checks. |

## Implementation and held decisions

The initial approval covered waves 1, 2 and 4, with prompt work held for inspection. Later approvals covered repository guidance refinement, iterative research skills, and Tooltap runtime repair and activation. The user retained the existing startup/deferred tool policy, parked publication, and reserved further root README wording for discussion. The [plan](implementation-plan.md) preserves the original design; package contracts own implemented behavior. Its old blanket hold is not a new approval requirement.

## Scope and confidence

The second-pass assessment preceded implementation. Approved source work is implemented and its focused verification has passed. It changes source, tests and current documentation. The initial source wave did not activate installed runtimes. Later authorized Tooltap activation selected a prepared Pi successor; host defaults were not applied. No Git history was rewritten, and the active Codeweave undertaking remains separate. The ongoing Codeweave/deepfield Rust and coherent-update work remains with its current owner.

Focused checks in a real Herdr sibling pane now cover installed Pi 0.87.1 startup, reload, new-session reset, FFF completion, native tool activation and direct execution, and Shell filtering/recovery. The earlier outside-Herdr conclusion was incorrect: the tool server had dropped the pane environment inherited by Codex. These checks do not establish model interpretation, external provider compatibility, production performance or release readiness. [Verification](verification.md#live-pi-interaction) separates the observed behavior from the remaining work. The original native continuation captures reproduced prefix drift. September 29 SDK and bundled-CLI captures on the repaired Pi 0.99.1 candidate preserved the prefix, deferred declarations, and execution trajectory using synthetic responses. That bounded candidate proof supersedes the original repair backlog; it does not establish adoption by every running session or external-provider compatibility.
