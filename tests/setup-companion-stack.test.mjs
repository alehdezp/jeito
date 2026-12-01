import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CORE_COMPANION_PACKAGES,
  EGM_REPO_URL,
  HERDR_PACKAGE,
  REPO_ROOT,
  THEME_PACKAGES,
  applyCompanionStack,
  mergeAppendSystemModelRouting,
  mergeBiliSubagentsConfig,
  planCompanionStack,
} from "../scripts/setup-companion-stack.mjs";

const SCRIPT_PATH = join(REPO_ROOT, "scripts", "setup-companion-stack.mjs");

test("CLI --dry-run (default) previews full Track 2 plan without mutating files or running commands", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-companion-dry-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeBiliConfig = join(tempRoot, "xdg", "billion-context", "billion-context.json");
    mkdirSync(fakeAgentDir, { recursive: true });
    writeFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "# Existing prompt\n");

    const res = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--agent-dir", fakeAgentDir, "--bili-config", fakeBiliConfig, "--with-themes", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, `dry-run failed: ${res.stderr}`);
    const plan = JSON.parse(res.stdout);
    assert.equal(plan.mode, "dry-run");
    assert.deepEqual(plan.packages, [...CORE_COMPANION_PACKAGES, HERDR_PACKAGE, ...THEME_PACKAGES]);
    assert.equal(plan.biliSubagentsConfig.enabled, true);
    assert.equal(plan.biliSubagentsConfig.action, "create");
    assert.equal(plan.egm.action, "clone-and-link");
    assert.equal(plan.appendSystem.action, "append-starter");

    // Nothing touched on disk in default --dry-run mode.
    assert.equal(existsSync(fakeBiliConfig), false);
    assert.equal(existsSync(join(fakeAgentDir, "repos")), false);
    assert.equal(existsSync(join(fakeAgentDir, "skills")), false);
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), "# Existing prompt\n");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("mergeBiliSubagentsConfig preserves existing keys and is idempotent", () => {
  const existing = JSON.stringify({
    port: 18790,
    compress: { maxContextLimit: "75%" },
    pi: { inline: false },
  }, null, 2);

  const first = mergeBiliSubagentsConfig(existing);
  assert.equal(first.changed, true);
  assert.equal(first.parsed.port, 18790);
  assert.deepEqual(first.parsed.compress, { maxContextLimit: "75%" });
  assert.deepEqual(first.parsed.pi, { inline: false, subagents: { enabled: false } });

  const second = mergeBiliSubagentsConfig(first.text);
  assert.equal(second.changed, false);
  assert.deepEqual(second.parsed, first.parsed);

  // Also respects shorthand `pi.subagents: false` without rewriting.
  const shorthand = mergeBiliSubagentsConfig(JSON.stringify({ pi: { subagents: false } }));
  assert.equal(shorthand.changed, false);
});

