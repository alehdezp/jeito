---
name: goal-management
description: "Develop and preserve shared intent across multi-turn investigation, compression, and multi-agent work using live intent.tree / intent.bet state in session and persistent .pi/goals/<slug>/ anchors only when multi-session continuity genuinely needs disk files."
disable-model-invocation: false
updated: "2026-12-09"
---

# Goal & Living-Intent Management

Preserve shared understanding across turns, compressions, and subagent delegations so the human never has to repeat settled taste, boundaries, or rejected dead-ends — **without creating unrequested `PRD.md` / `SPEC.md` graveyards that rot within hours.** Current human turns always govern over older notes.

## 1. Live In-Session Intent First (`intent.tree` & `intent.bet`), Disk `.pi/goals/` Only for Multi-Session Continuity

- **Default (zero disk-file clutter):** Track evolving session soul, hard boundaries, hash-bound pre-plan spikes (`intent.subgoal({ id, outcome, spike, spikeFiles })`, auto-flagging `:STALE` when spiked files change), falsifiable Decision-Diff bets (`intent.bet({ bet, defaultRejected, killSignal })`), and live disagreements (`intent.disagree(...)`) directly via `intent.tree` in `codemode`. Standalone `subagent` helpers and `[Co-Founder Ownership & Claim Firewall]` wakeups inherit this automatically alongside the `Verbatim Human-Intent Spine`.
- **Expected-Pain Calibration:** Match planning depth to **reversibility and blast radius** (observed git churn, caller count, schema/wire/storage one-way doors, and `O(N)` multi-process impact — never invented probability guesses). Spend deep rigor on data representations and one-way doors; execute reversible leaf changes directly.
- **Intent-Driven Compression Survival:** Never compress mid-inquiry if thinking sharpness drops. Fold only at completed phase transitions or to excise spent noisy tool logs, preserving **evolved human intent, negative taste constraints, discarded rivals (`✕` + *why not*), near-miss drift traps, and live forks (`⑂` + flip-witnesses)** in plain English *above* file/SHA lists.

## 2. Persistent Multi-Session `.pi/goals/<slug>/` Boundaries (When Spanning Sessions)

- `goal.md` owns parent outcome, working hypothesis + falsifier, blast-radius seams, broken premises / near-miss traps, and rejected approaches — never a rolling activity changelog.
- `work.md` owns distinct unresolved outcomes, competing explanations, and open branches.
- `decisions.md` owns settled consequential choices, their basis, and concreto reconsider-if conditions.
Create subgoals within scope without waiting for the user to decompose the work. “Research installation tools” is an activity; “Determine whether failures come from packaging or hidden host assumptions” is a subgoal because its answer changes the route. Small actions need no invented subgoal. A branch discovery may reshape the parent understanding; the hierarchy must not block learning.

When a plausible alternative could misdirect continuation, preserve the relevant distinction with its owner: a near miss that appears successful but fails the intent; a useful outcome excluded from this undertaking; or a promising proposal not yet selected. A no-go limits the commitment, not necessarily the value of the idea. Record the reason and basis only when they help prevent a foreseeable misreading. Do not turn every possible improvement into open work.

Keep actual authorization and protected constraints. Do not pad boundaries with obvious exclusions, speculative dangers, or every imaginable alternative. Add a branch-specific boundary only when the parent does not already cover it.

Use the main contract's Shape Up anchor when it helps explain the current undertaking: shaping, appetite, boundaries, rabbit holes, and no-gos. Preserve a selected appetite or consequential provisional assumption, not an invented budget. Record a rabbit hole where its answer could change feasibility, approach, or commitment, with the observation or decision that would resolve it. If necessary work exceeds authority or an accepted boundary, recommend a narrower approach or a revised commitment; do not silently expand the work or weaken success. Omit these categories when they add no useful distinction.

Identify the basis for consequential boundaries. User direction and governing requirements establish constraints; evidence can establish facts or challenge feasibility. An agent interpretation remains provisional until resolved. Do not present it as a user decision or let it silently exclude viable methods.

A boundary against pursuing an alternative does not by itself prohibit discussing or investigating it within the authorized scope. Preserve freedom to propose better methods; respect explicit prohibitions on discussion, investigation or action.

Silence leaves a material proposal unresolved, not approved. Remove directions the user contradicts rather than retaining them as pending work. If only an approach is rejected, preserve the still-valid outcome. Record a lasting exclusion with the affected goal or branch; retain its rationale only when useful.

At a consequential choice or completion claim, check whether the same reasoning or evidence could also endorse a relevant near miss. If it could, that evidence does not distinguish the intended result; seek the missing distinction rather than claiming success.

## Persist only what continuation needs

Ask whether the existing account would materially misdirect a continuing agent about the intent, branch or commitment. If not, leave it unchanged. If so, update the narrowest owner of that misunderstanding. A discovery belongs in the parent when it changes the meaning of the goal, even without a scope change; branch findings belong with the branch. When a parent reframe invalidates branches or decisions, revise or retire those affected parts; leave unrelated state alone. Replace superseded state rather than accumulating warnings. Do not erase a governing boundary merely because it makes the current approach difficult.

Preserve an agent recommendation, objection, or competing interpretation only when losing it would materially distort the next decision. Mark it as a position or unresolved question, not user approval or settled fact. Keep its supporting reason and what would change the assessment; do not preserve debate transcripts.

Routine tool results, local corrections, completed actions, reminders and session boundaries do not by themselves require a file edit. Do not move the same activity log from `goal.md` to `work.md`. Preserve a useful resolution or evidence reference with its owner and remove obsolete open work when necessary for accurate continuation. Keep reversal rationale only when it explains the present or prevents a foreseeable repeated mistake.

## Expand and continue

Start subgoals as short sections in `work.md`. Move a branch into `work/<id>-<name>.md` when independent continuation needs substantial context; use a branch folder only when it genuinely needs several related artifacts. Leave a descriptive link, not duplicate state. Give a branch its own three-file goal only when it becomes independently governed—not because a file is long. Do not maintain a parallel work board in a plan.

A coordinator reconciles shared intent; delegated agents return findings or update explicitly assigned briefs. Reconcile late results with current understanding before incorporating them. For handoff, preserve the goal path, relevant branch, unresolved question and next useful action in the existing handoff. On resumption, read current state rather than treating that handoff as current authority.

Existing ADRs and behavior documentation remain their own authorities; link rather than duplicate them. Do not add a session-summary file, create a `.DONE` ledger, or rewrite historical goals merely to match this format.

## Scaffold a new persistent goal

Run the Python 3 standard-library [scaffolder](scripts/create_goal.py), resolving the script relative to this skill:

```sh
python3 <skill-directory>/scripts/create_goal.py <slug> \
  --title "<title>" --project "<project-root>"
```

It creates `.pi/goals/<slug>/{goal,work,decisions}.md`, refuses existing destinations and symlinked `.pi`/`goals` parents, and never selects a session goal or grants permission. Do not set or advance `updated`/`created` by hand when creating or editing goals—`write`/`edit` manage them automatically. On failure, inspect incomplete output; do not delete existing work or force a rerun. It does not install Python or apply host configuration.

The [goal](templates/goal.md), [work](templates/work.md) and [decision](templates/decisions.md) templates own the format. Fill them from current understanding; remove empty categories and examples instead of inventing facts or decisions. Generated `draft` status is not selection or authorization.

Template frontmatter describes template maintenance, not the new goal. The scaffolder strips it before adding the new goal's own metadata; malformed frontmatter fails before creating a destination.
