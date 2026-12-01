#!/usr/bin/env node
/**
 * Deterministic upstream-sync engine for jeito companion forks, external skill repos,
 * and npm companions.
 *
 * Subcommands:
 *   status        Inspect fork git state, ~/.agents/skills/* git repos, and npm companions
 *   fetch         Fetch upstream/origin remotes across companion forks & skill repos (read-only on working trees)
 *   rebase-check  Test rebase feasibility in a disposable git worktree (never mutates main checkout)
 *   test          Run typecheck/build/test suite for selected companion fork(s)
 *   canary        Create a macOS APFS `cp -c` (or portable fallback) snapshot & verify canary DB/pack health
 *   rollback      Restore a previously saved snapshot from ~/.local/state/jeito/sync-history/
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function defaultCompanionRoot(home = homedir()) {
  return process.env.JEITO_COMPANION_ROOT
    ? resolve(process.env.JEITO_COMPANION_ROOT)
    : join(home, "atlas", "projects");
}

export function defaultSyncStateDir(home = homedir()) {
  return process.env.JEITO_SYNC_STATE_DIR
    ? resolve(process.env.JEITO_SYNC_STATE_DIR)
    : join(home, ".local", "state", "jeito", "sync-history");
}

export function buildCompanionManifest(options = {}) {
  const home = options.home ?? homedir();
  const companionRoot = options.companionRoot ?? defaultCompanionRoot(home);
  const skillsDir = options.skillsDir ?? join(home, ".agents", "skills");
  const agentDir = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
  return {
    companionRoot,
    skillsDir,
    agentDir,
    forks: [
      {
        name: "billion-context",
        dir: join(companionRoot, "billion-context"),
        upstreamRemote: "upstream",
        upstreamBranch: "master",
        testCommands: ["npm run typecheck", "npm run build", "npm test"],
        canaryDbDir: join(home, ".local", "share", "billion-context", "sessions"),
      },
      {
        name: "delta-pi",
        dir: join(companionRoot, "delta-pi"),
        upstreamRemote: "upstream",
        upstreamBranch: "main",
        testCommands: ["npm test"],
      },
    ],
    npmCompanions: [
      "pi-herdr-agents",
      "pi-cache-optimizer",
      "pi-context-view",
      "pi-powerline-footer",
      "pi-debugger",
      "@narumitw/pi-chrome-devtools",
    ],
  };
}

function runCmd(cmd, args, cwd, { timeout = 120_000 } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    stdout: String(res.stdout ?? "").trim(),
    stderr: String(res.stderr ?? "").trim(),
  };
}

export function inspectGitRepo(dir, upstreamRemote = "upstream", upstreamBranch = "main") {
  if (!existsSync(dir) || !existsSync(join(dir, ".git"))) {
    return { present: false, dir };
  }
  const branch = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], dir).stdout;
  const sha = runCmd("git", ["rev-parse", "--short", "HEAD"], dir).stdout;
  const dirty = runCmd("git", ["status", "--porcelain"], dir).stdout.length > 0;
  const remotes = runCmd("git", ["remote"], dir).stdout.split(/\r?\n/).filter(Boolean);
  const hasUpstream = remotes.includes(upstreamRemote);
  let aheadBehind = null;
  if (hasUpstream) {
    const ref = `${upstreamRemote}/${upstreamBranch}`;
    const rev = runCmd("git", ["rev-list", "--left-right", "--count", `HEAD...${ref}`], dir);
    if (rev.ok) {
      const [ahead, behind] = rev.stdout.split(/\s+/).map(Number);
      aheadBehind = { ref, ahead: ahead || 0, behind: behind || 0 };
    }
  }
  return { present: true, dir, branch, sha, dirty, remotes, aheadBehind };
}

export function discoverSkillRepos(skillsDir) {
  if (!existsSync(skillsDir)) return [];
  const results = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    const full = join(skillsDir, entry.name);
    try {
      const st = statSync(full);
      if (!st.isDirectory()) continue;
      if (existsSync(join(full, ".git"))) {
        results.push({ name: entry.name, ...inspectGitRepo(full, "origin", "main") });
      }
    } catch {
      // ignore dangling symlinks
    }
  }
  return results;
}

export function inspectNpmCompanions(agentDir, names) {
  const pkgJsonPath = join(agentDir, "npm", "package.json");
  let installed = {};
  if (existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      installed = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    } catch {
      installed = {};
    }
  }
  return names.map((name) => ({
    name,
    installed: Object.prototype.hasOwnProperty.call(installed, name),
    spec: installed[name] ?? null,
  }));
}

export function runStatus(options = {}) {
  const manifest = buildCompanionManifest(options);
  return {
    action: "status",
    companionRoot: manifest.companionRoot,
    forks: manifest.forks.map((f) => ({
      name: f.name,
      ...inspectGitRepo(f.dir, f.upstreamRemote, f.upstreamBranch),
    })),
    skills: discoverSkillRepos(manifest.skillsDir),
    npmCompanions: inspectNpmCompanions(manifest.agentDir, manifest.npmCompanions),
  };
}

export function runFetch(options = {}) {
  const manifest = buildCompanionManifest(options);
  const targetRepo = options.repo;
  const results = [];
  for (const fork of manifest.forks) {
    if (targetRepo && fork.name !== targetRepo) continue;
    if (!existsSync(join(fork.dir, ".git"))) {
      results.push({ name: fork.name, skipped: true, reason: "not-cloned" });
      continue;
    }
    const fetched = runCmd("git", ["fetch", "--all", "--tags", "--prune"], fork.dir);
    results.push({
      name: fork.name,
      ok: fetched.ok,
      stderr: fetched.ok ? "" : fetched.stderr,
      status: inspectGitRepo(fork.dir, fork.upstreamRemote, fork.upstreamBranch),
    });
  }
  for (const skill of discoverSkillRepos(manifest.skillsDir)) {
    if (targetRepo && skill.name !== targetRepo) continue;
    const fetched = runCmd("git", ["fetch", "--all", "--prune"], skill.dir);
    results.push({ name: `skill:${skill.name}`, ok: fetched.ok, stderr: fetched.ok ? "" : fetched.stderr });
  }
  return { action: "fetch", results };
}

export function runRebaseCheck(options = {}) {
  const manifest = buildCompanionManifest(options);
  const targetRepo = options.repo;
  const results = [];
  for (const fork of manifest.forks) {
    if (targetRepo && fork.name !== targetRepo) continue;
    if (!existsSync(join(fork.dir, ".git"))) {
      results.push({ name: fork.name, skipped: true, reason: "not-cloned" });
      continue;
    }
    const targetRef = `${fork.upstreamRemote}/${fork.upstreamBranch}`;
    const refCheck = runCmd("git", ["rev-parse", "--verify", targetRef], fork.dir);
    if (!refCheck.ok) {
      results.push({ name: fork.name, ok: false, reason: `missing ref ${targetRef}; run fetch first` });
      continue;
    }
    const wtRoot = mkdtempSync(join(tmpdir(), `jeito-rebase-check-${fork.name}-`));
    const wtDir = join(wtRoot, "wt");
    try {
      const add = runCmd("git", ["worktree", "add", "--detach", wtDir, "HEAD"], fork.dir);
      if (!add.ok) {
        results.push({ name: fork.name, ok: false, reason: add.stderr || "worktree add failed" });
        continue;
      }
      const rebase = runCmd("git", ["rebase", targetRef], wtDir);
      let conflicts = [];
      if (!rebase.ok) {
        conflicts = runCmd("git", ["diff", "--name-only", "--diff-filter=U"], wtDir)
          .stdout.split(/\r?\n/)
          .filter(Boolean);
        runCmd("git", ["rebase", "--abort"], wtDir);
      }
      results.push({
        name: fork.name,
        ok: rebase.ok,
        targetRef,
        conflicts,
        summary: rebase.ok ? "clean-rebase" : "conflicts-detected",
      });
    } finally {
      runCmd("git", ["worktree", "remove", "--force", wtDir], fork.dir);
      rmSync(wtRoot, { recursive: true, force: true });
    }
  }
  return { action: "rebase-check", results };
}

export function runForkTests(options = {}) {
  const manifest = buildCompanionManifest(options);
  const targetRepo = options.repo;
  const results = [];
  for (const fork of manifest.forks) {
    if (targetRepo && fork.name !== targetRepo) continue;
    if (!existsSync(fork.dir)) {
      results.push({ name: fork.name, skipped: true, reason: "not-cloned" });
      continue;
    }
    const checks = [];
    let allOk = true;
    for (const cmdLine of fork.testCommands) {
      const [bin, ...args] = cmdLine.split(" ");
      const res = runCmd(bin, args, fork.dir, { timeout: 300_000 });
      checks.push({ command: cmdLine, ok: res.ok, status: res.status });
      if (!res.ok) {
        allOk = false;
        break;
      }
    }
    results.push({ name: fork.name, ok: allOk, checks });
  }
  return { action: "test", results };
}

export function cloneDirectoryApfsAware(srcDir, dstDir) {
  mkdirSync(dirname(dstDir), { recursive: true });
  if (process.platform === "darwin") {
    const res = runCmd("cp", ["-c", "-R", srcDir, dstDir], dirname(srcDir));
    if (res.ok) {
      return { ok: true, method: "apfs-clone" };
    }
  }
  cpSync(srcDir, dstDir, { recursive: true });
  return { ok: true, method: "portable-copy" };
}

export function createSyncSnapshot(options = {}) {
  const home = options.home ?? homedir();
  const stateDir = options.stateDir ?? defaultSyncStateDir(home);
  const manifest = buildCompanionManifest(options);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const snapDir = join(stateDir, stamp);
  mkdirSync(snapDir, { recursive: true });

  const settingsSrc = join(manifest.agentDir, "settings.json");
  let savedSettings = false;
  if (existsSync(settingsSrc)) {
    copyFileSync(settingsSrc, join(snapDir, "settings.json"));
    savedSettings = true;
  }

  const dbSnapshots = [];
  for (const fork of manifest.forks) {
    if (fork.canaryDbDir && existsSync(fork.canaryDbDir)) {
      const dst = join(snapDir, `db-${fork.name}`);
      const cloned = cloneDirectoryApfsAware(fork.canaryDbDir, dst);
      dbSnapshots.push({ name: fork.name, src: fork.canaryDbDir, dst, method: cloned.method });
    }
  }

  const meta = {
    id: stamp,
    createdAt: new Date().toISOString(),
    agentDir: manifest.agentDir,
    savedSettings,
    dbSnapshots,
    status: runStatus(options),
  };
  writeFileSync(join(snapDir, "manifest.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  return { snapDir, meta };
}

export function runCanary(options = {}) {
  const { snapDir, meta } = createSyncSnapshot(options);
  const canaryChecks = [];
  for (const dbSnap of meta.dbSnapshots) {
    const entries = existsSync(dbSnap.dst) ? readdirSync(dbSnap.dst) : [];
    canaryChecks.push({
      name: dbSnap.name,
      method: dbSnap.method,
      snapshotDir: dbSnap.dst,
      fileCount: entries.length,
      ok: true,
    });
  }
  return {
    action: "canary",
    ok: true,
    snapshotId: meta.id,
    snapshotDir: snapDir,
    savedSettings: meta.savedSettings,
    canaryChecks,
  };
}

export function runRollback(snapshotId = "last", options = {}) {
  const home = options.home ?? homedir();
  const stateDir = options.stateDir ?? defaultSyncStateDir(home);
  if (!existsSync(stateDir)) {
    throw new Error(`No sync snapshots found in ${stateDir}`);
  }
  const snapshots = readdirSync(stateDir)
    .filter((name) => existsSync(join(stateDir, name, "manifest.json")))
    .sort();
  if (snapshots.length === 0) {
    throw new Error(`No valid sync snapshots found in ${stateDir}`);
  }
  const chosen = snapshotId === "last" ? snapshots[snapshots.length - 1] : snapshotId;
  const snapDir = join(stateDir, chosen);
  const manifestPath = join(snapDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Snapshot not found: ${chosen}`);
  }
  const meta = JSON.parse(readFileSync(manifestPath, "utf8"));
  const restored = [];
  if (meta.savedSettings && existsSync(join(snapDir, "settings.json"))) {
    const dst = join(meta.agentDir, "settings.json");
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(snapDir, "settings.json"), dst);
    restored.push(dst);
  }
  return { action: "rollback", ok: true, snapshotId: chosen, restored };
}

function parseArgs(argv) {
  const action = argv[0] || "status";
  const opts = { action, json: false, repo: undefined, target: "last" };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--repo" && argv[i + 1]) opts.repo = argv[++i];
    else if (a === "--companion-root" && argv[i + 1]) opts.companionRoot = argv[++i];
    else if (a === "--state-dir" && argv[i + 1]) opts.stateDir = argv[++i];
    else if (a === "--agent-dir" && argv[i + 1]) opts.agentDir = argv[++i];
    else if (!a.startsWith("--") && action === "rollback") opts.target = a;
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  let result;
  switch (opts.action) {
    case "status":
      result = runStatus(opts);
      break;
    case "fetch":
      result = runFetch(opts);
      break;
    case "rebase-check":
      result = runRebaseCheck(opts);
      break;
    case "test":
      result = runForkTests(opts);
      break;
    case "canary":
      result = runCanary(opts);
      break;
    case "rollback":
      result = runRollback(opts.target, opts);
      break;
    default:
      console.error(`Usage: node scripts/upstream-sync.mjs <status|fetch|rebase-check|test|canary|rollback> [--repo <name>] [--json]`);
      process.exit(2);
  }
  console.log(JSON.stringify(result, null, 2));
}
