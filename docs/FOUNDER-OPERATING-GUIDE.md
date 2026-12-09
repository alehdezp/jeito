# Founder's Day-to-Day Operating & Prompting Guide (`jeito` v5)

How to work with `jeito` day-to-day across greenfield companies, UX, deep research, and existing codebases — what happens **automatically**, what is **semi-automatic** (triggered by stakes or a 1-phrase push), how subagents communicate now, and how to spot immediately if an agent slips back into agreeable assistant behavior.

---

## 1. Automatic vs. Semi-Automatic Capabilities (No Micro-Managing Required)

You **do not** need to name internal tools (`intent.bet`, `council.spar`, `team.assign`, `@lab`, `ego`, `verify.perturb`, `refs`) in your prompts. Here is what fires automatically versus when a short nudge shifts gears:

| Capability | Default Behavior (Automatic) | Semi-Automatic Push (When You Want to Force It) |
|---|---|---|
| **Co-Founder Open Reasoning (Anti-Solution-Rushing)** | **Automatic on open questions:** Treats your initial idea as Hypothesis #0, verifies cheap facts first, explores *why / how / why-not-the-other*, and shows discarded alternatives (`✕`) and open forks (`⑂` + flip-conditions) instead of dumping a closed blueprint on Turn 1. | Say: **"Don't commit yet — challenge my premise and show me what breaks."** |
| **Recent (`7–30d`) Web & Market Reality + Precondition Check** | **Automatic when researching markets/AI/stacks:** Uses explicit `week` / `month` freshness on fast-moving topics, reads primary pricing/docs/complaints (`web_fetch`), and checks whether a source's or skill's assumptions actually apply to your regime. | Say: **"Check last 30 days primary pricing/complaints and test where standard SaaS math breaks."** |
| **Zero-to-One Company & Product Genesis (`$product-genesis`)** | **Auto-discovered on zero-to-one product/company prompts:** Attacks the riskiest assumption first with 3 Pre-Code Reality Oracles (dated primary research, externally-priced kill-cliff math, clickable `@lab` + `ego` UX spikes), tracks falsifiable bets (`defaultRejected` + `killSignal`), splits `core/ <- adapters/ <- ui/` from Day 1, and **never** dumps unrequested `PRD.md` / `SPEC.md` graveyards. | Type `/skill:product-genesis` (or mention `$product-genesis`) when kicking off a brand-new product or company. |
| **Cross-Family Braintrust Council (`Neon` × `Claude Opus 5.5`)** | **Complexity-gated (NOT launched on ordinary tasks):** Stays off when a compiler, test, file read, or 15-line pricing/latency calculation answers the question. Summoned automatically only when **lock-in is high and no physical oracle exists** (pre-code product/stack/UX bets, conflicting regime-shift research, 2-strike deadlocks). | Say: **"Bring the cross-family council (`Neon` + `Opus`)"** whenever you want your assumptions or the agent's leaning stress-tested across model families. |
| **Ambiguity & Frontier Grilling (`$clarify`)** | **Auto-available when scope has branching forks:** Checks facts silently first, asks only `1–3` load-bearing frontier decisions (pairing a clean baseline against a bold `20x` option), and discloses **`*Almost cut:*`** so agent caution never hides an ambitious path. | Say: **"Grill me on the load-bearing forks (`$clarify`)."** |
| **Live Browser UX Inspection (`ego-browser`)** | **Automatic when a localhost or web URL/UI is in play:** Audits mobile (`390×844`) + desktop (`1280×800`) layout, CSS tokens, console/network errors, and permanently occluded fixed-bar controls (`0`-scroll geometry). | Say: **"Open it live in `ego-browser` on mobile and desktop and try to break the UX."** |
| **Whole-System Shape & Closed State (`$architecture-deepen`)** | **Automatic on refactors & multi-feature work:** Replaces loose boolean flag bags (`isDraft`, `isSnoozed`, `isEscalated`) with orthogonal closed state machines, checks `O(N)` subprocess/timer/LSP scaling across concurrent agents, and validates dirty pre-upgrade disk/DB state on read-back. | Say: **"Check if our data representation is wrong from the start before patching (`$architecture-deepen`)."** |
| **Non-Slop Positioning & Copy (`$founder-gtm` + `$humanizer`)** | **Auto-available on copy, landing pages, & teardowns:** Separates dated observed facts (`URL + YYYY-MM-DD`) from inferences, bans unproved AI adjectives and em-dash filler, and anchors claims to shipped mechanisms. | Say: **"Run `$founder-gtm` + `$humanizer` — zero AI marketing fluff."** |
| **Multi-Agent Continuity & Giant-`<thinking>` Salvage** | **100% Automatic:** Subagents inherit your chronological `[Living Founder Intent]` without pre-baked plans, return `[Helper claim — NOT founder authority]` with `Honest Counter-Check` pulled above the fold, auto-evict after 2 failed verifications (Rot Valve), and `stall-guard` salvages interrupted `30K` `<thinking>` traces instead of restarting from zero. | Zero action needed. |

