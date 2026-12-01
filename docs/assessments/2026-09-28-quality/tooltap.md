---
title: "Tooltap: trustworthy policy, status and supported routes"
description: "Focused implementation brief for Tooltap configuration failures, real Pi rendering, compatibility proof and measured simplification."
created: 2026-09-28
status: proposed
audience: contributor
owns: "Assessment proposal only; Tooltap's current contract remains authoritative"
---

# Tooltap: trustworthy policy, status and supported routes

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

Keep the single `tools` control. Make invalid configuration visible and failed calls look failed, then narrow release promises to execution routes that have actually been proved. A user should not lose exclusions because a YAML file becomes invalid, or see a success check as the only visible summary of a failed command.

The strongest existing work deserves preservation: exact permission rules, source-owned tool descriptions, conservative session restoration and model epochs. The [route contract](../../../extensions/tooltap/docs/contract.md#model-epochs-and-route-ownership) remains authoritative. Gateway-late enablement within an epoch must keep serialized provider `tools[]` byte-identical and the target schema absent, while actual execution succeeds through the wrapper. A genuine model change may rebase eligible enabled tools into the new ordinary baseline. Neither a renderer fix nor compatibility convenience may weaken those rules.

This is an implementation proposal. [Verification](verification.md) records shared evidence limits; [decisions](decisions.md) owns choices about public route support and retirement.

## Preserve policy when configuration cannot be read

[Configuration loading](../../../extensions/tooltap/extensions/index.ts#L508) parses a present YAML file. [The catch/default path](../../../extensions/tooltap/extensions/index.ts#L610) discards the error and constructs empty excluded, hidden and no-discover sets. A scalar YAML root also becomes an empty object. The first-pass isolated fixture showed an excluded tool becoming eligible after a syntax error; current source still explains that result. This is a policy reliability defect, without implying that Tooltap is a host security sandbox.

Separate an absent optional configuration from present but unreadable or malformed policy. Preserve the path and concise parse diagnostic. While the policy is invalid, retain the control/status surface needed to explain the problem and refuse activation that would require interpreting the missing policy. Validate exclusion and related policy fields so a wrong type cannot silently become an empty list. Do not automatically turn every harmless unsupported routing hint into a global lockout.

Acceptance should cover a valid exclusion, invalid YAML, a scalar root, an invalid exclusion-field type and an absent configuration. The excluded target must stay unavailable when the present policy cannot be interpreted; absence must retain the documented default. Include startup defaults and restored permissions: `session_start` restores state and refreshes active tools before an ordinary enable request. Refusing new activation alone leaves that path uncovered. Invalid-policy state must reach every affected activation/publication path, with an explicit rule for retaining a known valid policy or refusing an unproved one. Fixing the fixture and restarting must restore normal behavior. No host configuration should be rewritten automatically.

## Render the error channel that Pi actually supplies

[The gateway renderer](../../../extensions/tooltap/extensions/index.ts#L390) selects a success marker whenever `details.executedTool` exists. A fresh execution of the unchanged renderer with Pi's actual interactive argument shape produced a `target failed` body and a success check footer:

```ts
renderToolsResult(
  { content: [{ type: "text", text: "target failed" }],
    details: { executedTool: "target" } },
  { expanded: false, isPartial: false },
  theme,
  { isError: true, state: {} },
);
```

The distinction matters: inspected Pi 0.87.1 passes `content` and `details` in the first argument and supplies `isError` through render context. HTML export also supplies an error field on the result. Merely adding `result.isError` to the existing branch can leave interactive failures incorrectly marked successful.

Derive the visible outcome from the supported host error channel and wrapper activation details. Preserve the target identity and short failure evidence in every density. Cover a successful target, a failed target, a thrown control error and mixed activation outcomes using the real argument shapes. Run the shared UI contract and focused Tooltap renderer checks, then confirm one failure through a Herdr session.

Preserve Pi's attachment handling. In both inspected versions, the host renders image content after the custom result renderer when terminal capability and image settings permit it. A text-only card is insufficient evidence that gateway wrapping hides images. Resource-only output may deserve a better summary, but requires a separate observed example before designing an attachment abstraction or delegating target renderers.

## Bound compatibility work to supported routes

[Direct activation](../../../extensions/tooltap/extensions/index.ts#L1235) records permission before calling `setDispatchTools`. An injected rejection therefore leaves permission recorded. This affects a configured direct route with its additive runtime APIs. [Route selection](../../../extensions/tooltap/extensions/index.ts#L837) defaults to gateway, and the native branch already attempts activation before publishing permission.

If direct remains supported, submit the candidate dispatch set before committing permission. Validate rejection and retry with unchanged dispatch and permission state. Be precise about persistence failure: [the two entry writes](../../../extensions/tooltap/extensions/index.ts#L1146) are not automatically an atomic durable transaction, and reordering one call does not make them one. Define a modest recovery contract rather than building transaction machinery across undocumented host behavior.

The former compatibility patch (`extensions/tooltap/patches/ensure-pi-registered-tool-api.mjs`, retired in V5) validated candidates and creates backups, then replaces files sequentially. A later write failure can leave a partial update. Stage a complete successor through the existing setup owner and retain rollback. [Startup advice](../../../extensions/tooltap/extensions/index.ts#L955) should direct the operator to that workflow instead of presenting a bare patch command as a complete repair procedure.

Choose one release runtime tuple and prove loaded execution, declaration stability and same-epoch restoration together. Expand coverage when claiming additional routes or runtime support. Repository dependencies currently resolve Pi 0.84.3 while the global CLI is 0.87.1; passing the former's fixtures cannot certify the latter's loaded behavior.

## Keep performance choices separate from fixes

[Provider observation](../../../extensions/tooltap/extensions/index.ts#L998) audits the same payload twice and retains a complete clone on each request. [Input stripping](../../../extensions/tooltap/extensions/index.ts#L969) removes Responses `input` but leaves Chat Completions `messages`. Those are concrete optimization candidates. The previous artificial-payload timing does not establish unacceptable user latency.

Remove duplicate audit work first and measure representative text/image payloads and retained memory. `/stow-dump-context` deliberately promises the latest observed request, so retrospective capture has a purpose. `logPayloads:false` disables optional logging; it does not currently promise zero in-memory observation. Making capture opt-in would change the dump command's contract and should be an explicit product choice. Preserve precise stage boundaries: an observed snapshot is not necessarily the final request after later handlers.

## Prepare a coherent distribution

[The package allowlist](../../../extensions/tooltap/package.json#L41) omits the template and SVGs linked by the README while including tests and historical documents. The supported private local-checkout path still has those files, so this is a publication task rather than proof of broken checkout installation. If the chosen deliverable uses this npm allowlist, include current operator resources, omit unnecessary consumer payload deliberately, and check links after extraction. Git checkout delivery alone does not justify optimizing an unused npm archive.

Large source files alone do not justify a refactor phase. Extract policy decoding, status derivation or activation sequencing when a focused fix benefits from that boundary. Keep the entrypoint and public controls stable; preserve useful historical compatibility until a migration decision establishes its retirement conditions.
