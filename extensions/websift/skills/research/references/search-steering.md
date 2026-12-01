# Search steering

Use this when retrieval returns adjacent results, repeats known noise, or leaves a consequential question unresolved. [Research](../SKILL.md) owns the loop and stopping rule.

## Start from the discriminator

Name the behavior that separates a qualifying result from an attractive neighbor. Keep hard requirements distinct from preferences and signals.

For an offline tool with exact source locators, “best documentation search” is weak. “offline documentation search source line references” probes the required mechanism. Add a source constraint if you have a reason to expect evidence there.

Do not put every requirement into every query. Some requirements are easier to verify in a candidate's source than to discover through search wording. Excessive constraints can hide the answer.

## Update after results

| Observed result | Useful next choice |
|---|---|
| Exact primary URL | Read it; stop broad discovery for that question. |
| Relevant source, missing passage | Change `query_terms`, inspect headings, or read broader cached context. |
| Repeated off-target mechanism | Add a positive discriminator or exclude the observed bait if it cannot hide useful candidates. |
| Terminology mismatch | Generalize to learn the field term, then specialize on the requirement. |
| Marketing/aggregation dominates | Look for source, implementation, release notes, or the cited original artifact. |
| Recent launch repetition | Seek independent use or failure evidence if adoption matters. |
| Contradictory primaries | Read both and compare versions, conditions, provenance, and exact assertions. |
| Successful zero results | Diagnose vocabulary, time bounds, indexing, and constraints; do not infer which cause applies without evidence. |
| Failed or inaccessible operation | Preserve the diagnostic; this is not a negative search result. |
| Same known evidence | Close the branch unless a different source or method could resolve a material gap. |

An altered adjective is not a useful mutation. Change a dimension that affects what can be retrieved: mechanism, identity, source class, vocabulary, date/version, or method.

## Follow branches with a reason

A result can open a new question:

- A reference names a predecessor: does it meet the missing requirement?
- An issue describes a failure: does it affect the selected version and conditions?
- A benchmark claims improvement: is the baseline relevant and the metric decisive?
- A package points to source: is the shipped mechanism the one described?
- A post names a technique: can the primary artifact establish it?

Prioritize branches by their ability to change the answer. Close irrelevant links; defer promising but nonessential questions with a revisit condition. Do not traverse every citation.

## Choose the evidence surface

Use known docs/source directly when available. Repository or registry queries can discover and establish package identity, version, release, or recorded metrics; they cannot by themselves prove implementation quality or active adoption.

Use code search for an implementation signature, semantic discovery for unfamiliar vocabulary, and social search for first-hand experience. Read the live schema or primary API contract before constructing unfamiliar filters. Do not invent endpoint syntax from an example.

Competitor comparisons, catalogs, curated lists, and forum endorsements can reveal names. They are neither an exhaustive set nor independent validation of the named candidates.

## Triage candidates

- **Qualifies:** required capabilities have applicable evidence; compare remaining decision dimensions.
- **Unverified fit:** no known hard failure, but proof remains; read the source that could resolve it.
- **Discovery only:** useful terminology or references; do not present it as a qualifying result.
- **Rejected:** a hard requirement fails; preserve the consequential reason.
- **Duplicate:** already assessed; avoid rereading without changed evidence.

A near miss may inform a later constraint discussion but cannot silently fill an exact-fit slot. Novelty and popularity cannot rescue failed fit; lack of popularity alone does not disprove the mechanism.

Keep useful rejection memory compact: candidate, failed requirement, what retrieval taught, and a next discriminator if another action is justified. Do not log every irrelevant row or force a new query after every rejection.

## Worked pivots

**Hosted products dominate an offline question.** Add an offline/local mechanism discriminator; inspect installation and execution requirements. Do not exclude every famous brand preemptively.

**A recent exact-fit artifact has little adoption.** Verify the mechanism first. Seek independent use only if reliability/adoption affects the recommendation. Describe experimental status without turning low stars into an automatic rejection.

**Official docs conflict with local behavior.** Bind both to versions and conditions; read the pinned source or changelog. Do not average them or assume the newer page governs the project.

**An empty search used the default month filter.** If relevant evidence may be historical or undated, try `freshness: "all"`. That tests a retrieval hypothesis; it does not prove the first search missed evidence because of age.

Stop according to the unresolved questions and source coverage in [Research](../SKILL.md#close-honestly), not the number of lanes, queries, or recorded mutations.
