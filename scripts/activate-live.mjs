#!/usr/bin/env node
// Staged live-host activation for jeito V5:
//   --dry-run (default): inspect & preview backup, full 9-extension release staging,
//                        settings.json, APPEND_SYSTEM.md (preserved by default),
//                        tool.yaml, and AGENTS.md reconciliation.
//   --apply:             create timestamped backup, stage verified 9-extension aggregate
//                        release, and atomically reconcile target agent-dir files.
//   --reset-append-system: explicitly overwrite an existing APPEND_SYSTEM.md (backed up first).
//   --rollback <dir>:    atomically restore every backed-up file from <dir>/manifest.json.
//
// Safety: NEVER mutates files without explicit --apply or --rollback.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  inspectLeanCtxRuntime,
  LEAN_CTX_COMPATIBLE_VERSIONS,
  leanCtxTarget,
} from "../extensions/shell/lean-ctx-runtime.mjs";
import { buildPiSup } from "../extensions/idle-hibernate/scripts/build-pi-sup.mjs";
const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");
const MANAGED_FILES = ["settings.json", "SYSTEM.md", "APPEND_SYSTEM.md", "tool.yaml", "AGENTS.md"];
export const STAGED_EXTENSIONS = [
  "blocklist",
  "codeweave-pi",
  "draft-lift",
  "fff-search",
  "guidepin",
  "idle-hibernate",
  "shell",
  "stall-guard",
  "tooltap",
  "websift",
];
const EXCLUDED_EXT_ENTRIES = new Set([
  "node_modules",
  "target",
  ".git",
  ".DS_Store",
  "tests",
  "fixtures",
  "package-lock.json",
]);
const EXCLUDED_TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;
const LEAN_CTX_BLOCK_RE = /\r?\n*<!--\s*lean-ctx-rules\s*-->[\s\S]*?<!--\s*\/lean-ctx-rules\s*-->\r?\n*/g;

function sha256Bytes(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function atomicWriteFile(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmpPath, data);
  renameSync(tmpPath, targetPath);
}

function detectShortSha(repoRoot = REPO_ROOT) {
  const res = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  const sha = res.status === 0 ? String(res.stdout ?? "").trim() : "";
  return /^[0-9a-f]{4,40}$/i.test(sha) ? sha : "local";
}

/**
 * Merge any existing `<!-- section: user:... -->` blocks from an existing host
 * SYSTEM.md onto the incoming upstream config/SYSTEM.md without duplicating IDs.
 */
export function mergeSystemUserSections(upstreamMarkdown, existingMarkdown) {
  if (
    typeof existingMarkdown !== "string"
    || (!existingMarkdown.includes("<!-- section: user:") && !existingMarkdown.includes("<!-- section: kit:"))
  ) {
    return upstreamMarkdown;
  }
  const sectionRe = /^[ \t]*<!--\s*section:\s*([A-Za-z0-9][A-Za-z0-9._:-]*)\s*-->[ \t]*$/;
  const fenceOpenRe = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
  const fenceCloseRe = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;
  const parseUserBlocks = (md) => {
    const lines = md.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const blocks = [];
    let cur = null;
    let fence = null;
    const flush = () => {
      if (!cur) return;
      if (cur.id.startsWith("user:") || cur.id.startsWith("kit:")) {
        blocks.push({ id: cur.id, content: cur.lines.join("\n").trim() });
      }
      cur = null;
    };
    for (const line of lines) {
      if (fence) {
        const cm = fenceCloseRe.exec(line);
        if (cm && cm[1][0] === fence.char && cm[1].length >= fence.len) fence = null;
        if (cur) cur.lines.push(line);
        continue;
      }
      const om = fenceOpenRe.exec(line);
      if (om && (om[1][0] !== "`" || !(om[2] ?? "").includes("`"))) {
        fence = { char: om[1][0], len: om[1].length };
        if (cur) cur.lines.push(line);
        continue;
      }
      const sm = sectionRe.exec(line);
      if (sm) {
        flush();
        cur = { id: sm[1], lines: [] };
        continue;
      }
      if (cur) cur.lines.push(line);
    }
    flush();
    return blocks;
  };
  const userBlocks = parseUserBlocks(existingMarkdown);
  if (userBlocks.length === 0) return upstreamMarkdown;
  const existingIds = new Set(parseUserBlocks(upstreamMarkdown).map(b => b.id));
  const toAppend = userBlocks.filter(b => !existingIds.has(b.id));
  if (toAppend.length === 0) return upstreamMarkdown;
  const base = upstreamMarkdown.replace(/\r\n/g, "\n").replace(/\n*$/, "");
  return `${base}\n\n${toAppend.map(b => `<!-- section: ${b.id} -->\n\n${b.content}`).join("\n\n")}\n`;
}

/**
 * Strip ONLY the stale `<!-- lean-ctx-rules -->...<!-- /lean-ctx-rules -->` block
 * from AGENTS.md while preserving 100% of user content above (and any content below).
 */
export function stripLeanCtxRulesBlock(content) {
  if (typeof content !== "string" || !content.includes("<!-- lean-ctx-rules -->")) {
    return { changed: false, text: content };
  }
  const hadTrailingNewline = content.endsWith("\n");
  const stripped = content.replace(LEAN_CTX_BLOCK_RE, "\n").replace(/\n+$/, "");
  const next = hadTrailingNewline ? `${stripped}\n` : stripped;
  return { changed: next !== content, text: next };
}

