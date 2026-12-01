#!/usr/bin/env python3
"""Port an existing Pi .jsonl session (including billion-context blocks) into a live T3 Code thread."""
import argparse
import json
import os
import pathlib
import shlex
import signal
import sqlite3
import subprocess
import sys
import time
from typing import Optional

T3_BIN = os.path.expanduser("~/.t3/bin/t3")
T3_DB = os.path.expanduser("~/.t3/userdata/statev2.sqlite")
HIBERNATE_STATE_DIR = pathlib.Path(os.path.expanduser("~/.local/state/pi-hibernate"))


def is_pi_rpc_command(cmd_str: str) -> bool:
    """Return True strictly for Pi RPC child processes (`--mode rpc` or `--mode=rpc`)."""
    if not cmd_str:
        return False
    try:
        tokens = shlex.split(cmd_str)
    except ValueError:
        tokens = cmd_str.split()
    has_pi = any(
        os.path.basename(tok) == "pi"
        or tok.endswith("/pi-coding-agent/dist/bundle/cli.js")
        or tok.endswith("/cli.js")
        for tok in tokens
    )
    if not has_pi:
        return False
    for idx, tok in enumerate(tokens):
        if tok == "--mode=rpc":
            return True
        if tok == "--mode" and idx + 1 < len(tokens) and tokens[idx + 1] == "rpc":
            return True
    return False


def infer_model_from_jsonl(lines: list[str]) -> Optional[str]:
    """Infer latest provider/modelId from assistant messages or model_change entries."""
    inferred: Optional[str] = None
    for raw in lines:
        if not raw.strip():
            continue
        try:
            entry = json.loads(raw)
        except json.JSONDecodeError:
            continue
        etype = entry.get("type")
        if etype == "model_change":
            prov = entry.get("provider")
            mid = entry.get("modelId")
            if prov and mid:
                inferred = f"{prov}/{mid}"
        elif etype == "message":
            msg = entry.get("message") or {}
            if msg.get("role") == "assistant" and msg.get("provider") and msg.get("model"):
                inferred = f"{msg['provider']}/{msg['model']}"
    return inferred


def find_hibernation_arm_holding(src: pathlib.Path, state_dir: pathlib.Path = HIBERNATE_STATE_DIR) -> Optional[pathlib.Path]:
    """Check if any active pi-sup `.arm` file references `src`."""
    if not state_dir.is_dir():
        return None
    target = str(src.resolve())
    for arm_file in state_dir.glob("*.arm"):
        try:
            first_line = arm_file.read_text(encoding="utf-8", errors="replace").splitlines()[0].strip()
        except (OSError, IndexError):
            continue
        if first_line and first_line != "FRESH":
            try:
                if str(pathlib.Path(first_line).expanduser().resolve()) == target:
                    return arm_file
            except OSError:
                if first_line == target:
                    return arm_file
    return None


def find_live_holders(src: pathlib.Path) -> list[str]:
    """Return PIDs currently holding `src` open via `lsof`."""
    res = subprocess.run(["lsof", "-t", str(src)], capture_output=True, text=True)
    if res.returncode != 0:
        return []
    return [pid.strip() for pid in res.stdout.splitlines() if pid.strip().isdigit()]


def splice_session_lines(src_lines: list[str], wt_cwd: str, head_id: str) -> list[str]:
    """Preserve Line-1 UUID, rewrite cwd -> wt_cwd and last completed assistant tip id -> head_id."""
    if not src_lines:
        raise ValueError("Source session is empty")
    header = json.loads(src_lines[0])
    header["cwd"] = wt_cwd
    last_idx = None
    for i in range(1, len(src_lines)):
        d = json.loads(src_lines[i])
        if d.get("type") == "message":
            msg = d.get("message", {})
            if msg.get("role") == "assistant" and msg.get("stopReason") == "stop":
                blocks = msg.get("content", [])
                if not any(isinstance(b, dict) and b.get("type") == "toolCall" for b in blocks):
                    last_idx = i
    if last_idx is None:
        raise ValueError("No completed assistant message found in source session")
    tip = json.loads(src_lines[last_idx])
    tip["id"] = head_id
    return [json.dumps(header)] + src_lines[1:last_idx] + [json.dumps(tip)]


