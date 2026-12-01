---
name: jeito-upstream-sync
description: Deterministically audit, fetch, rebase-check, test, APFS-canary, and roll back jeito companion forks (billion-context, delta-pi), external git skills (~/.agents/skills/*), and stock npm companions using scripts/upstream-sync.mjs.
disable-model-invocation: true
updated: "2026-12-01"
---

# jeito upstream sync

Keep companion forks, external skill checkouts, and stock npm companions current without drift or fragile `dist/` monkey-patches.

`scripts/upstream-sync.mjs` owns all deterministic git inspection, isolated worktree rebase checks, test gates, macOS APFS `cp -c` canary snapshots, and 1-command rollback; this skill owns ONLY semantic TypeScript rebase conflict resolution and patch-retirement review when upstream merges one of our commits.

## Commands (`scripts/upstream-sync.mjs`)

```bash
# 1. Inspect current status across companion forks, ~/.agents/skills/*, and npm companions
node scripts/upstream-sync.mjs status

# 2. Fetch upstream remotes without mutating active branches
node scripts/upstream-sync.mjs fetch

# 3. Run dry-run rebase feasibility check in an isolated temporary worktree (zero risk to main worktree)
node scripts/upstream-sync.mjs rebase-check --repo billion-context

# 4. Run repo typecheck + invariant test gates
node scripts/upstream-sync.mjs test --repo billion-context

# 5. Run macOS APFS `cp -c` clone canary against local SQLite session DB before cutover
node scripts/upstream-sync.mjs canary --repo billion-context

# 6. Restore prior recorded state snapshot in <10 seconds
node scripts/upstream-sync.mjs rollback [last|<snapshot-id>]
```

## Workflow When `rebase-check` Flags Conflicts or Upstreamed Commits

1. Run `node scripts/upstream-sync.mjs status && node scripts/upstream-sync.mjs fetch` first.
2. Run `node scripts/upstream-sync.mjs rebase-check` for each fork with upstream commits ahead.
3. If a rebase is clean, run `test` and `canary` before tagging or updating `settings.json` / `config/kit/kit.yaml`.
4. If a conflict or upstreamed patch appears:
   - Inspect `git log --oneline HEAD..upstream/<default-branch>` in the companion fork.
   - Drop any local commit whose invariant is now satisfied natively upstream (shrinking the fork toward 0 commits).
   - Resolve remaining conflicts in clean TypeScript `src/` (never patch compiled `dist/` bundles).
   - Re-run `test` and `canary` (`L3` proof) before activating.
5. Keep `~/.local/state/jeito/sync-history/<timestamp>/` snapshots intact so `rollback` always restores the previous verified state cleanly.
