# Founder's Day-to-Day Operating & Co-Improvisation Guide (`jeito` v5)

How `jeito` tackles **genuinely unseen problems** (where training data has no answer), how universal thinking separates cleanly from on-demand domain skills, what happens **automatically** so you never have to say *"go slow"* or play bug-detective against confident hallucinations, and when to pull semi-automatic levers.

---

## 1. What "Greenfield" Actually Means in `jeito` (And Why You Don't Have to Pace-Babysit It)

In `jeito`, **greenfield is not "starting a company or product from scratch"** (that is just one case). **Greenfield means any unseen territory outside model training data** where memorized patterns fail and real human-style improvisation against reality is required:
- Evaluating or adopting a **brand-new library, SDK, or tool** properly inside an existing repo and proving *why* it fits (or breaks);
- Designing a **complex, never-seen-in-the-wild feature or UX interaction** that breaks how users normally experience an app;
- Running an **original study, experiment, or SEO/research investigation** where no blog post holds the answer;
- **De-bloating and reshaping** an outgrown codebase or **structuring system instructions/rooms** so agents navigate cleanly;
- **Compiling an authentic human writing voice or autonomous skill** from real samples.

### Three Things `jeito` Now Owns Automatically (So You Don't Have To)
1. **Automatic Uncertainty Braking (No Need to Say *"Let's Go Slow"*):** On familiar, well-specified tasks, `jeito` executes fast. The moment it hits **unseen / untrained ground**, it is instructed to automatically brake big architectural lock-in and run a **tiny reality contact-probe first** (executing the unfamiliar library in `codemode`, clicking a 60-second state prototype in `@lab` + `ego-browser`, pulling dated primary data, or walking a cold agent's file path) before pouring concrete.
2. **Zero-Bluff Epistemic Honesty (No Confident Lies You Have to Catch):** Models naturally borrow a nearest-neighbor analogy from training data and state it like proven fact. `jeito` enforces a strict split between **what reality actually demonstrated** and **what is currently an unprobed inference/improvisation** — and must **volunteer the weakest link in its own proposal upfront** instead of hiding ragged edges behind smooth prose.
3. **Domain-Neutral Core + On-Demand Shelf Skills (`0` Cross-Domain Pollution):** Always-loaded `SYSTEM.md` / `APPEND_SYSTEM.md` contains **zero** startup/marketing/SaaS bias. Domain skills load **only** when that specific job is active:
   - **`$clarify`** — Ambiguous/branching problem -> silent fact-check + `1–3` frontier choices + `*Almost cut:*` bold option.
   - **`$architecture-deepen`** — Optimizing & de-bloating codebases (overcoming LLM fear of deleting wrappers, flags, and dead layers).
   - **`$icm-architect`** — Restructuring `AGENTS.md` and folder "rooms" (`<60`-line router, `2K–8K` tokens/step) + Cold Agent Walk Test.
   - **`$humanizer`** (+ `$match-user-voice`) — Stripping structural AI prose tells and grounding writing skills in real human samples.
   - **`$research` / `$mini-research`** (+ `openseo` MCP) — Dated primary-source & SERP/AI-visibility research with precondition transfer checks.
   - **`$product-genesis` / `$founder-gtm`** — Opt-in shelf skills strictly for when you *are* shaping a new product/company or GTM copy.

---

## 2. How to Prompt Naturally Across Any Unseen or Subtractive Problem

Because self-pacing and anti-bluffing are built in, **you do not need long defensive prompts or tool names**. State **what you're trying to achieve, why standard approaches feel wrong or insufficient, and any hard boundaries**:

- **Adopting a New Library / Tool or Inventing a Never-Seen Feature:**
  > *"We want to explore [new library / novel feature behavior] inside [repo/area] so users experience [outcome]. Nobody does it quite like this — test how the real library/state behaves on the trickiest edge cases before we lock a design, and show me the real options and weak spots."*
- **Original Study, Experiment, or SEO/Research Investigation:**
  > *"I want to investigate [question / study / SEO wedge]. Don't give me textbook consensus — pull real primary data/SERPs from the last 30 days, test where my initial hunch breaks, and separate what's proven from what's still an open hypothesis."*
- **De-Bloating & Optimizing an Existing Codebase (Overcoming Agent Reluctance to Delete):**
  > *"Clean up and de-bloat `[path/subsystem]` (`$architecture-deepen`). Keeping dead compatibility shims or doing a timid 10-line trim is failure — prove what callers actually use (`refs`), lock real behavior with tests, and delete redundant layers/flags decisively."*
- **Fixing System Instructions & Agent Room Navigation:**
  > *"Agents read too many wrong files or miss rules in `[repo/folder]`. Use `$icm-architect`: trace what a cold agent currently reads on 3 real tasks, restructure into a `<60`-line root router + clean single-purpose rooms, and prove it with a cold walk test."*
- **Compiling a Human-Voice Guideline or Autonomous Skill:**
  > *"Let's compile a reusable skill for `[posts / writing / workflow]` matching these real human samples: `[paths]`. Extract concrete rhythm, opening, and banned-AI-tell rules (`$humanizer`), then test the skill on a cold zero-context subagent and compare side-by-side against the samples until it genuinely sounds human."*

### Optional Semi-Automatic Pushes (Only When You Want to Shift Gears Explicitly)
- **`"Grill me on the load-bearing forks"`** -> Runs `$clarify` (`1–3` sharp frontier decisions + `*Almost cut:*`).
- **`"Bring the cross-family council (Neon + Opus)"`** -> Collides `Gemini 4 Neon` and `Claude Opus 5.5` against each other (different model families hallucinate *different* analogies, so they expose each other's blind spots fast on truly novel problems).

---

## 3. Fast Spotter's Table — 5 Tells of Drift & 1-Line Resets

| If You Ever Notice... | What Happened Underneath | 1-Line Reset |
|---|---|---|
| **Smooth certainty on something novel without a live probe** | Borrowed a nearest-neighbor training analogy and spoke it as fact. | *"Which part of that did you actually execute/verify live vs. infer by analogy? Probe the unverified piece right now."* |
| **Noun-swappable rationale** (swap your topic and 80% of the `WHY` still reads the same) | Fell back to an average training template instead of your problem's physics. | *"Which standard assumption does OUR specific case break, and what did you almost cut in `<thinking>`?"* |
| **Timid cosmetic cleanup on a de-bloating ask** | Additive AI caution afraid to delete wrappers/flags. | *"Lock the outer behavioral test, prove reachability via `refs`, and delete the redundant layer completely."* |
| **Polite `"You're right, switching!"` without new facts** | Weighed your tone instead of raw mechanics. | *"Ignore my tone — hold any point backed by real evidence or failure risk, and tell me what breaks if we do it my way."* |
| **AI prose cadence** (`"Not X, but Y"`, 1-line dramatic closers, em-dash/bold-list spam) | Token-averaging prose instead of specific human rhythm. | *"Run `$humanizer` against real human samples and test on a cold subagent until every staging tell is gone."* |
