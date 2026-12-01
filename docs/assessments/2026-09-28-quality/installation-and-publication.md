# Make installation and publication describe the same product

> **Historical assessment.** Findings and proposals below describe the inspected snapshot, not the current backlog. Read [implementation results](implementation-results.md) for later repairs and bounded proof, and [guidance status](guidance-proposal.md) for implemented corrections and separate choices. Existing package contracts own current behavior.

This is an implementation brief, assessed on 2026-09-28. It proposes changes to existing documentation and release preparation; it does not authorize installation, host configuration, publication or history rewriting. See [shared verification](verification.md) for evidence rules and [product decisions](decisions.md) for broader alternatives.

## Intended result

A visitor should be able to identify an available installation route, prepare it successfully, and recognize its first useful result. A contributor should see the development requirements for the workspace being changed. A publisher should know which promises are established for the selected candidate. These are different decisions and should remain short, separate routes.

Keep the present owners: [Getting Started](../../../docs/getting-started.md) owns installation, [CONTRIBUTING](../../../CONTRIBUTING.md) owns contributor preparation, and [Publication Readiness](../../../docs/publication-readiness.md) owns unresolved distribution decisions. Codeweave's setup and active delivery work already own its prepared runtime. Reconcile changes to Getting Started with that owner instead of introducing another installer or delivery plan.

## Lead with the available route

Getting Started currently leads with a placeholder immutable Git command, followed by an aggregate checkout command explicitly described as incomplete. Its existing Websift example is the practical selected-extension route. Move that route before commands which require an unpublished ref or prepared aggregate payload. Describe acquisition separately: the local assessment does not establish anonymous access to a public candidate, so do not invent a release tag or imply that the SSH clone proves public availability.

From an existing checkout, the copyable preparation and registration sequence should be:

```bash
cd /absolute/path/to/jeito &&
npm install --omit=dev \
  --workspace @alehdezp/websift \
  --include-workspace-root=false &&
pi install "$PWD/extensions/websift"
```

The chain stops after failed preparation. Keep the checkout at the registered path, restart Pi, and run `/web-doctor`. That command establishes local readiness; it does not prove provider availability. Link directly to [Websift installation and first use](../../../extensions/websift/README.md#installation-and-first-use) for credentials, optional executables and possible charges. Its first useful retrieval should leave a retained source path and an inspectable passage. Do not describe every retrieval as credential-free or treat a healthy doctor result as a successful external request.

Offer other extensions through their own exact workspace instructions. Guidepin remains suite-only. Do not register a standalone extension beside an aggregate which already includes it. Host-owned APPEND and tool-routing defaults stay in the existing setup flow.

## Make command safety consistent

The generic and aggregate installation blocks currently put npm preparation and Pi registration on separate executable lines. Use `&&` wherever one copyable sequence contains both operations. Separate blocks with an explicit success condition are already understandable instructions; combining them is a usability improvement, not evidence that every such page is broken.

CONTRIBUTING currently starts with root `npm install`, although the installation guide warns that root preparation needs the complete Codeweave artifact. Lead contributor preparation with the selected workspace, including its development dependencies. Preserve an aggregate route for work that actually changes the aggregate. Scope runtime requirements to that route: Codeweave's Node restriction must not silently become a new compatibility claim about every standalone package.

Reuse [the installation contract](../../../tests/pi-installation-contract.test.mjs) for the failure boundary. A small fixture should prove that failed npm preparation prevents registration in the final documented sequence. There is no need for a general Markdown execution framework.

## Distinguish four delivery states

| State | Claim the documentation can make | Evidence still needed for a stronger claim |
| --- | --- | --- |
| Source presentation | The reviewed source is available for inspection. | Actual public ref and reachable-content review. |
| Editable checkout experiment | The named workspace can be prepared and locally registered. | A representative tool interaction on the selected candidate. |
| Prepared private package | The identified artifact passed its recorded private installation/runtime checks. | Acquisition of the advertised public artifact or ref. |
| Supported distribution | The advertised route works within its stated runtime/platform scope. | Candidate-specific install, update, rollback and removal evidence. |

Reconcile the publication register against current evidence. Its Graphify-optional statement is stale. Its assertion that empty-cache model acquisition remains wholly unproved is also stale: the retained September 25 isolated receipt records one successful acquisition, actual embedding/reranking, offline verification and cleanup. That bounded private result does not establish public supply or authorize another download campaign. Let the existing Codeweave owner update the public claim without reopening completed implementation work.

Record a tested candidate identity and the limits of each receipt. Local loose/packed Git storage cannot predict the bytes transferred by a future public clone. A missing CI workflow means candidate checks are less visible; it does not invalidate checks already executed. Add a small reproducible lane only when it serves the selected delivery route, using existing scripts.

## Keep release obligations proportional

The repository selects MIT notices and Git distribution; `private: true` intentionally prevents npm publication. Preserve third-party notices. Do not change that field to make the project look released. Tooltap's npm archive currently omits README assets and its configuration template, but that deserves implementation only if an npm-selected archive becomes a real deliverable.

The owner has deferred a private reporting channel for the source presentation. Do not invent a contact or make a code of conduct, support file and changelog a single mandatory gate. Create each when its actual promise exists. Curating the public tree and checking intended ancestry matter; rewriting development history for appearance does not.

## Keep recommendations conditional

[The recommendation list](../../../docs/recommendations.md), line 34, promises cache savings “on every session” and calls the integration low-risk. Replace the universal claim with the intended mechanism, applicable conditions, and unresolved compatibility or cost limits. This is a wording repair, not a reason to replace or reinstall third-party packages. If the actual recommendation changes, check its current primary source and keep installation independent of the suite.

## Acceptance

The first executable route has exact package names, stated prerequisites and a visible next action. A failed preparation cannot reach registration. A contributor can prepare one changed workspace. Every open publication item changes a real delivery decision and names its closure evidence. Historical receipts retain their dates and limits. The README, installation guide and candidate status agree, without presenting private acquisition proof as public distribution.