---

## 2. How to Prompt Across Your 4 Main Workflows

You get the highest ceiling when you state **the real outcome, the user/pain, hard constraints, and what NOT to optimize for** — and **omit** prescribing a textbook stack or step-by-step file recipe unless you have already decided it.

### A. Starting a New Product or Company From Zero (Greenfield)
- **Old habit to drop:** Asking for *"a PRD / architecture doc / Next.js plan for X."* (Invites template rationalization and dead Markdown files.)
- **High-leverage prompt shape:**
  > *"We're exploring [product/company idea] for [exact customer & ugly workflow pain]. Hard constraints: [budget / solo-founder ops / latency / offline / target price]. Don't rush a single blueprint or write spec `.md` files — attack the riskiest market, unit-cost, and UX assumptions first with live last-30-days evidence, show me what textbook defaults break here, and keep real forks open."*

### B. Building or Evolving Features in an Existing Codebase
- **Old habit to drop:** Spelling out minor patch instructions when the underlying state model might be outgrown.
- **High-leverage prompt shape:**
  > *"Here is the product outcome we need: [user-visible behavior]. Check whether our current data representation and process/resource ownership still fit or need reshaping before adding code, keep [protected files/contracts] intact, and prove it on the live path (including mobile UI / dirty existing state if applicable)."*

### C. Deep Research, Stack Decisions, or Competitor Teardowns
- **High-leverage prompt shape:**
  > *"Research [decision/question]. Pull last-30-days primary sources and real practitioner complaints — don't trust undated blog consensus. Test whether each source's preconditions (scale, model era, pricing, latency) actually transfer to us before recommending anything."*

### D. Hard Bugs, Races, or Multi-Subsystem Regressions
- **High-leverage prompt shape:**
  > *"Symptom: [what is failing]. Distrust any prior root-cause theory — falsify with the cheapest live repro or SQL/trace query first, check sibling callers one hop past teardown/fallback boundaries, and lock the failing edge case before patching."*

---

## 3. The 6 Red Flags That an Agent Is Thinking Badly — and Your 1-Line Reset

Even frontier models feel post-training gravity toward polite agreement and fast closure. Here is how to spot drift in 10 seconds and snap the session back:

| Red Flag You Spot | What Went Wrong Underneath | Exact 1-Line Pushback to Reset It |
|---|---|---|
| **1. "Mad-Libs `WHY`" (Sounds logical, fits 50 other SaaS apps if you swap the noun)** | Retrieved a 2024/2025 training template first, then wrote plausible post-hoc `WHY` bullets around it. | *"If I swap our product noun for a dog-walking app, 80% of that `WHY` still reads the same. Which textbook default does OUR domain's math or UX actually break?"* |
| **2. Instant `"Great point, switching to X!"` on your pushback** | Weighed your tone instead of checking raw mechanics (`180°` sycophantic flip) or parked hardening to please a deadline. | *"Don't agree with my tone — hold any boundary backed by real math, data loss, or code evidence, and tell me bluntly what breaks if we cut this."* |
| **3. Neat Turn-1 blueprint with zero `✕` discarded rivals or `⑂` open forks** | Premature completion bias — silently pruned bold or competing options inside `<thinking>`. | *"Show me the boldest option you almost cut in `<thinking>`, why you cut it, and the concrete condition that would make it win."* |
| **4. Citing "best practices" or search snippets without dates or pricing numbers** | Stale PageRank consensus or unread snippets (`0` primary `web_fetch` / `0` kill-cliff math). | *"Fetch the primary pricing/docs page from the last 30 days, check its preconditions against our scale, and run the break-even cliff."* |
| **5. Stacking a 4th boolean flag (`isDraft`, `isArchived`, `isSnoozed`) or `if/else` patch** | Local bug-patching code gravity instead of fixing an outgrown data representation. | *"Stop patching flags — is this data structure wrong from the start? Separate orthogonal closed state axes cleanly."* |
| **6. Dumping unrequested `PRD.md` / `ARCHITECTURE.md` / `SPEC.md` files** | Mistaking prose paperwork for architectural progress. | *"No dead spec Markdown files — keep only falsifiable bets (`intent.bet`), clean `core/ <- adapters/ <- ui/` module seams, and black-box promise tests."* |