function isJeitoPackageEntry(entry, repoRoot) {
  const source = typeof entry === "string" ? entry : entry?.source;
  if (typeof source !== "string") return false;
  const norm = source.replace(/\\/g, "/");
  if (repoRoot && resolve(source) === resolve(repoRoot)) return true;
  return (
    norm.includes("apadron-pi")
    || norm.includes("jeito-codeweave-pi")
    || norm.includes("jeito-v3-rewrite")
    || norm.endsWith("/jeito")
    || norm.includes("/extensions/codeweave-pi")
  );
}

function resolveGitCommonCheckout(repoRoot) {
  const res = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" });
  if (res.status !== 0) return undefined;
  const raw = String(res.stdout ?? "").trim();
  if (!raw) return undefined;
  const absCommon = isAbsolute(raw) ? resolve(raw) : resolve(repoRoot, raw);
  return basename(absCommon) === ".git" ? dirname(absCommon) : undefined;
}

function buildReconciledSettings(existingSettings, stagedAggregateDir, agentDir, repoRoot) {
  const base = existingSettings && typeof existingSettings === "object" && !Array.isArray(existingSettings)
    ? JSON.parse(JSON.stringify(existingSettings))
    : {};
  const existingPackages = Array.isArray(base.packages) ? base.packages : [];
  const preservedPackages = existingPackages.filter(entry => !isJeitoPackageEntry(entry, repoRoot));

  base.codemode = {
    ...(base.codemode && typeof base.codemode === "object" && !Array.isArray(base.codemode) ? base.codemode : {}),
    mode: "on",
  };
  let nextExtensions = Array.isArray(base.extensions)
    ? base.extensions.filter(e => typeof e === "string" && !e.includes("/extensions/apadron-pi/"))
    : [];
  if (!nextExtensions.includes("-builtin:codemode")) nextExtensions.push("-builtin:codemode");

  // If agentDir/extensions/apadron-pi exists and is NOT the staged aggregate release,
  // explicitly disable each auto-discovered extension file in agentDir/extensions/apadron-pi
  // so old & new copies never double-load!
  if (agentDir) {
    const autoRoot = resolve(agentDir, "extensions", "apadron-pi");
    const stagedTarget = existsSync(stagedAggregateDir)
      ? realpathSync(stagedAggregateDir)
      : resolve(stagedAggregateDir);
    if (existsSync(join(autoRoot, "package.json")) && realpathSync(autoRoot) !== stagedTarget) {
      try {
        const autoPkg = JSON.parse(readFileSync(join(autoRoot, "package.json"), "utf8"));
        for (const relExt of autoPkg?.pi?.extensions ?? []) {
          const fullOldExt = resolve(autoRoot, String(relExt));
          const neg = `-${fullOldExt}`;
          if (!nextExtensions.includes(neg)) nextExtensions.push(neg);
        }
      } catch {}
    }
    // Prevent legacy standalone agentDir/extensions/pi-idle-hibernate.ts from double-loading
    // alongside jeito's built-in extensions/idle-hibernate/index.ts.
    const legacyHibernate = resolve(agentDir, "extensions", "pi-idle-hibernate.ts");
    if (existsSync(legacyHibernate)) {
      const negHib = `-${legacyHibernate}`;
      if (!nextExtensions.includes(negHib)) nextExtensions.push(negHib);
    }
  }
  base.extensions = nextExtensions;

  // Point live sessions at the single immutable staged aggregate release (never the editable worktree).
  base.packages = [...preservedPackages, stagedAggregateDir];
  return `${JSON.stringify(base, null, 2)}\n`;
}

function collectWorkspaceRuntimeDeps(canonicalRepoRoot) {
  const directDeps = new Set(["yaml", "diff", "js-tiktoken"]);
  const pkgPaths = [
    join(canonicalRepoRoot, "package.json"),
    ...STAGED_EXTENSIONS.map(ext => join(canonicalRepoRoot, "extensions", ext, "package.json")),
  ];
  for (const pkgPath of pkgPaths) {
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      for (const field of ["dependencies", "optionalDependencies"]) {
        const map = pkg?.[field];
        if (map && typeof map === "object") {
          for (const depName of Object.keys(map)) {
            if (depName.startsWith("@alehdezp/") || depName.startsWith("@earendil-works/")) continue;
            directDeps.add(depName);
          }
        }
      }
    } catch {}
  }
  return [...directDeps];
}

