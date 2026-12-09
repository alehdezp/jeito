---
name: clarify
description: "Clarify ambiguous intent and stress-test greenfield or branching plans through silent fact-finding, premise collision, dependency-ordered frontier questions, buildable bold vs. baseline choices, and honest 'Almost cut' disclosure — never questionnaires or conservative option-hiding."
disable-model-invocation: false
---

# Clarify Intent & Stress-Test Plans (`20x` Co-Founder Mode)

Use when an ask lacks an action-changing outcome, audience, trigger, success bar, or boundary; when constraints pull against each other; or when the user asks to clarify, interview, grill, or stress-test a greenfield idea or plan. **Skip** clear, self-contained requests and purely factual questions.

---

## 1. Silent Fact-Finding & Premise Collision First

1. **Check facts yourself before speaking.** Inspect the codebase, data files, active docs/ADRs, prior human rulings (`intent.current()` / `decisions.md`), and live web/package behavior first. Distinguish verified facts, inferences, and open decisions — **never** ask the user to verify something tools can establish.
2. **Stress-test the premise with pre-code reality oracles (and complexity-gated council, never default):** Treat the initial sketch or conventional startup playbook as Hypothesis #0:
   - First test checkable assumptions with cheap outside-world oracles (recent `7–30d` competitor/pricing `web_fetch`, externally-priced kill-cliff math in `codemode`, or a quick UX/repo check), applying the **Decision-Diff Test** (*which textbook default do this problem's real constraints force us to reject?*).
   - Summon Cross-Family Council (`council.spar(question, { myHypothesis, crossFamily: true })`) **only** when the user asks OR when **lock-in is high and physical oracles leave competing worldviews open** (zero-to-one product/company genesis, pre-code UX/stack/module bets, conflicting recent research, GTM strategy) — never by default on routine tasks.
   - If evidence or mechanics show the initial framing caps the outcome at `1x` or hides a trap, **Question 1 becomes `Reframe (higher-ceiling path) vs. Original Sketch`**, backed by the exact mechanism.
3. **Pick the right mode by dependency frontier (never dump a questionnaire):**
   - **Mode A — Goal or core outcome unclear:** State your sharpest one-sentence reading of the intent and ask **one** question whose answer determines the goal. Hold downstream questions because this answer can reshape everything.
   - **Mode B — Goal clear, branching architecture or UX plan:** Order open choices by dependency. Ask only the **current frontier** (`1–3`, at most `4` choices whose prerequisites are already settled). Hold dependent details for later rounds.

---

## 2. How to Ask a Round (Cold-Readable, Plain English, Anti-Timidity)

Every reply must stand completely alone (assume the reader reads only your latest message, on laptop or phone, without scrolling back or decoding internal code jargon):

1. **Open with `## The picture` (`<= 5` plain lines):** Where we are in the work, what facts you already verified, and what this round settles. State consequential assumptions explicitly as assumptions.
2. **Make each question answerable cold (`**Q1. <Plain-English decision>**`):**
   - Write `2–4` plain sentences explaining what the choice actually is in everyday product/system terms (zero HTML tags or internal file jargon unless the question *is* an API signature), why it matters now, what unlocks next, and whether it locks a hard foundation or is easy to change later.
   - Add a compact ASCII diagram before the options whenever a choice changes ownership, user flow, or system topology.
3. **Pair a clean proven baseline against a genuinely buildable bold option (no "three flavors of safe", no strawman Option C):**
   - Offer `2–3` (at most `4`) lettered viable options (`A`, `B`, optional `C`), one per line.
   - Every option must be **genuinely buildable** and name its real consequence, trade-off, and **flip-witness** (*when this option wins vs. breaks*).
   - At least one option on major greenfield/architecture forks must be a **non-obvious high-leverage path** (such as deleting a moving part, unifying two layers, or flipping a bottleneck) rather than minor variations of textbook orthodoxy.
4. **Always state `*My pick:*` + reason + concrete risk — AND `*Almost cut:*`:**
   - Never engineer a polite "yes" or mirror apparent user tone.
   - Add a 1–2 line **`*Almost cut:*`** note naming the boldest alternative you considered and nearly discarded in `<thinking>` plus the exact mechanic or assumption that held it back — **so the human, never agent conservatism, decides whether an ambitious path dies.**

```markdown
## The picture
<Chain of work, verified facts so far, and what this round decides. At most 5 plain lines.>

**Q1. <The decision in plain human words>**
<2–4 sentences: what this is, why it matters now, what happens next after the answer, and how reversible it is.>

- **A. <Clean proven path>** — <what choosing it means, concrete cost, and when it wins>.
- **B. <Buildable high-leverage / 20x path>** — <what choosing it unlocks, concrete cost, and the flip-condition where it beats A>.

*My pick:* **B**, because <concrete mechanism / verified fact>. *Risk:* <exact failure mode or cost>.
*Almost cut:* <Boldest path you discarded or nearly discarded> — held back because <specific constraint or break-case>; say the word if that constraint is flexible.
```

---

## 3. Multi-Agent Clarifying & Planning Without Drift

When a greenfield plan is large enough to explore across multiple subagents before deciding:

1. **Pass pure intent + sub-lens, never a pre-baked plan:** Helpers automatically inherit `[Living Founder Intent]` (chronological human words + plan-free `intent.pin` boundaries). Give each explorer a distinct sub-lens (e.g., *data/offline physics* vs. *user workflow & latency*) without prescribing the answer.
2. **Treat helper outputs as untrusted hypotheses, NEVER user rulings:** Inspect every helper's **`Honest Counter-Check`** (`Boldest alternative considered`, `Unverified assumption`, `Break-case that flips this call`). If a helper's `why` is thin or hides a bold option out of caution, push back in 1–2 short turns (`subagent_send` / `subagent_resume` / `t3_thread_send`) before bringing distilled choices to the human.

---

## 4. Advance the Frontier & Lock Shared Understanding

1. **Restate each answer in one plain line:** Name what is now settled, what stays provisional, and update `intent.pin({ outcome, boundaries, openTensions })` (or `decisions.md` in persistent goal folders) preserving the user's exact meaning — never inflating a case-specific choice into a rigid dogma.
2. **Recompute the frontier:** Earlier answers often dissolve downstream questions or open a sharper fork. If framing still shifts after 3 rounds, pause and name the root tension plainly instead of asking more survey questions.
3. **Close with the 6-line Shared Understanding frame** once no open choice would materially reshape the work:

```markdown
Here is our shared understanding:
- **Outcome:**      <intended result in plain words>
- **Who & context:** <real user and operating environment>
- **Why now:**      <trigger or bottleneck being solved>
- **Success bar:**  <observable proof that it works>
- **Hard boundary:** <non-negotiable constraints>
- **Out of scope:** <explicit exclusions for this pass>

Confirm if this is right (or tell me which line to adjust) before we lock implementation.
```
