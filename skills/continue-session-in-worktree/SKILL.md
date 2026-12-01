---
name: continue-session-in-worktree
description: Move the SAME Pi session (full conversation context) into a different git worktree and continue there. Use when the user says "continue this session in that worktree", "move this session to another worktree/branch", or asks how to relocate a session without losing context. Covers preparing the agent before the move, the exact resume command, verifying after resume, and what does not move with a session.
created: 2026-10-22
updated: "2026-12-01"
---

# Continue a Pi session in another worktree

A Pi session is one `.jsonl` file. Resuming it from a different directory keeps the
whole conversation; the new working directory becomes the root for file operations,
LSP, and tests. **The session moves — uncommitted work does not.**

## Before leaving: prepare (agent does this)

1. Stop at a safe point: finish the current tool call, start nothing new.
2. Report: current directory, branch, `git status`, running jobs, live subagents.
3. Commit anything that must travel to the current branch. Explicitly list anything
   uncommitted or untracked that will stay behind — the target worktree is built from
   committed HEAD and will not contain it.
4. Hand the user the exact commands (below), with this session's ID filled in. The
   session file lives in `~/.pi/agent/sessions/--<cwd with / as ->--/<timestamp>_<id>.jsonl`;
   `pi --session` accepts the full path or a partial UUID.

## The move (user does this)

```bash
# 1. Exit Pi here FIRST — two processes writing one session file corrupts it.
# 2. Then:
cd <target-worktree>
pi --session <session-id-or-path>
```

Do **not** use `pi --continue`/`-c` for this: it continues the most recent session
associated with the *new* directory, which may be a different session. `pi -r`
(picker) is scoped to the current project's session folder and may not list the
session at all. Explicit `--session` is the only reliable pin.

## After resuming: verify (agent does this)

1. Print working directory, branch, `git status`.
2. Re-read the governing state files (issue, plan doc, branch state) in the new root.
3. Confirm to the user what came along (committed work, conversation context) and what
   did not, before continuing the task.

## What does not move

| State | Moves? |
|---|---|
| Conversation context and decisions in chat | Yes |
| Committed work, when the target worktree is on that branch | Yes |
| Uncommitted edits, untracked files | No — stay in the old checkout |
| Running bash jobs / background tasks | No — they belong to the old process and cwd; finish or cancel first |
| Persistent subagents | No — separate sessions; they do not follow the parent |
| A branch checkout | No — git will not check out the same branch in two worktrees; the target needs its own branch |

Safe to move anytime: planning, research, read-only review, fully committed work.
Do the full prepare step when the tree is dirty or jobs are running.