function copyHoistedRuntimeDeps(canonicalRepoRoot, tmpStage) {
  const directDeps = collectWorkspaceRuntimeDeps(canonicalRepoRoot);
  const parentCheckout = resolveGitCommonCheckout(canonicalRepoRoot);
  const searchRoots = [
    join(canonicalRepoRoot, "node_modules"),
    ...STAGED_EXTENSIONS.map(ext => join(canonicalRepoRoot, "extensions", ext, "node_modules")),
    ...(parentCheckout && resolve(parentCheckout) !== resolve(canonicalRepoRoot)
      ? [join(parentCheckout, "node_modules")]
      : []),
  ].filter((dir, idx, arr) => arr.indexOf(dir) === idx && existsSync(dir));

  const findInstalledPkg = (pkgName) => {
    for (const root of searchRoots) {
      const candidate = join(root, pkgName);
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  };

  const destNodeModules = join(tmpStage, "node_modules");
  const shouldSkipDep = (name) => !name || name.startsWith("@alehdezp/") || name.startsWith("@earendil-works/");
  const visited = new Set();
  const queue = [...directDeps];

  const enqueuePkgDeps = (pkgDir, enclosingNodeModules = []) => {
    const nestedNm = join(pkgDir, "node_modules");
    const hasNestedNm = existsSync(nestedNm);
    const localRoots = hasNestedNm ? [nestedNm, ...enclosingNodeModules] : enclosingNodeModules;
    const depPkgJson = join(pkgDir, "package.json");
    if (existsSync(depPkgJson)) {
      try {
        const parsed = JSON.parse(readFileSync(depPkgJson, "utf8"));
        for (const field of ["dependencies", "optionalDependencies"]) {
          const map = parsed?.[field];
          if (map && typeof map === "object") {
            for (const sub of Object.keys(map)) {
              if (shouldSkipDep(sub)) continue;
              const locallySatisfied = localRoots.some(root => existsSync(join(root, sub)));
              if (!locallySatisfied && !visited.has(sub) && !existsSync(join(destNodeModules, sub))) {
                queue.push(sub);
              }
            }
          }
        }
      } catch {}
    }
    if (!hasNestedNm) return;
    try {
      for (const ent of readdirSync(nestedNm, { withFileTypes: true })) {
        if (ent.name.startsWith(".") || !ent.isDirectory()) continue;
        const entryPath = join(nestedNm, ent.name);
        if (ent.name.startsWith("@")) {
          for (const scopedEnt of readdirSync(entryPath, { withFileTypes: true })) {
            if (scopedEnt.name.startsWith(".") || !scopedEnt.isDirectory()) continue;
            enqueuePkgDeps(join(entryPath, scopedEnt.name), localRoots);
          }
        } else {
          enqueuePkgDeps(entryPath, localRoots);
        }
      }
    } catch {}
  };

  while (queue.length > 0) {
    const pkgName = queue.shift();
    if (shouldSkipDep(pkgName) || visited.has(pkgName)) continue;
    visited.add(pkgName);
    const srcPkg = findInstalledPkg(pkgName);
    if (!srcPkg) continue;
    const destPkg = join(destNodeModules, pkgName);
    if (!existsSync(destPkg)) {
      mkdirSync(dirname(destPkg), { recursive: true });
      cpSync(srcPkg, destPkg, {
        recursive: true,
        dereference: true,
        filter: p => !basename(p).startsWith(".DS_Store"),
      });
    }
    enqueuePkgDeps(destPkg, []);
  }
}

export function ensureShellLeanCtxRuntime(repoRoot, options = {}) {
  const shellDir = join(repoRoot, "extensions", "shell");
  if (!existsSync(join(shellDir, "lean-ctx-runtime.mjs"))) {
    return { status: "skipped", reason: "no shell extension in repoRoot" };
  }
  const existing = inspectLeanCtxRuntime(shellDir);
  if (existing.ok) {
    return { status: "already-ready", root: existing.root, version: existing.version };
  }

  const destRuntime = join(shellDir, ".runtime");
  const tmpRuntime = join(shellDir, `.runtime.staging-${process.pid}-${Date.now()}`);

  // 1. Prefer verified .runtime from the parent git checkout (fast, offline, worktree-safe).
  const parentCheckout = resolveGitCommonCheckout(repoRoot);
  if (parentCheckout && resolve(parentCheckout) !== resolve(repoRoot)) {
    const parentShellDir = join(parentCheckout, "extensions", "shell");
    const parentCheck = inspectLeanCtxRuntime(parentShellDir);
    if (parentCheck.ok) {
      rmSync(tmpRuntime, { recursive: true, force: true });
      try {
        cpSync(parentCheck.root, tmpRuntime, {
          recursive: true,
          dereference: true,
          filter: p => !basename(p).startsWith(".DS_Store"),
        });
        rmSync(destRuntime, { recursive: true, force: true });
        renameSync(tmpRuntime, destRuntime);
        const verified = inspectLeanCtxRuntime(shellDir);
        if (verified.ok) {
          return { status: "copied-from-parent-checkout", source: parentCheck.root, root: verified.root, version: verified.version };
        }
      } finally {
        rmSync(tmpRuntime, { recursive: true, force: true });
      }
    }
  }

  // 2. Fallback: stage a compatible local lean-ctx binary from ~/.cargo/bin or PATH.
  const whichRes = spawnSync("which", ["lean-ctx"], { encoding: "utf8" });
  const pathBin = whichRes.status === 0 ? String(whichRes.stdout ?? "").trim() : "";
  const candidateBins = [join(homedir(), ".cargo", "bin", "lean-ctx"), pathBin].filter(Boolean);
  for (const binPath of candidateBins) {
    if (!existsSync(binPath)) continue;
    try { accessSync(binPath, fsConstants.X_OK); } catch { continue; }
    const verRes = spawnSync(binPath, ["--version"], { encoding: "utf8" });
    const verOut = `${verRes.stdout ?? ""}\n${verRes.stderr ?? ""}`;
    const matchedVersion = LEAN_CTX_COMPATIBLE_VERSIONS.find(v => verOut.includes(v));
    if (verRes.status !== 0 || !matchedVersion) continue;
    rmSync(tmpRuntime, { recursive: true, force: true });
    try {
      mkdirSync(join(tmpRuntime, "data"), { recursive: true, mode: 0o700 });
      const stagedBin = join(tmpRuntime, "lean-ctx");
      copyFileSync(binPath, stagedBin);
      chmodSync(stagedBin, 0o755);
      writeFileSync(join(tmpRuntime, "data", "config.toml"), 'tee_mode = "always"\n', { mode: 0o600 });
      const binarySha256 = sha256Bytes(readFileSync(stagedBin));
      writeFileSync(
        join(tmpRuntime, ".ready"),
        `${JSON.stringify({ version: matchedVersion, target: leanCtxTarget(), binarySha256 })}\n`,
        { mode: 0o600 },
      );
      rmSync(destRuntime, { recursive: true, force: true });
      renameSync(tmpRuntime, destRuntime);
      const verified = inspectLeanCtxRuntime(shellDir);
      if (verified.ok) {
        return { status: "staged-from-local-binary", source: binPath, root: verified.root, version: verified.version };
      }
    } finally {
      rmSync(tmpRuntime, { recursive: true, force: true });
    }
  }
  // 3. Fallback: run extensions/shell/scripts/install-lean-ctx.mjs (setup:lean-ctx) unless disabled.
  const installerPath = join(shellDir, "scripts", "install-lean-ctx.mjs");
  if (options.autoInstallShellRuntime !== false && existsSync(installerPath)) {
    const installRes = spawnSync(process.execPath, [installerPath], {
      cwd: shellDir,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (installRes.status === 0) {
      const verified = inspectLeanCtxRuntime(shellDir);
      if (verified.ok) {
        return { status: "installed-via-setup", source: installerPath, root: verified.root, version: verified.version };
      }
    }
  }

  return { status: "missing", reason: existing.reason };
}

export function ensureIdleHibernatePiSup(repoRoot, options = {}) {
  const extDir = join(repoRoot, "extensions", "idle-hibernate");
  const outPath = join(extDir, "bin", "pi-sup");
  if (!existsSync(extDir)) {
    return { status: "skipped", reason: "extension-missing", outPath };
  }
  if (existsSync(outPath)) {
    return { status: "ready", outPath };
  }
  try {
    const res = buildPiSup({ outPath, silent: Boolean(options.silent ?? true) });
    if (res?.ok && existsSync(outPath)) {
      return { status: "built", outPath };
    }
    return { status: "skipped", reason: res?.reason ?? "unavailable", outPath };
  } catch (error) {
    return {
      status: "skipped",
      reason: error instanceof Error ? error.message : String(error),
      outPath,
    };
  }
}

export function stageAggregateRelease(repoRoot, stagedDir) {
  const parentDir = dirname(stagedDir);
  const canonicalRepoRoot = realpathSync(repoRoot);
  mkdirSync(parentDir, { recursive: true });
  const tmpStage = `${stagedDir}.staging-${process.pid}-${Date.now()}`;
  rmSync(tmpStage, { recursive: true, force: true });
  mkdirSync(tmpStage, { recursive: true });

  const assertNoEscapingSymlinks = (targetPath, skipPredicate = null) => {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      const linkTarget = readlinkSync(targetPath);
      const resolvedTarget = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(targetPath), linkTarget);
      if (!existsSync(resolvedTarget)) {
        throw new Error(`Refusing dangling symlink in staged release source: ${targetPath}`);
      }
      const realTarget = realpathSync(resolvedTarget);
      if (realTarget !== canonicalRepoRoot && !realTarget.startsWith(canonicalRepoRoot + sep)) {
        throw new Error(`Refusing symlink escaping release source root: ${targetPath} -> ${realTarget}`);
      }
      return;
    }
    if (st.isDirectory()) {
      for (const ent of readdirSync(targetPath, { withFileTypes: true })) {
        if (ent.name === ".DS_Store") continue;
        const childPath = join(targetPath, ent.name);
        if (skipPredicate && skipPredicate(childPath, ent.name)) continue;
        assertNoEscapingSymlinks(childPath, skipPredicate);
      }
    }
  };

  const safeCopyTree = (src, dest, skipPredicate = null) => {
    if (!existsSync(src)) return;
    assertNoEscapingSymlinks(src, skipPredicate);
    const st = lstatSync(src);
    if (st.isDirectory()) {
      cpSync(src, dest, {
        recursive: true,
        dereference: false,
        filter: (p) => {
          const name = basename(p);
          if (name.startsWith(".DS_Store")) return false;
          if (p !== src && skipPredicate && skipPredicate(p, name)) return false;
          return true;
        },
      });
    } else if (st.isFile()) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    }
  };

  const stageCodeweaveExtension = (extSrc, extDest) => {
    for (const file of ["package.json", "index.ts", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "AGENTS.md"]) {
      safeCopyTree(join(extSrc, file), join(extDest, file));
    }
    for (const dir of ["src", "skills", "docs", "scripts"]) {
      safeCopyTree(join(extSrc, dir), join(extDest, dir));
    }
    // Copy self-contained prebuilt pi-nav artifacts (NEVER the multi-GB Rust target/ cache!).
    for (const item of ["artifacts.json", "native", "bin"]) {
      safeCopyTree(
        join(extSrc, "native", "pi-nav", item),
        join(extDest, "native", "pi-nav", item),
      );
    }
    // Copy self-contained native/analysis runtime & entry modules (no fragile checkout symlinks!).
    const analysisSrc = join(extSrc, "native", "analysis");
    if (existsSync(analysisSrc)) {
      const analysisDest = join(extDest, "native", "analysis");
      for (const item of [
        "index.js",
        "package.json",
        "entry.ts",
        "capture.ts",
        "identity.mjs",
        "maintenance.ts",
        "schema.sql",
        "storage.ts",
        "src",
        "runtime",
      ]) {
        safeCopyTree(join(analysisSrc, item), join(analysisDest, item));
      }
    }
  };

  const stageWebsiftExtension = (extSrc, extDest) => {
    for (const file of [
      "package.json",
      "index.ts",
      "vendor.manifest.json",
      "README.md",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "CHANGELOG.md",
      "AGENTS.md",
      "tsconfig.json",
    ]) {
      safeCopyTree(join(extSrc, file), join(extDest, file));
    }
    for (const dir of ["src", "skills", "docs", "scripts"]) {
      safeCopyTree(join(extSrc, dir), join(extDest, dir));
    }
  };

  const stageStandardExtension = (extSrc, extDest) => {
    const skip = (_fullPath, name) => EXCLUDED_EXT_ENTRIES.has(name) || EXCLUDED_TEST_FILE_RE.test(name);
    mkdirSync(extDest, { recursive: true });
    for (const ent of readdirSync(extSrc, { withFileTypes: true })) {
      if (skip(join(extSrc, ent.name), ent.name)) continue;
      safeCopyTree(join(extSrc, ent.name), join(extDest, ent.name), skip);
    }
  };

  try {
    // 1. Root metadata files & shared directories.
    for (const file of ["package.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      safeCopyTree(join(canonicalRepoRoot, file), join(tmpStage, file));
    }
    safeCopyTree(join(canonicalRepoRoot, "config"), join(tmpStage, "config"));
    safeCopyTree(join(canonicalRepoRoot, "docs", "playbooks"), join(tmpStage, "docs", "playbooks"));
    safeCopyTree(join(canonicalRepoRoot, "skills"), join(tmpStage, "skills"));
    safeCopyTree(join(canonicalRepoRoot, "roles"), join(tmpStage, "roles"));
    safeCopyTree(join(canonicalRepoRoot, "shared"), join(tmpStage, "shared"));
    safeCopyTree(join(canonicalRepoRoot, "bin"), join(tmpStage, "bin"));
    // 2. All 9 workspace extensions.
    for (const extName of STAGED_EXTENSIONS) {
      const extSrc = join(canonicalRepoRoot, "extensions", extName);
      if (!existsSync(extSrc)) continue;
      const extDest = join(tmpStage, "extensions", extName);
      if (extName === "codeweave-pi") {
        stageCodeweaveExtension(extSrc, extDest);
      } else if (extName === "websift") {
        stageWebsiftExtension(extSrc, extDest);
      } else {
        stageStandardExtension(extSrc, extDest);
      }
    }

    // 3. Copy hoisted runtime dependencies across root + all 9 workspaces into staged root node_modules.
    copyHoistedRuntimeDeps(canonicalRepoRoot, tmpStage);

    // 4. Verify root package.json and every declared pi.extensions entry point landed before publishing atomically.
    const stagedPkgPath = join(tmpStage, "package.json");
    if (!existsSync(stagedPkgPath)) {
      throw new Error("Staged jeito aggregate release missing required file: package.json");
    }
    const stagedPkg = JSON.parse(readFileSync(stagedPkgPath, "utf8"));
    for (const relExt of stagedPkg?.pi?.extensions ?? []) {
      const extEntryPath = resolve(tmpStage, String(relExt));
      if (!existsSync(extEntryPath)) {
        throw new Error(`Staged jeito aggregate release missing declared extension entry: ${relExt}`);
      }
    }

    rmSync(stagedDir, { recursive: true, force: true });
    renameSync(tmpStage, stagedDir);
  } catch (error) {
    rmSync(tmpStage, { recursive: true, force: true });
    throw error;
  }
}

export function planActivation(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const agentDir = resolve(options.agentDir ?? join(homedir(), ".pi", "agent"));
  const releaseRoot = resolve(
    options.releaseRoot ?? join(homedir(), ".local", "share", "jeito", "releases"),
  );
  const backupRoot = resolve(options.backupRoot ?? join(agentDir, "backups"));
  const sha = options.sha ?? detectShortSha(repoRoot);
  const timestamp = options.timestamp ?? new Date().toISOString().replace(/[:.]/g, "-");
  const resetAppendSystem = Boolean(options.resetAppendSystem);
  const reconcileAppendSystem = Boolean(options.reconcileAppendSystem);
  const backupDir = join(backupRoot, `v5-activate-${timestamp}`);
  const releaseDir = join(releaseRoot, `v5-${sha}`, "jeito");

  const settingsPath = join(agentDir, "settings.json");
  const systemPath = join(agentDir, "SYSTEM.md");
  const appendSystemPath = join(agentDir, "APPEND_SYSTEM.md");
  const toolYamlPath = join(agentDir, "tool.yaml");
  const agentsMdPath = join(agentDir, "AGENTS.md");

  const existingSettings = existsSync(settingsPath)
    ? JSON.parse(readFileSync(settingsPath, "utf8"))
    : {};
  const nextSettingsText = buildReconciledSettings(existingSettings, releaseDir, agentDir, repoRoot);
  const sourceSystemPath = join(repoRoot, "config", "SYSTEM.md");
  const hasSourceSystem = existsSync(sourceSystemPath);
  const systemExists = existsSync(systemPath);
  const existingSystemText = systemExists ? readFileSync(systemPath, "utf8") : undefined;
  const nextSystemText = hasSourceSystem
    ? mergeSystemUserSections(readFileSync(sourceSystemPath, "utf8"), existingSystemText)
    : undefined;
  const systemWrite = hasSourceSystem;
  const systemChanged = hasSourceSystem
    ? (!systemExists || existingSystemText !== nextSystemText)
    : false;
  const systemAction = !hasSourceSystem
    ? "skip-missing-source"
    : !systemExists
      ? "create"
      : systemChanged
        ? "update"
        : "preserve-unchanged";
  const appendSystemExists = existsSync(appendSystemPath);
  const existingAppendSystemText = appendSystemExists ? readFileSync(appendSystemPath, "utf8") : undefined;
  const rawUpstreamAppend = readFileSync(join(repoRoot, "config", "APPEND_SYSTEM.md"), "utf8");
  const nextAppendSystemText = reconcileAppendSystem
    ? mergeSystemUserSections(rawUpstreamAppend, existingAppendSystemText)
    : rawUpstreamAppend;
  const appendSystemWrite = !appendSystemExists || resetAppendSystem || reconcileAppendSystem;
  const appendSystemAction = !appendSystemExists
    ? "create"
    : resetAppendSystem
      ? "reset"
      : reconcileAppendSystem
        ? "reconcile"
        : "preserve-existing";
  const appendSystemChanged = !appendSystemExists
    ? true
    : (resetAppendSystem || reconcileAppendSystem)
      ? existingAppendSystemText !== nextAppendSystemText
      : false;

  const nextToolYamlText = readFileSync(join(repoRoot, "config", "tool.yaml"), "utf8");
  const existingAgentsMd = existsSync(agentsMdPath) ? readFileSync(agentsMdPath, "utf8") : undefined;
  const agentsStrip = existingAgentsMd !== undefined
    ? stripLeanCtxRulesBlock(existingAgentsMd)
    : { changed: false, text: undefined };

  const fileActions = [
    {
      name: "settings.json",
      path: settingsPath,
      existed: existsSync(settingsPath),
      action: existsSync(settingsPath) ? "update" : "create",
      changed: !existsSync(settingsPath) || readFileSync(settingsPath, "utf8") !== nextSettingsText,
    },
    {
      name: "SYSTEM.md",
      path: systemPath,
      existed: systemExists,
      action: systemAction,
      changed: systemChanged,
    },
    {
      name: "APPEND_SYSTEM.md",
      path: appendSystemPath,
      existed: appendSystemExists,
      action: appendSystemAction,
      changed: appendSystemChanged,
    },
    {
      name: "tool.yaml",
      path: toolYamlPath,
      existed: existsSync(toolYamlPath),
      action: existsSync(toolYamlPath) ? "update" : "create",
      changed: !existsSync(toolYamlPath) || readFileSync(toolYamlPath, "utf8") !== nextToolYamlText,
      hasGemini4GatewayRouting: /proxy:[\s\S]*?-\s*gemini-4\^/.test(nextToolYamlText),
    },
    {
      name: "AGENTS.md",
      path: agentsMdPath,
      existed: existingAgentsMd !== undefined,
      action: agentsStrip.changed ? "strip-lean-ctx-rules" : "preserve-unchanged",
      changed: agentsStrip.changed,
    },
  ];

  return {
    mode: "dry-run",
    repoRoot,
    agentDir,
    releaseRoot,
    releaseDir,
    backupDir,
    sha,
    resetAppendSystem,
    fileActions,
    payloads: {
      settingsText: nextSettingsText,
      systemText: nextSystemText,
      systemWrite,
      appendSystemText: nextAppendSystemText,
      appendSystemWrite,
      toolYamlText: nextToolYamlText,
      agentsMdText: agentsStrip.text,
      agentsMdChanged: agentsStrip.changed,
    },
  };
}

export function applyActivation(options = {}) {
  const plan = planActivation(options);

  // 0. Preflight: ensure worktree shell LeanCTX .runtime is ready BEFORE mutating any managed file.
  const ensureRuntime = typeof options.ensureShellRuntime === "function"
    ? options.ensureShellRuntime
    : ensureShellLeanCtxRuntime;
  const shellRuntime = ensureRuntime(plan.repoRoot, {
    autoInstallShellRuntime: options.autoInstallShellRuntime,
  });
  if (shellRuntime?.status === "missing" && !options.allowMissingShellRuntime) {
    throw new Error(
      `Preflight failed: shell LeanCTX runtime is missing (${shellRuntime.reason ?? "not ready"}). ` +
      `Prepare extensions/shell/.runtime (for example via \`npm --prefix extensions/shell run setup:lean-ctx\` or a compatible lean-ctx binary) before running --apply, ` +
      `or pass --allow-missing-shell-runtime to override.`
    );
  }
  const ensurePiSup = typeof options.ensurePiSup === "function"
    ? options.ensurePiSup
    : ensureIdleHibernatePiSup;
  const piSup = ensurePiSup(plan.repoRoot, { silent: true });

  mkdirSync(plan.agentDir, { recursive: true });
  mkdirSync(plan.backupDir, { recursive: true });

  // 1. Create timestamped full backup of all managed files before any write.
  const manifestFiles = [];
  for (const name of MANAGED_FILES) {
    const targetPath = join(plan.agentDir, name);
    if (existsSync(targetPath)) {
      const bytes = readFileSync(targetPath);
      const backupFile = join(plan.backupDir, name);
      writeFileSync(backupFile, bytes);
      manifestFiles.push({
        name,
        path: targetPath,
        existed: true,
        backupFile: name,
        sha256: sha256Bytes(bytes),
      });
    } else {
      manifestFiles.push({
        name,
        path: targetPath,
        existed: false,
      });
    }
  }
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    repoRoot: plan.repoRoot,
    agentDir: plan.agentDir,
    releaseDir: plan.releaseDir,
    sha: plan.sha,
    files: manifestFiles,
  };
  atomicWriteFile(join(plan.backupDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  // 2. Stage complete 9-extension aggregate release runtime.
  stageAggregateRelease(plan.repoRoot, plan.releaseDir);

  // 3. Atomically reconcile settings.json, tool.yaml, AGENTS.md, and APPEND_SYSTEM.md (only when missing or --reset-append-system).
  //    Compensating transaction: if any write fails mid-flight, restore every backed-up file before rethrowing.
  const writeManagedFile = typeof options.writeManagedFile === "function"
    ? options.writeManagedFile
    : atomicWriteFile;
  try {
    writeManagedFile(join(plan.agentDir, "settings.json"), plan.payloads.settingsText);
    if (plan.payloads.systemWrite && typeof plan.payloads.systemText === "string") {
      writeManagedFile(join(plan.agentDir, "SYSTEM.md"), plan.payloads.systemText);
    }
    if (plan.payloads.appendSystemWrite) {
      writeManagedFile(join(plan.agentDir, "APPEND_SYSTEM.md"), plan.payloads.appendSystemText);
    }
    writeManagedFile(join(plan.agentDir, "tool.yaml"), plan.payloads.toolYamlText);
    if (plan.payloads.agentsMdChanged && typeof plan.payloads.agentsMdText === "string") {
      writeManagedFile(join(plan.agentDir, "AGENTS.md"), plan.payloads.agentsMdText);
    }
  } catch (writeError) {
    try {
      rollbackActivation(plan.backupDir, { agentDir: plan.agentDir });
    } catch (rollbackError) {
      throw new Error(
        `Managed-file write failed (${writeError instanceof Error ? writeError.message : String(writeError)}) and compensating rollback also failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
        { cause: writeError },
      );
    }
    throw writeError;
  }
  return {
    ...plan,
    mode: "apply",
    shellRuntime,
    piSup,
    manifestPath: join(plan.backupDir, "manifest.json"),
  };
}

export function rollbackActivation(backupDir, options = {}) {
  const absBackupDir = resolve(backupDir);
  const manifestPath = join(absBackupDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found at ${manifestPath}`);
  }
  const canonicalBackupDir = realpathSync(absBackupDir);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error(`Invalid backup manifest at ${manifestPath}`);
  }
  const rawTargetAgentDir = options.agentDir ? resolve(options.agentDir) : resolve(manifest.agentDir);
  mkdirSync(rawTargetAgentDir, { recursive: true });
  const canonicalAgentDir = realpathSync(rawTargetAgentDir);

  const isPlainBasename = (v) => (
    typeof v === "string"
    && v.length > 0
    && basename(v) === v
    && !v.includes("/")
    && !v.includes("\\")
    && v !== "."
    && v !== ".."
  );

  // Phase 1: Preflight ALL entries, allowlists, symlinks, containment, and SHA-256 checksums
  // BEFORE mutating a single target file on disk!
  const seenNames = new Set();
  const ops = [];
  for (const entry of manifest.files) {
    const name = entry?.name;
    if (!isPlainBasename(name) || !MANAGED_FILES.includes(name)) {
      throw new Error(`Refusing rollback entry outside managed file allowlist: ${JSON.stringify(name)}`);
    }
    if (seenNames.has(name)) {
      throw new Error(`Duplicate rollback entry in manifest: ${name}`);
    }
    seenNames.add(name);

    const destPath = resolve(canonicalAgentDir, name);
    if (!destPath.startsWith(canonicalAgentDir + sep)) {
      throw new Error(`Rollback target escapes agent directory: ${name}`);
    }
    let destExisted = false;
    let prevBytes;
    if (existsSync(destPath)) {
      const destStat = lstatSync(destPath);
      if (destStat.isSymbolicLink() || !destStat.isFile()) {
        throw new Error(`Refusing rollback over non-regular/symlink target: ${destPath}`);
      }
      const realDest = realpathSync(destPath);
      if (!realDest.startsWith(canonicalAgentDir + sep)) {
        throw new Error(`Rollback target realpath escapes agent directory: ${destPath}`);
      }
      destExisted = true;
      prevBytes = readFileSync(destPath);
    }

    if (entry.existed) {
      const backupName = entry.backupFile ?? name;
      if (!isPlainBasename(backupName)) {
        throw new Error(`Invalid backupFile name in manifest for ${name}: ${JSON.stringify(backupName)}`);
      }
      const backupFilePath = resolve(canonicalBackupDir, backupName);
      if (!backupFilePath.startsWith(canonicalBackupDir + sep) || !existsSync(backupFilePath)) {
        throw new Error(`Backup file missing for ${name}: ${backupFilePath}`);
      }
      const backupStat = lstatSync(backupFilePath);
      if (backupStat.isSymbolicLink() || !backupStat.isFile()) {
        throw new Error(`Refusing non-regular/symlink backup file for ${name}: ${backupFilePath}`);
      }
      const realBackup = realpathSync(backupFilePath);
      if (!realBackup.startsWith(canonicalBackupDir + sep)) {
        throw new Error(`Backup file realpath escapes backup directory: ${backupFilePath}`);
      }
      const bytes = readFileSync(backupFilePath);
      if (entry.sha256 && sha256Bytes(bytes) !== entry.sha256) {
        throw new Error(`Backup checksum mismatch for ${name}`);
      }
      ops.push({ kind: "restore", name, destPath, bytes, destExisted, prevBytes });
    } else {
      ops.push({ kind: "remove", name, destPath, destExisted, prevBytes });
    }
  }

  // Phase 2: Stage ALL temp files in targetAgentDir before executing any rename/unlink!
  const stagedTemps = [];
  const applied = [];
  try {
    for (const op of ops) {
      if (op.kind === "restore") {
        const tmpPath = `${op.destPath}.rb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(tmpPath, op.bytes);
        op.tmpPath = tmpPath;
        stagedTemps.push(tmpPath);
      }
    }

    // Phase 3: Commit all renames/removals with compensating rollback on mid-flight error.
    const restored = [];
    const removed = [];
    for (const op of ops) {
      if (op.kind === "restore") {
        renameSync(op.tmpPath, op.destPath);
        op.tmpPath = undefined;
        applied.push(op);
        restored.push(op.destPath);
      } else if (op.destExisted && existsSync(op.destPath)) {
        unlinkSync(op.destPath);
        applied.push(op);
        removed.push(op.destPath);
      }
    }

    return {
      mode: "rollback",
      backupDir: canonicalBackupDir,
      agentDir: canonicalAgentDir,
      restored,
      removed,
    };
  } catch (error) {
    // Clean up any leftover staged temp files.
    for (const tmp of stagedTemps) {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    }
    // Compensating rollback for any already-mutated targets so partial rollback never leaves mixed state.
    for (const op of applied.reverse()) {
      try {
        if (op.destExisted && op.prevBytes !== undefined) {
          atomicWriteFile(op.destPath, op.prevBytes);
        } else if (!op.destExisted && existsSync(op.destPath)) {
          unlinkSync(op.destPath);
        }
      } catch {}
    }
    throw error;
  }
}

function parseCliArgs(argv) {
  const opts = {
    mode: "dry-run",
    agentDir: undefined,
    releaseRoot: undefined,
    backupRoot: undefined,
    rollbackDir: undefined,
    allowMissingShellRuntime: false,
    resetAppendSystem: false,
    reconcileAppendSystem: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.mode = "dry-run";
    else if (arg === "--apply") opts.mode = "apply";
    else if (arg === "--rollback") {
      opts.mode = "rollback";
      opts.rollbackDir = argv[++i];
      if (!opts.rollbackDir) throw new Error("--rollback requires a <backupDir> argument");
    } else if (arg === "--agent-dir") {
      opts.agentDir = argv[++i];
      if (!opts.agentDir) throw new Error("--agent-dir requires a path");
    } else if (arg === "--release-root") {
      opts.releaseRoot = argv[++i];
      if (!opts.releaseRoot) throw new Error("--release-root requires a path");
    } else if (arg === "--backup-root") {
      opts.backupRoot = argv[++i];
      if (!opts.backupRoot) throw new Error("--backup-root requires a path");
    } else if (arg === "--allow-missing-shell-runtime") {
      opts.allowMissingShellRuntime = true;
    } else if (arg === "--reset-append-system") {
      opts.resetAppendSystem = true;
    } else if (arg === "--reconcile-append-system") {
      opts.reconcileAppendSystem = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function formatSummary(result) {
  if (result.mode === "rollback") {
    return [
      `[activate-live] Rollback complete from ${result.backupDir}`,
      `  Agent dir: ${result.agentDir}`,
      `  Restored (${result.restored.length}): ${result.restored.join(", ") || "none"}`,
      `  Removed (${result.removed.length}): ${result.removed.join(", ") || "none"}`,
    ].join("\n");
  }
  const lines = [
    `[activate-live] Mode: ${result.mode.toUpperCase()}`,
    `  Repo root:    ${result.repoRoot} (${result.sha})`,
    `  Agent dir:    ${result.agentDir}`,
    `  Backup dir:   ${result.backupDir}`,
    `  Stage target: ${result.releaseDir}`,
    "  Planned file actions:",
  ];
  for (const f of result.fileActions) {
    lines.push(`    - ${f.name}: ${f.action} (existed=${f.existed}, changed=${f.changed})`);
  }
  if (result.mode === "dry-run") {
    lines.push("  (Dry-run only — zero files modified. Pass --apply to execute.)");
  } else {
    lines.push(`  Rollback command: node scripts/activate-live.mjs --rollback ${JSON.stringify(result.backupDir)} --agent-dir ${JSON.stringify(result.agentDir)}`);
  }
  return lines.join("\n");
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/activate-live.mjs [--dry-run | --apply | --rollback <backupDir>] [--agent-dir <dir>] [--release-root <dir>] [--backup-root <dir>] [--reset-append-system] [--allow-missing-shell-runtime] [--json]",
    );
    return;
  }

  let result;
  if (opts.mode === "rollback") {
    result = rollbackActivation(opts.rollbackDir, { agentDir: opts.agentDir });
  } else if (opts.mode === "apply") {
    result = applyActivation({
      agentDir: opts.agentDir,
      releaseRoot: opts.releaseRoot,
      backupRoot: opts.backupRoot,
      allowMissingShellRuntime: opts.allowMissingShellRuntime,
      resetAppendSystem: opts.resetAppendSystem,
      reconcileAppendSystem: opts.reconcileAppendSystem,
    });
  } else {
    result = planActivation({
      agentDir: opts.agentDir,
      releaseRoot: opts.releaseRoot,
      backupRoot: opts.backupRoot,
      resetAppendSystem: opts.resetAppendSystem,
      reconcileAppendSystem: opts.reconcileAppendSystem,
    });
  }

  if (opts.json) {
    const { payloads: _omit, ...publicResult } = result;
    console.log(JSON.stringify(publicResult, null, 2));
  } else {
    console.log(formatSummary(result));
  }
}

function isDirectCliInvocation(argv1, moduleUrl) {
  if (!argv1) return false;
  const canonical = (targetPath) => {
    try {
      return realpathSync(targetPath);
    } catch {
      return resolve(targetPath);
    }
  };
  return canonical(argv1) === canonical(fileURLToPath(moduleUrl));
}

if (isDirectCliInvocation(process.argv[1], import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`[activate-live] Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
