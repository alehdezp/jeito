import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
      "#!/usr/bin/env bash\nprintf '\\0__JEITO_ENV_START__\\0JEITO_HYDRATED_KEY=from-login-shell\\0EXISTING_KEY=should-not-overwrite\\0'\n",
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

test("bin/pi resolves symlinks for REPO_ROOT/pi-sup, closes hydration stdin, ignores shell banners via sentinel, and prepends hydrated PATH", () => {
  const binPi = join(REPO_ROOT, "bin", "pi");
  const tmp = mkdtempSync(join(tmpdir(), "jeito-bin-pi-l3-"));
  try {
    // (a) Symlinked bin/pi resolves REPO_ROOT through relative symlink and execs $REPO_ROOT/extensions/idle-hibernate/bin/pi-sup
    const fakeRepo = join(tmp, "repo");
    const fakeBinDir = join(fakeRepo, "bin");
    const fakeSupDir = join(fakeRepo, "extensions", "idle-hibernate", "bin");
    const userBinDir = join(tmp, "user-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(fakeSupDir, { recursive: true });
    mkdirSync(userBinDir, { recursive: true });

    const copiedBinPi = join(fakeBinDir, "pi");
    copyFileSync(binPi, copiedBinPi);
    const fakeSup = join(fakeSupDir, "pi-sup");
    writeFileSync(
      fakeSup,
      "#!/usr/bin/env bash\nprintf 'SUP_EXEC=%s ARGS=%s\\n' \"$0\" \"$*\"\n",
      { mode: 0o755 },
    );
    const fakeCli = join(tmp, "fake-cli.js");
    writeFileSync(
      fakeCli,
      [
        "const fs = require('node:fs');",
        "const stdin = fs.readFileSync(0, 'utf8');",
        "console.log(JSON.stringify({",
        "  stdinLines: stdin.split('\\n').filter(Boolean),",
        "  banner: process.env.BANNER_INJECTED ?? null,",
        "  firstReal: process.env.AAA_FIRST_REAL_ENV ?? null,",
        "  path: process.env.PATH ?? '',",
        "  hydrated: process.env.PI_SHELL_HYDRATED ?? null,",
        "  args: process.argv.slice(2),",
        "}));",
      ].join("\n") + "\n",
    );
    const symlinkPi = join(userBinDir, "pi");
    symlinkSync("../repo/bin/pi", symlinkPi);

    // Launch symlinked bin/pi on a real PTY so USE_SUP=1 triggers and execs $REPO_ROOT/extensions/idle-hibernate/bin/pi-sup.
    const ptyProbe = spawnSync(
      "python3",
      [
        "-c",
        [
          "import os, pty, select, subprocess, sys",
          "master, slave = pty.openpty()",
          "env = dict(os.environ)",
          "env.update({",
          "  'HERDR_ENV': '1',",
          "  'HERDR_SOCKET_PATH': '/tmp/herdr-test.sock',",
          "  'HERDR_PANE_ID': 'pane-42',",
          "  'PI_HIBERNATE': '1',",
          "  'PI_SUP_PATH': '',",
          "  'HOME': sys.argv[2],",
          "  'PI_NODE_BIN': sys.argv[3],",
          "  'PI_CLI_PATH': sys.argv[4],",
          "})",
          "p = subprocess.Popen([sys.argv[1], '--session', '/tmp/s.jsonl'], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)",
          "os.close(slave)",
          "chunks = []",
          "while True:",
          "  r, _, _ = select.select([master], [], [], 5.0)",
          "  if not r: break",
          "  try:",
          "    data = os.read(master, 4096)",
          "    if not data: break",
          "    chunks.append(data)",
          "  except OSError:",
          "    break",
          "os.close(master)",
          "rc = p.wait(timeout=5)",
          "sys.stdout.write(b''.join(chunks).decode('utf-8', 'replace'))",
          "sys.exit(rc)",
        ].join("\n"),
        symlinkPi,
        tmp,
        process.execPath,
        fakeCli,
      ],
      { encoding: "utf8" },
    );
    assert.equal(ptyProbe.status, 0, `symlinked PTY launch failed: ${ptyProbe.stderr}\n${ptyProbe.stdout}`);
    assert.ok(
      ptyProbe.stdout.includes("SUP_EXEC=") && ptyProbe.stdout.includes("/extensions/idle-hibernate/bin/pi-sup"),
      `expected symlinked bin/pi to resolve REPO_ROOT and exec fake pi-sup, got:\n${ptyProbe.stdout}`,
    );

    // (b) Real /bin/zsh .zshrc printing BANNER_INJECTED=bad + reading stdin while 2 JSON-RPC lines are piped to --mode rpc
    const zdotdir = join(tmp, "zdot");
    const hydratedBin = join(tmp, "hydrated-mise-bin");
    mkdirSync(zdotdir, { recursive: true });
    mkdirSync(hydratedBin, { recursive: true });
    writeFileSync(
      join(zdotdir, ".zshrc"),
      [
        "printf 'BANNER_INJECTED=bad\\n'",
        "read -r _stolen_line || true",
        "export AAA_FIRST_REAL_ENV=preserved-first",
        `export PATH="${hydratedBin}:\$PATH"`,
      ].join("\n") + "\n",
    );

    const rpcInput = '{"jsonrpc":"2.0","id":1,"method":"rpc-1"}\n{"jsonrpc":"2.0","id":2,"method":"rpc-2"}\n';
    const rpcRes = spawnSync(symlinkPi, ["--mode", "rpc"], {
      encoding: "utf8",
      input: rpcInput,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: tmp,
        ZDOTDIR: zdotdir,
        SHELL: "/bin/zsh",
        PI_NODE_BIN: process.execPath,
        PI_CLI_PATH: fakeCli,
      },
    });
    assert.equal(rpcRes.status, 0, `bin/pi --mode rpc failed: ${rpcRes.stderr}`);
    const rpcOut = JSON.parse(rpcRes.stdout.trim());
    assert.deepEqual(
      rpcOut.stdinLines,
      [
        '{"jsonrpc":"2.0","id":1,"method":"rpc-1"}',
        '{"jsonrpc":"2.0","id":2,"method":"rpc-2"}',
      ],
      "both piped JSON-RPC lines must arrive intact without shell startup hooks stealing stdin",
    );
    assert.equal(rpcOut.banner, null, "BANNER_INJECTED from .zshrc stdout must never enter env");
    assert.equal(rpcOut.firstReal, "preserved-first", "first real env var after sentinel must be preserved");
    assert.equal(rpcOut.hydrated, "1");
    const pathParts = rpcOut.path.split(":");
    const hydratedIdx = pathParts.indexOf(hydratedBin);
    const usrBinIdx = pathParts.indexOf("/usr/bin");
    assert.ok(hydratedIdx >= 0, `expected hydrated PATH entry ${hydratedBin} in ${rpcOut.path}`);
    assert.ok(usrBinIdx >= 0, `expected /usr/bin in ${rpcOut.path}`);
    assert.ok(
      hydratedIdx < usrBinIdx,
      `expected hydrated PATH (${hydratedBin} at ${hydratedIdx}) to lead /usr/bin (at ${usrBinIdx}) in ${rpcOut.path}`,
    );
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
