<!--
---
title: "guidepin — persistent partner reminders for jeito"
description: "Why jeito appends working reminders, what its goal-management skill owns, and the costs of keeping guidance visible."
tags: [jeito, guidepin, goals, system-prompt, salience]
created: 2026-07-24
updated: "2026-09-23 14Z"
status: pre-release
owns: "guidepin suite delivery, reminder behavior, and goal-skill boundary"
audience: contributor
related: [docs/pi-hooks-and-design.md, skills/goal-management/SKILL.md, THIRD_PARTY_NOTICES.md, ../../config/APPEND_SYSTEM.md]
---
-->

# guidepin

![Guidepin — working reminders for long sessions.](docs/images/v2-banner.svg)

In long sessions, working instructions can recede behind the current exchange. Rewriting the system prompt or an earlier message to bring them back would also change input a provider might reuse. **guidepin appends a reminder instead:** the suite keeps previous messages where they were and puts selected guidance after the new request.

This choice does not add memory. Pi already carries the instructions and conversation history. The reminders aim to restore independent judgment, creative initiative, shared understanding, evidence, and bounded execution—not just compliance with the current plan. Whether that improves adherence has not been established, and recurring messages cost context. guidepin ships with jeito because its wording and cadence serve the [versioned working instructions](../../config/APPEND_SYSTEM.md); it is not a standalone Pi package.

## Keep a reminder where it was inserted

Refreshing guidance has a consequence beyond the new text. Replacing an earlier reminder or temporarily changing the system prompt changes input that the provider may have cached. A reminder intended to help the next action can invalidate reuse of a much larger part of the session.

guidepin appends each reminder as a persistent conversation message after the user's new request. Pi stores and serializes it normally. Later requests retain that same message in the same position; a future reminder adds another message instead of moving or replacing the old one.

![Successive requests retain an earlier reminder in its original position and append another reminder after later work. The repeated guidance increases history length while preserving earlier input. The blocks are schematic, not token counts or cache measurements.](docs/images/intent-and-reminders.svg)

The cost is cumulative: old reminders remain in context even if the provider reuses cached processing. A larger refresh can add up to 1,200 estimated tokens alongside the regular reminder; that estimate covers the refresh only. Persistent delivery preserves an opportunity for reuse, not a guaranteed hit or lower bill. The [delivery design](docs/pi-hooks-and-design.md) explains the alternatives and the prefix checks that distinguish this approach from a temporary prompt rewrite.

## Separate reminder delivery from maintaining the task

The package also supplies the [`goal-management` skill](skills/goal-management/SKILL.md). It helps the agent and user develop shared understanding across research, documentation, planning, exploration, and implementation. The agent contributes an independent assessment and better alternatives without converting a proposal into authority. Shape Up supports proportional shaping; it is not a mandatory delivery procedure. Persistent work keeps parent intent and the current authorized undertaking in `goal.md`, unresolved outcomes, questions, and material proposals in `work.md`, and consequential choices with their reasons in `decisions.md`.

This record serves a different purpose from a transcript. It should let you or a later agent see which decisions still govern the work without reconstructing approval from everything discussed. Pi already supports ordinary notes; the skill provides [templates](skills/goal-management/templates/goal.md) and a convention focused on current intent, plus a Python [scaffolder](skills/goal-management/scripts/create_goal.py) that refuses to overwrite an existing goal. It is a use of [structured notes outside the conversation](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents), not automatic memory synchronization.

Alignment is required, but file updates are conditional: preserve changed understanding when the existing account would materially misdirect continuation. A local correction or reminder does not itself require maintenance. A short task may need no goal folder. The hooks neither read nor write these records, and stale files never override current user instructions. The suite loads both the skill and reminder hook; the versioned working instructions own the baseline intent contract.

## Delivery and visibility

With the suite active, the hook supplies an input reminder emphasizing independent contribution and shared direction, plus a periodic reminder emphasizing long-horizon reassessment, accumulated assumptions, scope drift, and evidence. Both are explicitly authored in `append-salience.ts`; they no longer extract host APPEND sections or depend on that file being readable. Steering skips the input reminder but can still receive a due periodic reminder. Refresh eligibility is 50k, 100k, 150k… context tokens, delivered at the next eligible agent-run start—not injected into an uninterrupted tool loop. Timing, legacy-marker migration, branch tracking, and compaction behavior belong to the [delivery design](docs/pi-hooks-and-design.md); the [working instructions](../../config/APPEND_SYSTEM.md#1-frame-the-task-before-acting) own the baseline intent contract.

Reminder text is sent to the model but hidden from ordinary conversation display. The visible `⟡ Partner lens` and `⟡ Partner refresh` labels mark insertion; they are not the reminder text. The two roles complement each other rather than alternate randomly. Neither reminder requests reading or updating goal files, grants authority, or requires restarting completed work. Delivery tests establish placement and persistence, not independent judgment or improved outcomes.

## Install with jeito

guidepin has no standalone Pi resources. Its manifest deliberately declares empty extension and skill lists; the [aggregate manifest](../../package.json) registers the hook and discovers `goal-management`. Install the complete suite from a prepared checkout using the [installation guide](../../docs/getting-started.md#install-the-complete-suite-from-an-editable-checkout). A bare clone cannot yet prepare codeweave-pi's Core payload, so this is not a turnkey first-run path. Pi `>=0.87.1` and Node.js `>=22.19.0` are required by the aggregate; Python 3 is needed only for goal scaffolding. npm preparation must succeed before `pi install "$PWD"`; restart Pi afterward. Do not register guidepin separately. The repository does not automatically apply its versioned APPEND instructions to your host; `/skill:jeito-setup` previews host-owned defaults before applying them.

## Privacy and checks

`GUIDEPIN_DEBUG=<path>` writes the newly inserted reminder text only, not user input, host APPEND, or final provider requests. Keep diagnostics outside version control.

```bash
npm run test --workspace @alehdezp/guidepin
npm run test:cache-prefix # from the checkout root: tooltap + Pi serializer integration
```

The workspace tests cover reminder assembly, unchanged user/system input, preservation of earlier request content, refresh timing and scaffold refusal/failure paths. The root integration tests cover Pi's storage of messages and conversion to the Responses API format with fixed instructions, plus separate tooltap runtime checks. These checks cover delivery and integration, not universal provider compatibility.

The token estimation and post-compaction accounting adapt MIT-licensed `pi-blackhole` 0.3.9 work; see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
