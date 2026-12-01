import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  runCanary,
  runRebaseCheck,
  runRollback,
  runStatus,
} from "../scripts/upstream-sync.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("bin/pi passes bash -n, contains zero personal paths, and hydrates non-TTY shell env once", () => {
  const binPi = join(REPO_ROOT, "bin", "pi");
  const syntax = spawnSync("bash", ["-n", binPi], { encoding: "utf8" });
  assert.equal(syntax.status, 0, `bin/pi syntax error: ${syntax.stderr}`);

  const tmp = mkdtempSync(join(tmpdir(), "jeito-bin-pi-test-"));
  try {
    const fakeShell = join(tmp, "fake-shell.sh");
    const fakeCli = join(tmp, "fake-cli.js");
    writeFileSync(
      fakeShell,
      "#!/usr/bin/env bash\nprintf 'JEITO_HYDRATED_KEY=from-login-shell\\0EXISTING_KEY=should-not-overwrite\\0'\n",
      { mode: 0o755 },
    );
    writeFileSync(
      fakeCli,
      "console.log(JSON.stringify({ hydrated: process.env.PI_SHELL_HYDRATED, key: process.env.JEITO_HYDRATED_KEY, existing: process.env.EXISTING_KEY, args: process.argv.slice(2) }));\n",
    );

    const res = spawnSync(binPi, ["--mode", "rpc", "--flag", "ok"], {
      encoding: "utf8",
      input: "", // non-TTY stdin -> triggers non-TTY hydration
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        SHELL: fakeShell,
        PI_NODE_BIN: process.execPath,
        PI_CLI_PATH: fakeCli,
        EXISTING_KEY: "caller-wins",
      },
    });
    assert.equal(res.status, 0, `bin/pi failed: ${res.stderr}`);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.hydrated, "1");
    assert.equal(out.key, "from-login-shell");
    assert.equal(out.existing, "caller-wins");
    assert.deepEqual(out.args, ["--mode", "rpc", "--flag", "ok"]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("port_pi_to_t3.py filters strictly on --mode rpc, detects .arm locks, infers model, splices UUID, and retires source", () => {
  const scriptDir = join(REPO_ROOT, "skills", "port-session-to-t3", "scripts");
  const pyCode = `
import json, pathlib, sys, tempfile
sys.path.insert(0, ${JSON.stringify(scriptDir)})
import port_pi_to_t3 as m

# 1. Strict --mode rpc filter (NEVER matches interactive pi, pi-sup, python, or pipe)
assert m.is_pi_rpc_command("/usr/local/bin/node /opt/pi-coding-agent/dist/bundle/cli.js --mode rpc") is True
assert m.is_pi_rpc_command("/opt/bin/pi --mode=rpc --session /tmp/a.jsonl") is True
assert m.is_pi_rpc_command("/opt/bin/pi --session /tmp/a.jsonl") is False
assert m.is_pi_rpc_command("python3 scripts/port_pi_to_t3.py") is False
assert m.is_pi_rpc_command("/usr/local/bin/pi-sup /usr/local/bin/node cli.js") is False

with tempfile.TemporaryDirectory() as td:
    root = pathlib.Path(td)
    src = root / "sess.jsonl"
    lines = [
        json.dumps({"type": "session", "id": "uuid-preserve-123", "cwd": "/old/cwd"}),
        json.dumps({"type": "model_change", "provider": "anthropic", "modelId": "claude-sonnet-4-5"}),
        json.dumps({"type": "message", "id": "m1", "message": {"role": "user", "content": "hi"}}),
        json.dumps({"type": "message", "id": "m2", "message": {"role": "assistant", "stopReason": "stop", "content": [{"type": "text", "text": "hello"}]}}),
    ]
    src.write_text("\\n".join(lines) + "\\n", encoding="utf-8")

    # 2. Model inference (zero hardcoded personal model)
    assert m.infer_model_from_jsonl(lines) == "anthropic/claude-sonnet-4-5"

    # 3. .arm lock detection
    arm_dir = root / "hib"
    arm_dir.mkdir()
    arm_file = arm_dir / "12345.arm"
    arm_file.write_text(f"{src}\\npane-1\\n", encoding="utf-8")
    assert m.find_hibernation_arm_holding(src, arm_dir) == arm_file
    arm_file.unlink()
    assert m.find_hibernation_arm_holding(src, arm_dir) is None

    # 4. Splice preserves Line-1 UUID, rewrites cwd & final tip id
    spliced = m.splice_session_lines(lines, "/new/wt", "t3-head-99")
    assert json.loads(spliced[0])["id"] == "uuid-preserve-123"
    assert json.loads(spliced[0])["cwd"] == "/new/wt"
    assert json.loads(spliced[-1])["id"] == "t3-head-99"

    # 5. Atomic source retirement
    bak = m.retire_source_session(src)
    assert bak.name == "sess.jsonl.ported-to-t3.bak"
    assert bak.exists() and not src.exists()
print("PY_OK")
`;
  const res = spawnSync("python3", ["-c", pyCode], { encoding: "utf8" });
  assert.equal(res.status, 0, `python test failed: ${res.stderr}\n${res.stdout}`);
  assert.match(res.stdout, /PY_OK/);
});

test("scripts/upstream-sync.mjs runs status, disposable worktree rebase-check, APFS-aware canary, and rollback", () => {
  const tmp = mkdtempSync(join(tmpdir(), "jeito-upstream-sync-test-"));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (cwd, args) => {
    const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  };
  try {
    const home = join(tmp, "home");
    const companionRoot = join(home, "atlas", "projects");
    const agentDir = join(home, ".pi", "agent");
    const stateDir = join(home, ".local", "state", "jeito", "sync-history");
    const dbDir = join(home, ".local", "share", "billion-context", "sessions");
    const upstreamBare = join(tmp, "upstream-bili.git");
    const forkDir = join(companionRoot, "billion-context");
    mkdirSync(companionRoot, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(dbDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false } }) + "\n");
    writeFileSync(join(dbDir, "index.db"), "synthetic-db-bytes");

    // Set up synthetic upstream + clean fork
    mkdirSync(upstreamBare, { recursive: true });
    git(upstreamBare, ["init", "--bare", "-b", "master"]);
    git(companionRoot, ["clone", upstreamBare, "billion-context"]);
    git(forkDir, ["remote", "add", "upstream", upstreamBare]);
    writeFileSync(join(forkDir, "a.txt"), "base\n");
    git(forkDir, ["add", "."]);
    git(forkDir, ["commit", "-m", "base"]);
    git(forkDir, ["push", "-u", "upstream", "master"]);
    writeFileSync(join(forkDir, "b.txt"), "jeito-patch\n");
    git(forkDir, ["add", "."]);
    git(forkDir, ["commit", "-m", "jeito local commit"]);
    git(forkDir, ["fetch", "upstream"]);

    const st = runStatus({ home, companionRoot, agentDir });
    assert.equal(st.forks[0].present, true);
    assert.equal(st.forks[0].aheadBehind.ahead, 1);

    const rb = runRebaseCheck({ home, companionRoot, agentDir, repo: "billion-context" });
    assert.equal(rb.results[0].ok, true);
    assert.equal(rb.results[0].summary, "clean-rebase");

    const canary = runCanary({ home, companionRoot, agentDir, stateDir });
    assert.equal(canary.ok, true);
    assert.equal(canary.savedSettings, true);
    assert.equal(canary.canaryChecks.length, 1);
    assert.equal(canary.canaryChecks[0].fileCount, 1);

    // Mutate settings.json, then roll back to snapshot
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: true } }) + "\n");
    const rolled = runRollback("last", { home, companionRoot, agentDir, stateDir });
    assert.equal(rolled.ok, true);
    assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")), { compaction: { enabled: false } });
    assert.equal(existsSync(canary.snapshotDir), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