def retire_source_session(src: pathlib.Path) -> pathlib.Path:
    """Atomically move `<src>.jsonl` -> `<src>.jsonl.ported-to-t3.bak` to prevent UUID double-writes."""
    bak = src.with_name(src.name + ".ported-to-t3.bak")
    if bak.exists():
        bak = src.with_name(f"{src.name}.ported-to-t3.{int(time.time())}.bak")
    os.replace(src, bak)
    return bak


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--source-jsonl", required=True, help="Path to source Pi .jsonl session")
    ap.add_argument("--project", required=True, help="T3 project path or ID")
    ap.add_argument("--title", required=True, help="Title for the T3 thread")
    ap.add_argument("--model", default=None, help="Provider/model (defaults to latest model in source .jsonl)")
    ap.add_argument("--worktree", default=None, help="Base ref for a new T3-managed worktree")
    ap.add_argument("--branch", default=None, help="New branch name for the T3 worktree")
    ap.add_argument("--force", action="store_true", help="Proceed even if an open FD or .arm lock references source")
    ap.add_argument("--keep-source", action="store_true", help="Do not rename source .jsonl to .ported-to-t3.bak (unsafe if source pane resumes)")
    args = ap.parse_args()

    src = pathlib.Path(args.source_jsonl).expanduser().resolve()
    if not src.exists():
        sys.exit(f"Missing source session: {src}")

    if not args.force:
        arm_holder = find_hibernation_arm_holding(src)
        if arm_holder:
            sys.exit(f"Refusing to port: hibernated pi-sup lock {arm_holder} still references {src}. Exit that pane first or pass --force.")
        live_pids = find_live_holders(src)
        if live_pids:
            sys.exit(f"Refusing to port: live process(es) {','.join(live_pids)} hold {src} open. Exit Pi first or pass --force.")

    src_lines = src.read_text(encoding="utf-8").splitlines()
    model = args.model or infer_model_from_jsonl(src_lines)
    if not model:
        sys.exit("Could not infer --model from source session; please pass --model <provider/model-id> explicitly.")

    cmd = [T3_BIN, "thread", "start", "--provider", "pi", "--model", model, "--title", args.title, "--json"]
    if args.worktree:
        cmd.extend(["--worktree", args.worktree])
    if args.branch:
        cmd.extend(["--branch", args.branch])
    cmd.extend([args.project, "Reply ONLY with: Ready in T3 Code."])

    subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # Poll read-only SQLite until Turn 1 finishes and nativeConversationHeadRef is populated
    thread_id = wt_cwd = head_id = dst_path = None
    deadline = time.time() + 180
    while time.time() < deadline:
        time.sleep(2.0)
        con = sqlite3.connect(f"file:{T3_DB}?mode=ro", uri=True)
        try:
            row = con.execute(
                "SELECT thread_id, payload_json FROM orchestration_v2_projection_threads WHERE title = ? ORDER BY created_at DESC LIMIT 1",
                (args.title,),
            ).fetchone()
            if not row:
                continue
            thread_id = row[0]
            t_payload = json.loads(row[1])
            wt_cwd = t_payload.get("worktreePath")
            pt_row = con.execute(
                "SELECT status, payload_json FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?",
                (thread_id,),
            ).fetchone()
            if not pt_row or pt_row[0] != "idle":
                continue
            pt_payload = json.loads(pt_row[1])
            head_ref = pt_payload.get("nativeConversationHeadRef")
            thread_ref = pt_payload.get("nativeThreadRef")
            if head_ref and thread_ref and head_ref.get("nativeId") and thread_ref.get("nativeId"):
                head_id = head_ref["nativeId"]
                dst_path = pathlib.Path(thread_ref["nativeId"])
                if not wt_cwd:
                    wt_cwd = json.loads(dst_path.read_text(encoding="utf-8").splitlines()[0]).get("cwd")
                break
        finally:
            con.close()

    assert thread_id and head_id and dst_path and wt_cwd, "Timed out waiting for T3 thread bootstrap"

    # Stop ONLY idle Pi RPC children (`--mode rpc`) in wt_cwd BEFORE replacing the .jsonl file.
    pids = subprocess.run(["lsof", "-t", "-a", "-d", "cwd", wt_cwd], capture_output=True, text=True).stdout.split()
    for p in pids:
        if not p.isdigit():
            continue
        cmd_str = subprocess.run(["ps", "-p", p, "-o", "command="], capture_output=True, text=True).stdout.strip()
        if is_pi_rpc_command(cmd_str):
            try:
                os.kill(int(p), signal.SIGTERM)
            except ProcessLookupError:
                pass
    time.sleep(1.5)

    out_lines = splice_session_lines(src_lines, wt_cwd, head_id)
    dst_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")

    retired_path = None
    if not args.keep_source and src != dst_path.resolve():
        retired_path = str(retire_source_session(src))

    print(
        json.dumps(
            {
                "threadId": thread_id,
                "model": model,
                "worktreePath": wt_cwd,
                "sessionFile": str(dst_path),
                "retiredSource": retired_path,
                "splicedEntries": len(out_lines),
                "headId": head_id,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
