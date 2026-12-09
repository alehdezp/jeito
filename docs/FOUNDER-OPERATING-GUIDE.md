# Founder's Day-to-Day Operating & Prompting Guide (`jeito` v5)

How `jeito` separates **universal open-ended thinking** from **on-demand domain skills**, how to get agents to tackle *any* novel or subtractive problem slowly and creatively without rushing AI-average templates, what runs automatically versus semi-automatically, and how to spot bad/agreeable thinking in one turn.

---

## 1. Two-Layer Architecture: Universal Thinking Core vs. On-Demand Shelf Skills

The always-loaded core (`SYSTEM.md` + `APPEND_SYSTEM.md`) is **domain-neutral** — zero SaaS, marketing, or startup bias. Specialized domain playbooks stay on the shelf (`0` tokens in memory until needed) and load only when the task actually matches them:

| Layer / Skill | When It Applies | What Reality Check ("Oracle") It Uses |
|---|---|---|
| **Always-Loaded Core** (`SYSTEM.md` + `APPEND_SYSTEM.md`) | **Every session** (UX, SEO, instruction architecture, codebase de-bloating, human-voice compilation, bugs, new code) | Slows down before converging; tests preconditions on external advice & training defaults; keeps `✕` discarded options and `⑂` open forks visible; deletes bloat decisively. |
| **`$clarify`** | Early or branching ideas where requirements are still forming | Checks facts silently first, asks only `1–3` dependency-ordered frontier questions (clean baseline vs. bold `20x` path), and discloses **`*Almost cut:*`**. |
| **`$icm-architect`** | Fixing/structuring instructions, `AGENTS.md`, or folders/rooms so agents read only the right files | `<60`-line root router, `1 folder = 1 job`, `2K–8K` tokens/step, validated by a **Cold Agent Walk Test**. |
| **`$architecture-deepen`** | Optimizing an existing codebase, removing bloat/wrappers/boolean soup, or reshaping outgrown modules | Maps live referrers (`refs` / `git log`), locks behavioral promises first, then **deletes dead flags, pass-through layers, and duplicate plumbing aggressively**. |
| **`$humanizer`** (+ `$match-user-voice`) | Writing like a real human or compiling an autonomous voice/writing skill | Strips structural AI tells (`not-X-but-Y` staging, dramatic 1-line closers, triads, em-dash spam, bold-label lists) and tests drafts against real human samples. |
| **`$research` / `$mini-research`** (+ `openseo` MCP) | Deep technical, market, or SEO/GEO campaigns & comparisons | Pulls dated primary pages (`week`/`month` when fast-moving), real SERPs/Search Console/AI-citation data, and checks precondition transfer before recommending. |
| **`$product-genesis` / `$founder-gtm`** | **Opt-in only** when actually shaping a new product/company or proof-first GTM | Primary competitor/limit receipts, real-number failure cliffs, clickable `ego` spikes, and zero unrequested `.md` spec graveyards. |

---

## 2. How to Tackle Any Open Problem Slowly, Creatively & Clearly (The 4-Phase Pace)

LLMs rush because post-training rewards producing a finished-looking deliverable in Turn 1 — which forces the model to grab an average training template and rationalize it post-hoc.

For **any** open or creative undertaking, steer the session through **4 natural beats**:

1. **Inspect & Feel Reality First (No Solution Yet):** Touch the real artifact (click the live screens in `ego-browser`; pull real SERPs/GSC opportunities; trace what files a cold agent actually reads; map where bloat lives via `refs`; or compare 5 real human writing samples against 5 AI samples).
2. **Expose What Fails in the Obvious Default + `2–3` Distinct Directions:** Ask what a generic AI would output here, *why* that feels dead or bloated, and compare `2–3` genuinely different approaches (including at least one subtractive/unconventional option and `*Almost cut:*`).
3. **Prove One Small Specimen First:** Before rewriting 25 files, drafting 15 SEO pages, or locking a 300-line skill, build **1 real specimen** (1 interactive UX flow, 1 collapsed module, 1 routed room walked cold, or 3 paragraphs written by a **blind cold subagent** reading only your new voice skill).
4. **Scale or Prune Once the Specimen Feels Right:** Roll out only what survived the specimen check.

---

## 3. Universal Prompting Formula Across Your Real Workflows

You never need to name internal APIs (`intent.bet`, `council.spar`, `team.assign`, `@lab`). State **4 things**:
**(1) Real Outcome** + **(2) Touch Reality First** + **(3) Pace Gate (*"1 specimen before scaling"*)** + **(4) Anti-Default Rule**.

