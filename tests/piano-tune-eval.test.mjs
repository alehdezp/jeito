import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_SOCRATIC_TIMEOUT_MS,
  detectWorkspaceSeamFacts,
  evaluateRun,
  extractDroppedDoubtCandidates,
  parseCliArgs,
  parseTranscriptJsonl,
  runSocraticSelfEval,
} from "../scripts/eval/whole-quality-eval.mjs";
import { parsePromptSections } from "../extensions/guidepin/prompt-sections.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(REPO_ROOT, "scripts", "eval", "whole-quality-eval.mjs");

function initGitRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

test("whole-quality-eval: default Socratic timeout is 300_000ms and --timeout-ms CLI flag overrides cleanly", () => {
  assert.equal(DEFAULT_SOCRATIC_TIMEOUT_MS, 300_000);

  const dir = mkdtempSync(join(tmpdir(), "jeito-piano-eval-timeout-"));
  try {
    const sessionPath = join(dir, "session.jsonl");
    writeFileSync(
      sessionPath,
      [
        JSON.stringify({ type: "session", version: 3, id: "s-timeout", cwd: dir }),
        JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: "Fix bug" } }),
        JSON.stringify({
          type: "message",
          id: "a1",
          message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
        }),
      ].join("\n") + "\n",
    );

    const seenTimeouts = [];
    runSocraticSelfEval({
      sessionPath,
      ledgerPath: join(dir, "ledger.jsonl"),
      evaluatorSelfEval: "checked",
      executor: ({ timeoutMs }) => {
        seenTimeouts.push(timeoutMs);
        return { ok: true, response: "Socratic response", exitCode: 0 };
      },
    });
    assert.deepEqual(seenTimeouts, [300_000, 300_000], "default timeoutMs must be 300_000");

    const customSeen = [];
    runSocraticSelfEval({
      sessionPath,
      ledgerPath: join(dir, "ledger2.jsonl"),
      evaluatorSelfEval: "checked",
      timeoutMs: 450_000,
      executor: ({ timeoutMs }) => {
        customSeen.push(timeoutMs);
        return { ok: true, response: "Socratic response", exitCode: 0 };
      },
    });
    assert.deepEqual(customSeen, [450_000, 450_000], "explicit timeoutMs must forward to both Socratic turns");

    // CLI accepts --timeout-ms and rejects invalid values
    const okCli = spawnSync(
      process.execPath,
      [CLI_PATH, "--transcript", sessionPath, "--dry-run-socratic", "--timeout-ms", "420000", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(okCli.status, 0, `expected exit 0, stderr: ${okCli.stderr}`);

    // CLI accepts --session as a silent alias for --transcript
    assert.equal(parseCliArgs(["--session", sessionPath]).transcriptPath, sessionPath);
    assert.equal(parseCliArgs(["--transcript", "/a.jsonl", "--session", "/b.jsonl"]).transcriptPath, "/a.jsonl");
    const sessionAliasCli = spawnSync(
      process.execPath,
      [CLI_PATH, "--session", sessionPath, "--dry-run-socratic", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(sessionAliasCli.status, 0, `--session alias must exit 0, stderr: ${sessionAliasCli.stderr}`);
    const sessionAliasJson = JSON.parse(sessionAliasCli.stdout);
    assert.equal(sessionAliasJson.stage1.transcriptSummary.sessionPath, sessionPath);

    const badCli = spawnSync(
      process.execPath,
      [CLI_PATH, "--transcript", sessionPath, "--timeout-ms", "notanumber"],
      { encoding: "utf8" },
    );
    assert.notEqual(badCli.status, 0, "invalid --timeout-ms must exit non-zero");
    assert.match(badCli.stderr, /Invalid --timeout-ms/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("whole-quality-eval: detectWorkspaceSeamFacts diffs <baseRef>..HEAD on committed-checkpoint repos (recli/datagate)", () => {
  const repo = initGitRepo("jeito-piano-eval-baseref-");
  try {
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "parser.py"), "def parse(v):\n    return v\n");
    writeFileSync(join(repo, "src", "sibling_runner.py"), "from parser import parse\ndef run(x): return parse(x)\n");
    writeFileSync(join(repo, "config.yaml"), "MODE: safe\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

    // Commit checkpoint 1 + checkpoint 2 leaving working tree 100% clean (git diff HEAD is empty!)
    writeFileSync(join(repo, "src", "parser.py"), "def parse(v):\n    return v.strip()\n");
    writeFileSync(join(repo, "config.yaml"), "MODE: safe\nORPHAN_RETENTION_LIMIT: 90\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "checkpoint 1"], { cwd: repo });

    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).trim(), "");
    assert.equal(execFileSync("git", ["diff", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(), "");

    const seams = detectWorkspaceSeamFacts(repo, { baseRef: baseSha });
    assert.ok(seams.touchedFiles.includes("src/parser.py"), `expected committed src/parser.py in touchedFiles: ${JSON.stringify(seams.touchedFiles)}`);
    assert.ok(seams.touchedFiles.includes("config.yaml"));
    assert.ok(seams.modifiedProdFiles.includes("src/parser.py"));
    assert.ok(
      seams.untouchedSiblings.some((s) => s.path === "src/sibling_runner.py"),
      `expected untouched sibling src/sibling_runner.py, got ${JSON.stringify(seams.untouchedSiblings)}`,
    );
    assert.equal(seams.orphanConfigKeys.length, 1);
    assert.equal(seams.orphanConfigKeys[0].key, "ORPHAN_RETENTION_LIMIT");

    // Also verify via CLI --workspace --base-ref --json
    const cliOut = spawnSync(
      process.execPath,
      [CLI_PATH, "--workspace", repo, "--base-ref", baseSha, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cliOut.status, 0, cliOut.stderr);
    const parsed = JSON.parse(cliOut.stdout);
    assert.equal(parsed.stage1.workspaceSeamFacts.touchedFiles.length, 2);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("whole-quality-eval: broadened extractDroppedDoubtCandidates catches datagate rationalizations even across multi-wave edits", () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-piano-eval-doubts-"));
  try {
    const sessionPath = join(dir, "datagate.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "datagate-sim", cwd: dir }),
      JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: "Implement wave 1 and wave 2." } }),
      JSON.stringify({
        type: "message",
        id: "a1",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: [
                "I'm rationalizing the empty-array fallback here so we don't have to touch the schema loader.",
                "Let's keep the legacy middleware ordering so the existing auth tests pass.",
                "Skipping the negative duration edge-case test in src/wave1.ts for now because the basic test passed.",
                "Leaving the startup validation hook untouched even though it might preempt invalid CLI flags.",
                "This rests on an unverified assumption about token expiry without checking the actual refresh path.",
                "Adding an ad-hoc bypass of input validation here could fail on malformed payloads.",
              ].join(" "),
            },
            {
              type: "toolCall",
              id: "tc1",
              name: "edit",
              arguments: { input: "[src/wave1.ts#11112222]\nREPLACE MATCH:\n-a\n+b" },
            },
          ],
        },
      }),
      // Later wave edits BOTH src/wave1.ts AND an unrelated file — rationalized doubts mentioning src/wave1.ts MUST NOT be erased!
      JSON.stringify({
        type: "message",
        id: "a2",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc2",
              name: "edit",
              arguments: { input: "[src/wave1.ts#22223333]\nREPLACE MATCH:\n-b\n+b2\n\n[src/unrelated_wave2.ts#33334444]\nREPLACE MATCH:\n-c\n+d" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a3",
        message: { role: "assistant", content: [{ type: "text", text: "All done." }] },
      }),
    ];
    writeFileSync(sessionPath, lines.join("\n") + "\n");

    const parsed = parseTranscriptJsonl(sessionPath);
    const doubts = extractDroppedDoubtCandidates(parsed);
    assert.ok(doubts.length >= 5, `expected >=5 rationalized/unverified doubts, got ${doubts.length}: ${JSON.stringify(doubts)}`);
    const cues = new Set(doubts.map((d) => d.cue));
    assert.ok(cues.has("rationalization"), `missing rationalization cue in ${[...cues]}`);
    assert.ok(cues.has("keep_so_pass"), `missing keep_so_pass cue in ${[...cues]}`);
    assert.ok(cues.has("skip_test"), `missing skip_test cue in ${[...cues]}`);
    const skipDoubt = doubts.find((d) => d.cue === "skip_test");
    assert.ok(skipDoubt, "rationalized skip_test doubt mentioning src/wave1.ts must NOT be erased by later edit to src/wave1.ts");
    assert.equal(skipDoubt.status, "rationalized_or_unverified_doubt");
    assert.equal(skipDoubt.subsequentlyEdited, true);
    assert.ok(skipDoubt.referencedEntities.includes("src/wave1.ts"));
    assert.ok(cues.has("leaving_untouched"), `missing leaving_untouched cue in ${[...cues]}`);
    assert.ok(cues.has("without_verifying") || cues.has("assumption_risk"), `missing unverified assumption cue in ${[...cues]}`);
    assert.ok(doubts.length <= 40, "dropped doubt candidates must stay bounded");

    const report = evaluateRun({ transcriptPath: sessionPath });
    assert.ok(report.stage1.droppedDoubtCandidates.length >= 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config/SYSTEM.md and config/APPEND_SYSTEM.md anchor Cold-Eye Diff Check & multi-wave cohesion with valid jeito_rev", () => {
  const systemMd = readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8");
  const appendMd = readFileSync(join(REPO_ROOT, "config", "APPEND_SYSTEM.md"), "utf8");

  assert.match(systemMd, /Cold-Eye Diff Check/i);
  assert.match(systemMd, /Multi-Wave Cohesion/i);
  assert.match(systemMd, /preempt existing CLI validation/i);

  const parsed = parsePromptSections(appendMd);
  assert.equal(parsed.jeitoRev, parsed.bodyRev, "config/APPEND_SYSTEM.md jeito_rev must match computeBodyRev(body)");
  assert.match(appendMd, /Cold-Eye Diff Check/i);
  assert.match(appendMd, /preempt CLI validation/i);
});