test("applyCompanionStack installs packages, merges billion-context.json, links egm-* skills, and appends starter user:model-routing idempotently", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-companion-apply-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeBiliConfig = join(tempRoot, "xdg", "billion-context", "billion-context.json");
    mkdirSync(fakeAgentDir, { recursive: true });
    mkdirSync(join(tempRoot, "xdg", "billion-context"), { recursive: true });

    writeFileSync(
      fakeBiliConfig,
      `${JSON.stringify({ port: 18790, pi: { inline: false } }, null, 2)}\n`,
      { mode: 0o600 },
    );
    writeFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "# User base prompt\n\nKeep me.\n");

    const calls = [];
    const mockRunner = (cmd, args) => {
      calls.push({ cmd, args });
      // Simulate `git clone --depth 1 <url> <repoDir>` creating skills/egm-* directories.
      if (cmd === "git" && args[0] === "clone") {
        const repoDir = args[args.length - 1];
        mkdirSync(join(repoDir, ".git"), { recursive: true });
        mkdirSync(join(repoDir, "skills", "egm-review"), { recursive: true });
        mkdirSync(join(repoDir, "skills", "egm-brainstorm"), { recursive: true });
        mkdirSync(join(repoDir, "skills", "non-egm-helper"), { recursive: true });
      }
      return { status: 0, stdout: "ok\n", stderr: "" };
    };

    const applied = applyCompanionStack({
      agentDir: fakeAgentDir,
      biliConfigPath: fakeBiliConfig,
      runCommand: mockRunner,
      timestamp: "2026-11-28T18-00-00Z",
    });
    assert.equal(applied.mode, "apply");
    assert.deepEqual(
      calls.filter((c) => c.cmd === "pi").map((c) => c.args),
      [...CORE_COMPANION_PACKAGES, HERDR_PACKAGE].map((pkg) => ["install", pkg]),
    );
    assert.deepEqual(
      calls.find((c) => c.cmd === "git")?.args,
      ["clone", "--depth", "1", EGM_REPO_URL, join(fakeAgentDir, "repos", "elephant-goldfish-model")],
    );

    // Verify billion-context.json merge, permissions, and backup.
    const biliAfter = JSON.parse(readFileSync(fakeBiliConfig, "utf8"));
    assert.equal(biliAfter.port, 18790);
    assert.deepEqual(biliAfter.pi, { inline: false, subagents: { enabled: false } });
    assert.equal(statSync(fakeBiliConfig).mode & 0o777, 0o600);
    assert.ok(existsSync(join(applied.backupDir, "billion-context.json")));

    // Verify egm-* skills symlinked cleanly (and non-egm ignored).
    const egmReviewLink = join(fakeAgentDir, "skills", "egm-review");
    assert.equal(lstatSync(egmReviewLink).isSymbolicLink(), true);
    assert.equal(
      readlinkSync(egmReviewLink),
      join(fakeAgentDir, "repos", "elephant-goldfish-model", "skills", "egm-review"),
    );
    assert.equal(existsSync(join(fakeAgentDir, "skills", "egm-brainstorm")), true);
    assert.equal(existsSync(join(fakeAgentDir, "skills", "non-egm-helper")), false);

    // Verify starter user:model-routing appended cleanly while preserving existing prompt.
    const promptAfterFirst = readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8");
    assert.ok(promptAfterFirst.startsWith("# User base prompt\n\nKeep me.\n\n<!-- section: user:model-routing -->"));
    assert.match(promptAfterFirst, /Starter template copied from config\/user-sections\.example\.md/);

    // Second run must be idempotent on billion-context.json, APPEND_SYSTEM.md, and egm symlinks, and pull instead of clone.
    calls.length = 0;
    const second = applyCompanionStack({
      agentDir: fakeAgentDir,
      biliConfigPath: fakeBiliConfig,
      runCommand: mockRunner,
      timestamp: "2026-11-28T18-01-00Z",
    });
    assert.equal(second.biliSubagentsConfig.changed, false);
    assert.equal(second.appendSystem.changed, false);
    assert.equal(second.appendSystem.action, "preserve-existing");
    assert.equal(second.backupDir, null);
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), promptAfterFirst);
    assert.deepEqual(
      calls.find((c) => c.cmd === "git")?.args,
      ["-C", join(fakeAgentDir, "repos", "elephant-goldfish-model"), "pull", "--ff-only"],
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("--no-herdr and --no-egm omit optional companions and skip billion-context subagents config", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-companion-flags-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeBiliConfig = join(tempRoot, "billion-context.json");
    const plan = planCompanionStack({
      agentDir: fakeAgentDir,
      biliConfigPath: fakeBiliConfig,
      herdr: false,
      egm: false,
    });
    assert.deepEqual(plan.packages, CORE_COMPANION_PACKAGES);
    assert.equal(plan.biliSubagentsConfig.enabled, false);
    assert.equal(plan.biliSubagentsConfig.action, "skipped");
    assert.equal(plan.egm.enabled, false);
    assert.equal(plan.egm.action, "skipped");

    const preserved = mergeAppendSystemModelRouting(
      "<!-- section: user:model-routing -->\nCustom routing\n",
      "<!-- section: user:model-routing -->\nStarter\n",
    );
    assert.equal(preserved.changed, false);
    assert.equal(preserved.action, "preserve-existing");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