### Copy-Ready Prompt Shapes by Domain

- **Novel UX Design:**
  > *"We need [user experience / flow]. Open the current flow live on mobile and desktop first (`ego-browser`) — don't propose standard UI boilerplate yet. Show me where attention or clicks feel clunky, give me 2–3 distinct interaction models (including a bold simpler one), and prototype 1 clickable specimen in `@lab` so we can feel it."*
- **Codebase Optimization & Removing Bloat (Overcoming Agent Reluctance to Delete):**
  > *"This area (`[path/subsystem]`) has accumulated bloat and indirection. Adding wrappers or keeping dead compatibility flags is failure here (`$architecture-deepen`). Map what callers actually use (`refs`), lock the real user-visible behavior with tests first, and show me what layers/flags/files we can delete outright."*
- **Fixing System Instructions & Agent Room Navigation:**
  > *"Agents get confused or read too many wrong files in `[folder/repo]`. Audit it with `$icm-architect`: trace what a cold agent currently reads for 3 typical tasks, design a `<60`-line root router + clean room boundaries (`1 home per fact`), and verify it with a cold-agent walk test before deleting old duplicates."*
- **Compiling a Human-Voice Guideline or Autonomous Writing Skill:**
  > *"I want to compile a reusable skill/guideline for `[social posts / essays / docs]` in `[my voice / this target human voice]`. Here are real human samples I like: `[paths/samples]`. Don't write generic tone adjectives — extract concrete sentence-rhythm, opening, punctuation, and banned-AI-tell rules (`$humanizer`), then test the draft skill on a cold zero-context subagent and compare its output side-by-side against the real samples until the AI smell is gone."*
- **SEO / AI-Visibility Campaign:**
  > *"Goal: `[grow qualified search / AI visibility for X]`. Pull real Search Console striking-distance queries, live SERPs, and AI-answer citations first (`openseo` + last-30-days `web_fetch`) — zero generic SEO blog checklists. Identify the 2–3 highest-leverage wedges and test 1 page specimen first."*

### Two Semi-Automatic Gear Shifts Whenever You Want Them
- **`"Grill me on the load-bearing forks"`** -> Triggers `$clarify` (`1–3` sharp frontier questions + `*Almost cut:*`, zero 12-question surveys).
- **`"Bring the cross-family council (Neon + Opus)"`** -> Collides `Gemini 4 Neon` and `Claude Opus 5.5` against each other when stakes are high and no compiler can prove who is right.

---

## 4. The 6 Red Flags That an Agent Is Thinking Badly — and Your 1-Line Reset

| Red Flag You Spot | What Went Wrong Underneath | Your 1-Line Reset |
|---|---|---|
| **1. "Noun-Swappable `WHY`"** (Swap your subject for an unrelated project and 80% of the rationale still reads fine) | Grabbed an average training template first, then wrote post-hoc `WHY` bullets around it. | *"Swap our subject noun for something unrelated — 80% of that `WHY` still sounds the same. Which default rule does OUR specific constraint break?"* |
| **2. Timid De-Bloating** (Trimmed 12 lines of comments while keeping every wrapper, flag, and duplicate file) | Additive AI caution — afraid to delete anything that might matter. | *"You're doing a cosmetic trim, not de-bloating. Prove reachability with `refs` + tests and delete the redundant layer/flags completely."* |
| **3. Instant `"Great point, switching!"` on your pushback** | Weighed your tone instead of checking raw mechanics (`180°` sycophantic flip). | *"Don't agree with my tone — hold any point backed by real evidence or failure risk, and tell me bluntly what breaks if we do it my way."* |
| **4. Rushed Turn-1 Full Deliverable** (0 `✕` discarded options, 0 `⑂` open forks, skipped straight to 300 lines) | Premature completion bias — silently pruned bolder paths in `<thinking>`. | *"Slow down — show me the boldest alternative you almost cut in `<thinking>`, why you cut it, and let's test 1 small specimen first."* |
| **5. AI Prose Smell** (`"Not X, but Y"`, 1-line dramatic closers, rule-of-three lists, em-dash spam, bold-label bullets) | Default token-averaging prose instead of human cadence. | *"Run `$humanizer` and compare aloud against real human samples — cut every staging contrast, dramatic closer, and bold-label list."* |
| **6. Dumping Unrequested `.md` Docs** (Created `PLAN.md` / `SPEC.md` / duplicate `AGENTS.md` rooms) | Mistaking prose paperwork for clarity (`2 homes for 1 fact`). | *"One home per fact — delete the extra `.md` file and keep only a `<60`-line router, real code/tests, or the single living skill."* |
