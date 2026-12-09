import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  REPO_ROOT,
  STAGED_EXTENSIONS,
  applyActivation,
  ensureIdleHibernatePiSup,
  planActivation,
  rollbackActivation,
} from "../scripts/activate-live.mjs";

const SCRIPT_PATH = join(REPO_ROOT, "scripts", "activate-live.mjs");

function resolveGlobalPiLoaderPath() {
  const candidates = [
    process.env.PI_PACKAGE_ROOT ? join(process.env.PI_PACKAGE_ROOT, "dist", "index.js") : null,
    resolve(dirname(process.execPath), "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js"),
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

async function loadOptionalPiSdk() {
  const loaderPath = resolveGlobalPiLoaderPath();
  if (loaderPath) {
    try {
      return await import(pathToFileURL(loaderPath).href);
    } catch {}
  }
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch {
    return null;
  }
}

test("activate-live --dry-run, --apply (preserves existing APPEND_SYSTEM.md, stages all 10 extensions), and --rollback", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-activate-live-test-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeReleaseRoot = join(tempRoot, "releases");
    mkdirSync(fakeAgentDir, { recursive: true });

    // Simulate an auto-discovered legacy apadron-pi checkout inside agentDir/extensions/apadron-pi
    const legacyAutoDir = join(fakeAgentDir, "extensions", "apadron-pi");
    mkdirSync(legacyAutoDir, { recursive: true });
    writeFileSync(
      join(legacyAutoDir, "package.json"),
      JSON.stringify({ pi: { extensions: ["./extensions/guidepin/index.ts", "./extensions/shell/index.ts"] } }),
    );

    const origSettings = `${JSON.stringify({
      defaultProvider: "anthropic",
      packages: [
        "/Users/example/unrelated-plugin",
        "/Users/example/.pi/agent/extensions/apadron-pi",
        { source: REPO_ROOT, extensions: ["-extensions/codeweave-pi/index.ts"] },
        "/Users/example/.local/share/jeito/codeweave-pi/releases/v5-old/jeito-codeweave-pi",
      ],
    }, null, 2)}\n`;
    const customAppend = "---\njeito_rev: \"CUSTOM01\"\n---\n\n<!-- section: user:personal -->\nKeep my prompt intact!\n";
    const origToolYaml = "routing:\n  native:\n    - gemini-4^\n";
    const origAgentsMd = [
      "# User standing notes",
      "",
      "Preserve every word of this user section.",
      "",
      "<!-- lean-ctx-rules -->",
      "OUTPUT STYLE: concise",
      "<!-- /lean-ctx-rules -->",
      "",
    ].join("\n");

    writeFileSync(join(fakeAgentDir, "settings.json"), origSettings);
    writeFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), customAppend);
    writeFileSync(join(fakeAgentDir, "tool.yaml"), origToolYaml);
    writeFileSync(join(fakeAgentDir, "AGENTS.md"), origAgentsMd);

    // 1. --dry-run must NOT mutate any file and must plan preserve-existing for APPEND_SYSTEM.md
    const dryRes = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--dry-run", "--agent-dir", fakeAgentDir, "--release-root", fakeReleaseRoot, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(dryRes.status, 0, `dry-run failed: ${dryRes.stderr}`);
    const dryPlan = JSON.parse(dryRes.stdout);
    assert.equal(dryPlan.mode, "dry-run");
    assert.equal(dryPlan.releaseDir, join(fakeReleaseRoot, `v5-${dryPlan.sha}`, "jeito"));
    const dryAppendAction = dryPlan.fileActions.find((f) => f.name === "APPEND_SYSTEM.md");
    assert.equal(dryAppendAction?.action, "preserve-existing");
    assert.equal(dryAppendAction?.changed, false);
    assert.equal(existsSync(dryPlan.releaseDir), false, "dry-run must not stage release");
    assert.equal(existsSync(dryPlan.backupDir), false, "dry-run must not create backup");
    assert.equal(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"), origSettings);
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), customAppend);

    // 2. --apply stages full 9-extension aggregate into releaseRoot/v5-<sha>/jeito and preserves existing APPEND_SYSTEM.md
    const applyRes = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--apply", "--agent-dir", fakeAgentDir, "--release-root", fakeReleaseRoot, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(applyRes.status, 0, `apply failed: ${applyRes.stderr}`);
    const applied = JSON.parse(applyRes.stdout);
    assert.equal(applied.mode, "apply");
    assert.equal(applied.releaseDir, join(fakeReleaseRoot, `v5-${applied.sha}`, "jeito"));
    assert.ok(existsSync(join(applied.backupDir, "manifest.json")), "backup manifest must exist");

    // Existing APPEND_SYSTEM.md MUST be preserved verbatim!
    assert.equal(
      readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"),
      customAppend,
      "existing APPEND_SYSTEM.md must NEVER be overwritten without --reset-append-system",
    );

    // Verify staged root layout (including Piece-2 config/SYSTEM.md + 4 docs/playbooks/*.md)
    for (const rootItem of [
      "package.json",
      "README.md",
      "LICENSE",
      "config/SYSTEM.md",
      "config/APPEND_SYSTEM.md",
      "config/tool.yaml",
      "docs/playbooks/code-and-debugging.md",
      "docs/playbooks/browser-and-ui.md",
      "docs/playbooks/research-and-vaults.md",
      "docs/playbooks/shell-frames-and-teams.md",
      "skills",
      "shared",
    ]) {
      assert.ok(existsSync(join(applied.releaseDir, rootItem)), `staged aggregate must include ${rootItem}`);
    }
    assert.equal(
      readFileSync(join(fakeAgentDir, "SYSTEM.md"), "utf8"),
      readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8"),
      "SYSTEM.md must be staged cleanly into agentDir on --apply",
    );

    // Verify all 10 extensions are staged
    for (const ext of STAGED_EXTENSIONS) {
      assert.ok(existsSync(join(applied.releaseDir, "extensions", ext, "package.json")), `staged aggregate must include extensions/${ext}/package.json`);
    }
    assert.equal(STAGED_EXTENSIONS.length, 10);

    // Verify codeweave-pi specifics (no Rust target/, self-contained native/analysis + pi-nav artifacts)
    assert.equal(
      existsSync(join(applied.releaseDir, "extensions", "codeweave-pi", "native", "pi-nav", "target")),
      false,
      "multi-GB Rust target/ must NEVER be staged",
    );
    assert.ok(existsSync(join(applied.releaseDir, "extensions", "codeweave-pi", "src", "core", "frozen-project-map.ts")));
    assert.equal(existsSync(join(applied.releaseDir, "extensions", "codeweave-pi", "native", "analysis")), false, "retired native/analysis must not be staged");
    assert.equal(lstatSync(join(applied.releaseDir, "extensions", "codeweave-pi", "native", "pi-nav")).isSymbolicLink(), false);
    if (existsSync(join(REPO_ROOT, "extensions", "codeweave-pi", "native", "pi-nav", "artifacts.json"))) {
      assert.ok(existsSync(join(applied.releaseDir, "extensions", "codeweave-pi", "native", "pi-nav", "artifacts.json")));
    }

    // Verify shell .runtime is staged
    if (existsSync(join(REPO_ROOT, "extensions", "shell", ".runtime", ".ready"))) {
      assert.ok(existsSync(join(applied.releaseDir, "extensions", "shell", ".runtime", ".ready")), "shell/.runtime must be staged");
    }

    // Verify websift specifics
    for (const wsItem of ["src", "skills", "docs", "scripts", "vendor.manifest.json"]) {
      assert.ok(existsSync(join(applied.releaseDir, "extensions", "websift", wsItem)), `websift must include ${wsItem}`);
    }

    // Verify guidepin new prompt-sections.ts is staged
    assert.ok(existsSync(join(applied.releaseDir, "extensions", "guidepin", "prompt-sections.ts")));

    // Verify hoisted runtime deps from across root + all 9 workspaces are staged in root node_modules
    for (const dep of ["yaml", "diff", "js-tiktoken", "typebox", "better-result", "@ff-labs/fff-node", "linkedom", "turndown", "p-limit", "whatwg-url", "tr46", "webidl-conversions"]) {
      assert.ok(
        existsSync(join(applied.releaseDir, "node_modules", dep, "package.json")),
        `staged aggregate root node_modules must include ${dep}`,
      );
    }
    assert.equal(
      existsSync(join(applied.releaseDir, "node_modules", "@earendil-works", "pi-tui")),
      false,
      "host peer @earendil-works/pi-tui must NEVER be bundled into staged node_modules",
    );

    // Verify reconciled settings.json points at the SINGLE staged aggregate release (not editable repoRoot!)
    const nextSettings = JSON.parse(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"));
    assert.equal(nextSettings.defaultProvider, "anthropic");
    assert.deepEqual(nextSettings.packages, ["/Users/example/unrelated-plugin", applied.releaseDir]);
    assert.equal(nextSettings.codemode?.mode, "on");
    assert.ok(nextSettings.extensions.includes("-builtin:codemode"));
    assert.ok(
      nextSettings.extensions.includes(`-${resolve(legacyAutoDir, "extensions/guidepin/index.ts")}`),
      "auto-discovered legacy apadron-pi extensions must be explicitly disabled",
    );

    // Verify AGENTS.md stripped lean-ctx-rules while preserving user notes
    const nextAgents = readFileSync(join(fakeAgentDir, "AGENTS.md"), "utf8");
    assert.match(nextAgents, /Preserve every word of this user section\./);
    assert.equal(nextAgents.includes("lean-ctx-rules"), false);

    // Verify Pi's real DefaultPackageManager resolves ALL 9 extensions from the single staged aggregate dir!
    const piSdk = await loadOptionalPiSdk();
    if (piSdk?.DefaultPackageManager && piSdk?.SettingsManager) {
      const pmSettings = piSdk.SettingsManager.inMemory(
        { packages: [applied.releaseDir] },
        { projectTrusted: false },
      );
      const pm = new piSdk.DefaultPackageManager({
        cwd: fakeAgentDir,
        agentDir: fakeAgentDir,
        settingsManager: pmSettings,
      });
      const resolved = await pm.resolve();
      const enabledExts = resolved.extensions.filter((e) => e.enabled).map((e) => e.path);
      assert.equal(enabledExts.length, 10, `expected all 10 extensions from staged aggregate, got ${JSON.stringify(enabledExts)}`);
      for (const extPath of enabledExts) {
        assert.ok(extPath.startsWith(applied.releaseDir), `extension must load from staged aggregate, not worktree: ${extPath}`);
      }
      if (typeof piSdk.discoverAndLoadExtensions === "function") {
        const cleanLoadDir = join(tempRoot, "clean-pi-load");
        mkdirSync(cleanLoadDir, { recursive: true });
        const loaded = await piSdk.discoverAndLoadExtensions(enabledExts, cleanLoadDir, cleanLoadDir);
        assert.equal(
          loaded.errors.length,
          0,
          `all 10 staged extensions must load cleanly without errors, got: ${JSON.stringify(loaded.errors)}`,
        );
        assert.equal(
          loaded.extensions.length,
          10,
          `expected 10 loaded extensions, got ${loaded.extensions.length}`,
        );
      }
    }

    // 3. --rollback restores all managed files byte-for-byte and removes newly created SYSTEM.md!
    const rbRes = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--rollback", applied.backupDir, "--agent-dir", fakeAgentDir, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(rbRes.status, 0, `rollback failed: ${rbRes.stderr}`);
    assert.equal(readFileSync(join(fakeAgentDir, "settings.json"), "utf8"), origSettings);
    assert.equal(existsSync(join(fakeAgentDir, "SYSTEM.md")), false, "rollback must remove newly created SYSTEM.md");
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), customAppend);
    assert.equal(readFileSync(join(fakeAgentDir, "tool.yaml"), "utf8"), origToolYaml);
    assert.equal(readFileSync(join(fakeAgentDir, "AGENTS.md"), "utf8"), origAgentsMd);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("activate-live creates APPEND_SYSTEM.md when missing, supports --reset-append-system with backup/rollback", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-activate-append-test-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeReleaseRoot = join(tempRoot, "releases");
    mkdirSync(fakeAgentDir, { recursive: true });

    // Case A: APPEND_SYSTEM.md does not exist yet -> plan reports create, apply creates it, rollback removes it
    const planCreate = planActivation({ agentDir: fakeAgentDir, releaseRoot: fakeReleaseRoot });
    const createAction = planCreate.fileActions.find((f) => f.name === "APPEND_SYSTEM.md");
    assert.equal(createAction?.action, "create");
    assert.equal(createAction?.changed, true);

    const appliedCreate = applyActivation({
      agentDir: fakeAgentDir,
      releaseRoot: fakeReleaseRoot,
      allowMissingShellRuntime: true,
      ensureShellRuntime: () => ({ status: "already-ready" }),
    });
    const upstreamAppend = readFileSync(join(REPO_ROOT, "config", "APPEND_SYSTEM.md"), "utf8");
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), upstreamAppend);

    rollbackActivation(appliedCreate.backupDir, { agentDir: fakeAgentDir });
    assert.equal(existsSync(join(fakeAgentDir, "APPEND_SYSTEM.md")), false, "rollback must remove newly created APPEND_SYSTEM.md");

    // Case B: APPEND_SYSTEM.md exists + --reset-append-system -> backs up first, overwrites, rollback restores custom bytes!
    const customAppend = "<!-- section: user:custom -->\nDo not lose this on rollback!\n";
    writeFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), customAppend);

    const planReset = planActivation({
      agentDir: fakeAgentDir,
      releaseRoot: fakeReleaseRoot,
      resetAppendSystem: true,
    });
    const resetAction = planReset.fileActions.find((f) => f.name === "APPEND_SYSTEM.md");
    assert.equal(resetAction?.action, "reset");
    assert.equal(resetAction?.changed, true);

    const resetRes = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--apply",
        "--reset-append-system",
        "--agent-dir",
        fakeAgentDir,
        "--release-root",
        fakeReleaseRoot,
        "--allow-missing-shell-runtime",
        "--json",
      ],
      { encoding: "utf8" },
    );
    assert.equal(resetRes.status, 0, `reset apply failed: ${resetRes.stderr}`);
    const appliedReset = JSON.parse(resetRes.stdout);
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), upstreamAppend);
    assert.equal(readFileSync(join(appliedReset.backupDir, "APPEND_SYSTEM.md"), "utf8"), customAppend);

    rollbackActivation(appliedReset.backupDir, { agentDir: fakeAgentDir });
    assert.equal(readFileSync(join(fakeAgentDir, "APPEND_SYSTEM.md"), "utf8"), customAppend);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("activate-live refuses escaping symlinks, missing shell runtime preflight, and corrupt/traversal rollbacks", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-activate-sec-test-"));
  try {
    const outsideSecret = join(tempRoot, "outside-secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET");

    // 1. Escaping symlink inside repoRoot is refused before publishing release
    const fakeRepo = join(tempRoot, "fake-repo");
    mkdirSync(join(fakeRepo, "extensions", "codeweave-pi", "src"), { recursive: true });
    mkdirSync(join(fakeRepo, "config"), { recursive: true });
    writeFileSync(join(fakeRepo, "package.json"), JSON.stringify({ pi: { extensions: ["./extensions/codeweave-pi/index.ts"] } }));
    writeFileSync(join(fakeRepo, "config", "APPEND_SYSTEM.md"), "# append\n");
    writeFileSync(join(fakeRepo, "config", "tool.yaml"), "routing: {}\n");
    writeFileSync(join(fakeRepo, "extensions", "codeweave-pi", "package.json"), JSON.stringify({ name: "cw" }));
    writeFileSync(join(fakeRepo, "extensions", "codeweave-pi", "index.ts"), "export default function() {}\n");
    symlinkSync(outsideSecret, join(fakeRepo, "extensions", "codeweave-pi", "src", "escape.txt"));

    const agentDir = join(tempRoot, "agent");
    mkdirSync(agentDir, { recursive: true });
    assert.throws(
      () => applyActivation({
        repoRoot: fakeRepo,
        agentDir,
        releaseRoot: join(tempRoot, "bad-releases"),
        ensureShellRuntime: () => ({ status: "already-ready" }),
      }),
      /escaping release source root/i,
    );

    // 2. Missing shell LeanCTX runtime aborts preflight before mutating any file
    const guardedAgentDir = join(tempRoot, "guarded-agent");
    mkdirSync(guardedAgentDir, { recursive: true });
    writeFileSync(join(guardedAgentDir, "settings.json"), '{"sentinel":"untouched"}\n');
    assert.throws(
      () => applyActivation({
        agentDir: guardedAgentDir,
        releaseRoot: join(tempRoot, "guarded-releases"),
        backupRoot: join(tempRoot, "guarded-backups"),
        ensureShellRuntime: () => ({ status: "missing", reason: "lean-ctx binary absent" }),
      }),
      /Preflight failed: shell LeanCTX runtime is missing.*npm --prefix extensions\/shell run setup:lean-ctx.*--allow-missing-shell-runtime/i,
    );
    assert.equal(readFileSync(join(guardedAgentDir, "settings.json"), "utf8"), '{"sentinel":"untouched"}\n');
    assert.equal(existsSync(join(guardedAgentDir, "APPEND_SYSTEM.md")), false);
    assert.equal(existsSync(join(tempRoot, "guarded-backups")), false);

    // 3. Corrupt backup checksum & traversal manifest are rejected in rollback preflight before mutating disk
    const applied = applyActivation({
      agentDir: guardedAgentDir,
      releaseRoot: join(tempRoot, "guarded-releases"),
      backupRoot: join(tempRoot, "guarded-backups"),
      allowMissingShellRuntime: true,
      ensureShellRuntime: () => ({ status: "missing", reason: "lean-ctx binary absent" }),
    });
    const settingsAfterApply = readFileSync(join(guardedAgentDir, "settings.json"), "utf8");

    const corruptBackupDir = join(tempRoot, "corrupt-backup");
    cpSync(applied.backupDir, corruptBackupDir, { recursive: true });
    writeFileSync(join(corruptBackupDir, "settings.json"), "CORRUPTED\n");
    assert.throws(
      () => rollbackActivation(corruptBackupDir, { agentDir: guardedAgentDir }),
      /checksum mismatch/i,
    );
    assert.equal(readFileSync(join(guardedAgentDir, "settings.json"), "utf8"), settingsAfterApply);

    const traversalBackupDir = join(tempRoot, "traversal-backup");
    cpSync(applied.backupDir, traversalBackupDir, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(traversalBackupDir, "manifest.json"), "utf8"));
    manifest.files[0].name = "../escaped.json";
    writeFileSync(join(traversalBackupDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    assert.throws(
      () => rollbackActivation(traversalBackupDir, { agentDir: guardedAgentDir }),
      /allowlist/i,
    );
    assert.equal(existsSync(join(tempRoot, "escaped.json")), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("applyActivation rolls back all managed files cleanly when a write fails mid-flight", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-activate-tx-test-"));
  try {
    const agentDir = join(tempRoot, "agent");
    const releaseRoot = join(tempRoot, "releases");
    const backupRoot = join(tempRoot, "backups");
    mkdirSync(agentDir, { recursive: true });

    const origSettings = '{"sentinel":"before-partial-write"}\n';
    const origToolYaml = "routing:\n  native:\n    - original\n";
    writeFileSync(join(agentDir, "settings.json"), origSettings);
    writeFileSync(join(agentDir, "tool.yaml"), origToolYaml);

    assert.throws(
      () => applyActivation({
        agentDir,
        releaseRoot,
        backupRoot,
        ensureShellRuntime: () => ({ status: "already-ready" }),
        writeManagedFile(targetPath, data) {
          if (targetPath.endsWith("tool.yaml")) {
            throw new Error("simulated disk full on tool.yaml");
          }
          writeFileSync(targetPath, data);
        },
      }),
      /simulated disk full on tool\.yaml/,
    );

    // settings.json and tool.yaml must be restored verbatim, and newly created SYSTEM.md & APPEND_SYSTEM.md must be removed!
    assert.equal(readFileSync(join(agentDir, "settings.json"), "utf8"), origSettings);
    assert.equal(readFileSync(join(agentDir, "tool.yaml"), "utf8"), origToolYaml);
    assert.equal(existsSync(join(agentDir, "SYSTEM.md")), false);
    assert.equal(existsSync(join(agentDir, "APPEND_SYSTEM.md")), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("activate-live CLI executes when invoked through a symlinked directory path", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-activate-symlink-test-"));
  try {
    const symlinkRepo = join(tempRoot, "symlinked-repo");
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeReleaseRoot = join(tempRoot, "releases");
    mkdirSync(fakeAgentDir, { recursive: true });
    symlinkSync(REPO_ROOT, symlinkRepo);

    const symlinkScript = join(symlinkRepo, "scripts", "activate-live.mjs");
    const res = spawnSync(
      process.execPath,
      [symlinkScript, "--dry-run", "--agent-dir", fakeAgentDir, "--release-root", fakeReleaseRoot, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, `symlinked activate-live failed: ${res.stderr}`);
    assert.ok(res.stdout.trim().length > 0, "symlinked activate-live must not silently exit without executing main()");
    const plan = JSON.parse(res.stdout);
    assert.equal(plan.mode, "dry-run");
    assert.equal(plan.agentDir, fakeAgentDir);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("activate-live updates existing SYSTEM.md while preserving <!-- section: user:* --> blocks and rolls back verbatim", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-activate-system-user-test-"));
  try {
    const fakeAgentDir = join(tempRoot, "agent");
    const fakeReleaseRoot = join(tempRoot, "releases");
    mkdirSync(fakeAgentDir, { recursive: true });
    const origSystem = "# Previous SYSTEM\n\n<!-- section: user:local-guard -->\nAlways keep this host-local rule.\n\n<!-- section: kit:companion-stack -->\nKeep companion overlay.\n";
    writeFileSync(join(fakeAgentDir, "SYSTEM.md"), origSystem);

    const applied = applyActivation({
      agentDir: fakeAgentDir,
      releaseRoot: fakeReleaseRoot,
      allowMissingShellRuntime: true,
      ensureShellRuntime: () => ({ status: "already-ready" }),
    });
    const updatedSystem = readFileSync(join(fakeAgentDir, "SYSTEM.md"), "utf8");
    const expectedHeader = readFileSync(join(REPO_ROOT, "config", "SYSTEM.md"), "utf8").split(/\r?\n/)[0];
    assert.ok(updatedSystem.startsWith(expectedHeader), "updated SYSTEM.md must start with upstream config/SYSTEM.md header");
    assert.ok(updatedSystem.includes("Hard Checks"), "updated SYSTEM.md must include Byte-0 Hard Checks");
    assert.equal(existsSync(join(applied.releaseDir, "roles", "council-inventor.md")), true, "staged release must include roles/council-inventor.md");
    assert.ok(updatedSystem.includes("Always keep this host-local rule."), "existing user:* section body must be preserved");
    assert.ok(updatedSystem.includes("<!-- section: kit:companion-stack -->"), "existing kit:* section marker must be preserved");
    assert.ok(updatedSystem.includes("Keep companion overlay."), "existing kit:* section body must be preserved");

    rollbackActivation(applied.backupDir, { agentDir: fakeAgentDir });
    assert.equal(readFileSync(join(fakeAgentDir, "SYSTEM.md"), "utf8"), origSystem, "rollback must restore previous SYSTEM.md verbatim");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("ensureIdleHibernatePiSup compiles missing pi-sup during staging preflight (best-effort)", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "jeito-pi-sup-preflight-"));
  try {
    const extDir = join(tempRoot, "extensions", "idle-hibernate");
    mkdirSync(extDir, { recursive: true });
    const res = ensureIdleHibernatePiSup(tempRoot, { silent: true });
    if (process.platform === "win32") {
      assert.equal(res.status, "skipped");
    } else {
      assert.equal(res.status, "built", `expected pi-sup preflight to compile missing binary, got: ${JSON.stringify(res)}`);
      assert.equal(existsSync(join(extDir, "bin", "pi-sup")), true);
      const second = ensureIdleHibernatePiSup(tempRoot, { silent: true });
      assert.equal(second.status, "ready");
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
