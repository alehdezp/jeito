---
name: port-session-to-t3
description: Port a Pi session (.jsonl + billion-context compressed blocks) into a native T3 Code thread with T3 worktree binding and mcp__t3-code__delegate_task live, safely retiring the source session to avoid double-writes.
---

# Port a Pi Session Into T3 Code

Run `scripts/port_pi_to_t3.py` to move an existing Pi session into the running T3 Code desktop app with 100% of its `.jsonl` history and `billion-context` (`bili`) compressed blocks intact:

```bash
python3 skills/port-session-to-t3/scripts/port_pi_to_t3.py \
  --source-jsonl <path-to-pi-session.jsonl> \
  --project <repo-root-registered-in-t3> \
  --title "Thread Title" \
  --model <provider/model-id> \
  --worktree <base-branch> \
  --branch <new-branch-name>
```

If `--model` is omitted, the script infers the active `provider/model` directly from the source `.jsonl` (`model_change` or latest assistant message).

## Safety & Integrity Invariants

1. **Active & Hibernated Lock Preflight:** Before modifying anything, the script checks `lsof` on `--source-jsonl` AND scans `~/.local/state/pi-hibernate/*.arm` to confirm no live or hibernated `pi`/`pi-sup` pane still owns the source session (exiting cleanly unless `--force` is explicitly passed).
2. **T3 Worktree & Provider Bootstrap:** Starts a real `pi` thread in T3 Code so `statev2.sqlite` registers the T3-managed worktree and T3 MCP delegation tools.
3. **Scoped RPC Stop (`--mode rpc` ONLY):** Stops only idle Pi RPC processes (`--mode rpc` / `--mode=rpc`) whose working directory matches the new T3 worktree — never sending `SIGTERM` to interactive terminal `pi` panes.
4. **Dual Identity Alignment + Atomic Source Retirement:** Preserves the source `.jsonl` Line-1 `"id"` UUID (required for `google`-wire `billion-context` compressed blocks to remain active in T3), rewrites `"cwd"` to the T3 worktree path and the final completed assistant entry `"id"` to T3's `nativeConversationHeadRef.nativeId`, and atomically renames `<source>.jsonl` -> `<source>.jsonl.ported-to-t3.bak` so the old terminal pane can never double-write the shared UUID.
