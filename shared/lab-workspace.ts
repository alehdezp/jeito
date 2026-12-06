// Shared Copy-on-Write `@lab` Workspace Twin Manager.
//
// Canonical owner: `shared/lab-workspace.ts`.
// Each extension ships a byte-identical local copy inside its own workspace root:
//   - extensions/codeweave-pi/src/core/lab-workspace.ts
//   - extensions/shell/lab-workspace.ts
//   - extensions/guidepin/lab-workspace.ts
// All copies share one process-wide registry via `globalThis[Symbol.for("pi.jeito.labWorkspace.v1")]`.
// Zero external dependencies (Node stdlib only).

import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LAB_WORKSPACE_KEY = Symbol.for("pi.jeito.labWorkspace.v1");
const SNAPSHOT_AUTHORITY_BRIDGE_KEY = Symbol.for("pi.agent.jeito.snapshotAuthority.v1");

const HEAVY_DEP_DIRS = new Set(["node_modules", ".venv", "venv", "target"]);
const NODE_MODULES_WRITABLE_CACHE_DIRS = new Set([".vite", ".vite-temp", ".cache"]);
const ALWAYS_SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".turbo",
  ".next",
  "coverage",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".jeito-cache",
]);
const IGNORED_DIFF_BASENAMES = new Set([".DS_Store"]);
const MAX_DEP_SCAN_DEPTH = 2;
const PUBLIC_HASH_LENGTH = 8;

export type LabCloneMethod = "apfs_clonefile" | "reflink" | "copy_with_dep_symlinks";

export interface LabBaselineEntry {
  sha256: string;
  size: number;
}

export interface LabInstance {
  key: string;
  sessionId: string;
  baseCwd: string;
  labRoot: string;
  metaDir: string;
  homeDir: string;
  xdgStateDir: string;
  xdgCacheDir: string;
  tmpDir: string;
  createdAt: number;
  cloneMethod: LabCloneMethod;
  materializedDepPackages: Set<string>;
  baseline: Map<string, LabBaselineEntry>;
}

interface LabRegistry {
  byKey: Map<string, LabInstance>;
  byLabRoot: Map<string, LabInstance>;
  bySession: Map<string, Set<string>>;
}

export interface LabCwdResolution {
  isLab: boolean;
  effectiveCwd: string;
  lab?: LabInstance;
  subpath?: string;
}

export interface LabStatusResult {
  active: boolean;
  labRoot: string | null;
  baseCwd?: string;
  modifiedFiles: string[];
  deletedFiles: string[];
  createdFiles: string[];
  conflicts: string[];
  materializedDeps?: string[];
}

export interface LabDiffFile {
  path: string;
  status: "created" | "modified" | "deleted";
}

export interface LabDiffResult {
  active: boolean;
  labRoot: string | null;
  diff: string;
  files: LabDiffFile[];
  modifiedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  conflicts: string[];
}

export interface LabPromotedFile {
  path: string;
  hash: string;
}

export interface LabPromoteResult {
  ok: boolean;
  promotedFiles: LabPromotedFile[];
  deletedFiles?: string[];
  conflicts?: string[];
  labRoot?: string | null;
  error?: string;
}

export interface LabResetResult {
  ok: boolean;
  removed: boolean;
  labRoot?: string | null;
}

function getRegistry(): LabRegistry {
  const g = globalThis as Record<PropertyKey, unknown>;
  let reg = g[LAB_WORKSPACE_KEY] as LabRegistry | undefined;
  if (!reg) {
    reg = {
      byKey: new Map<string, LabInstance>(),
      byLabRoot: new Map<string, LabInstance>(),
      bySession: new Map<string, Set<string>>(),
    };
    g[LAB_WORKSPACE_KEY] = reg;
  }
  return reg;
}

function safeRealpath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync.native(abs);
  } catch {
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
}

function canonicalizeLexicalWithExistingAncestor(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync.native(abs);
  } catch {
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      parts.unshift(basename(cur));
      if (parent === cur) return abs;
      cur = parent;
      if (existsSync(cur)) {
        return join(safeRealpath(cur), ...parts);
      }
    }
  }
}

function isInsideRoot(rootCanon: string, candidateCanon: string): boolean {
  if (candidateCanon === rootCanon) return true;
  const rel = relative(rootCanon, candidateCanon);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sanitizeSlug(raw: string, fallback: string, maxLen = 24): string {
  const cleaned = String(raw ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

function labsStateBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  const envHome = env.JEITO_NAVIGATION_HOME?.trim();
  const navHome = envHome ? resolve(envHome) : join(homedir(), ".pi", "navigation");
  const base = join(navHome, "labs");
  if (!existsSync(base)) {
    mkdirSync(base, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(base, 0o700);
  } catch {}
  return safeRealpath(base);
}

function normalizeForSnapshotLocal(text: string): string {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return withoutBom
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[ \t\r]+(?=\n|$)/g, "");
}

function computeSnapshotTagLocal(text: string): string {
  return createHash("sha256")
    .update(normalizeForSnapshotLocal(text))
    .digest("hex")
    .toUpperCase()
    .slice(0, PUBLIC_HASH_LENGTH);
}

function toPosixRel(relPath: string): string {
  return relPath.replace(/\\/g, "/");
}

function isDepRelativePath(relPosix: string): boolean {
  const segs = relPosix.split("/").filter(Boolean);
  return segs.some((seg) => HEAVY_DEP_DIRS.has(seg));
}

export function resolveLabSessionId(ctx?: unknown): string {
  if (typeof ctx === "string" && ctx.trim()) return ctx.trim();
  if (ctx && typeof ctx === "object") {
    const obj = ctx as Record<string, any>;
    try {
      const fromMgr = typeof obj.sessionManager?.getSessionId === "function"
        ? obj.sessionManager.getSessionId()
        : undefined;
      if (typeof fromMgr === "string" && fromMgr.trim()) return fromMgr.trim();
    } catch {}
    if (typeof obj.sessionId === "string" && obj.sessionId.trim()) return obj.sessionId.trim();
  }
  return "default";
}

export function isLabCwdSpec(rawCwd: unknown): boolean {
  if (typeof rawCwd !== "string") return false;
  const trimmed = rawCwd.trim();
  return trimmed === "@lab" || trimmed.startsWith("@lab/") || trimmed.startsWith("@lab\\");
}

export function parseLabCwdSpec(rawCwd: string): { isLab: true; subpath: string } | { isLab: false } {
  const trimmed = String(rawCwd ?? "").trim();
  if (!isLabCwdSpec(trimmed)) return { isLab: false };
  if (trimmed.includes("\0")) {
    throw new Error("Invalid @lab cwd: NUL byte is not allowed.");
  }
  const rest = trimmed.length > 4 ? trimmed.slice(5) : "";
  const normalized = rest.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (normalized) {
    const segs = normalized.split("/").filter(Boolean);
    if (segs.some((s) => s === "..")) {
      throw new Error(`Invalid @lab cwd subpath (path traversal refused): ${rawCwd}`);
    }
  }
  return { isLab: true, subpath: normalized };
}

export function findActiveLabForPath(targetPath: string | undefined): LabInstance | undefined {
  if (!targetPath || !String(targetPath).trim()) return undefined;
  const reg = getRegistry();
  if (reg.byLabRoot.size === 0) return undefined;
  const lexical = resolve(targetPath);
  const ancestorCanon = canonicalizeLexicalWithExistingAncestor(targetPath);
  for (const [labRoot, inst] of reg.byLabRoot.entries()) {
    if (isInsideRoot(labRoot, lexical) || isInsideRoot(labRoot, ancestorCanon)) {
      if (existsSync(inst.labRoot)) return inst;
    }
  }
  return undefined;
}

export function findActiveLabForSession(baseCwd: string | undefined, sessionId?: string): LabInstance | undefined {
  const reg = getRegistry();
  if (baseCwd) {
    const byPath = findActiveLabForPath(baseCwd);
    if (byPath) return byPath;
  }
  const sid = resolveLabSessionId(sessionId);
  if (baseCwd) {
    const canonBase = safeRealpath(baseCwd);
    const exact = reg.byKey.get(`${sid}::${canonBase}`);
    if (exact && existsSync(exact.labRoot)) return exact;
    // Also check if baseCwd is a subdirectory of an existing lab's baseCwd in the same session.
    for (const inst of reg.byKey.values()) {
      if (inst.sessionId === sid && existsSync(inst.labRoot) && isInsideRoot(inst.baseCwd, canonBase)) {
        return inst;
      }
    }
  }
  // Fallback when baseCwd wasn't supplied: return the sole/latest active lab for this session.
  if (!baseCwd) {
    const keys = reg.bySession.get(sid);
    if (keys && keys.size > 0) {
      let latest: LabInstance | undefined;
      for (const k of keys) {
        const inst = reg.byKey.get(k);
        if (inst && existsSync(inst.labRoot)) {
          if (!latest || inst.createdAt >= latest.createdAt) latest = inst;
        }
      }
      return latest;
    }
  }
  return undefined;
}

function copyEntryCowSync(srcPath: string, dstPath: string): LabCloneMethod {
  const dstParent = dirname(dstPath);
  if (!existsSync(dstParent)) mkdirSync(dstParent, { recursive: true, mode: 0o700 });
  if (process.platform === "darwin") {
    try {
      execFileSync("cp", ["-c", "-p", "-R", srcPath, dstPath], { stdio: "ignore", timeout: 15_000 });
      return "apfs_clonefile";
    } catch {}
  } else if (process.platform === "linux") {
    try {
      execFileSync("cp", ["--reflink=auto", "-p", "-R", srcPath, dstPath], { stdio: "ignore", timeout: 15_000 });
      return "reflink";
    } catch {}
  }
  cpSync(srcPath, dstPath, { recursive: true, verbatimSymlinks: true, errorOnExist: false });
  return "copy_with_dep_symlinks";
}

function copyBatchCowSync(srcEntries: string[], dstDir: string): LabCloneMethod {
  if (srcEntries.length === 0) return process.platform === "darwin" ? "apfs_clonefile" : "copy_with_dep_symlinks";
  if (!existsSync(dstDir)) mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  if (process.platform === "darwin") {
    try {
      execFileSync("cp", ["-c", "-p", "-R", ...srcEntries, dstDir], { stdio: "ignore", timeout: 15_000 });
      return "apfs_clonefile";
    } catch {}
  } else if (process.platform === "linux") {
    try {
      execFileSync("cp", ["--reflink=auto", "-p", "-R", ...srcEntries, dstDir], { stdio: "ignore", timeout: 15_000 });
      return "reflink";
    } catch {}
  }
  for (const src of srcEntries) {
    cpSync(src, join(dstDir, basename(src)), { recursive: true, verbatimSymlinks: true, errorOnExist: false });
  }
  return "copy_with_dep_symlinks";
}

function dirContainsSpecialAtDepth(dirPath: string, depth: number): boolean {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of entries) {
    if (ALWAYS_SKIP_DIRS.has(ent.name)) return true;
    if (HEAVY_DEP_DIRS.has(ent.name)) {
      if (ent.isDirectory()) return true;
      if (ent.isSymbolicLink()) {
        try {
          if (statSync(join(dirPath, ent.name)).isDirectory()) return true;
        } catch {}
      }
    }
    if (depth < MAX_DEP_SCAN_DEPTH && ent.isDirectory() && !ent.isSymbolicLink()) {
      if (dirContainsSpecialAtDepth(join(dirPath, ent.name), depth + 1)) return true;
    }
  }
  return false;
}

function resolveWorkspacePackageSymlink(
  baseCwd: string,
  labRoot: string,
  srcPkgPath: string,
): string | undefined {
  try {
    const lst = lstatSync(srcPkgPath);
    if (!lst.isSymbolicLink()) return undefined;
    const realTarget = realpathSync.native(srcPkgPath);
    if (!isInsideRoot(baseCwd, realTarget)) return undefined;
    const relFromBase = toPosixRel(relative(baseCwd, realTarget));
    if (!relFromBase || relFromBase.startsWith("..") || isDepRelativePath(relFromBase)) {
      return undefined;
    }
    return join(labRoot, relFromBase);
  } catch {
    return undefined;
  }
}

function populateSymlinkedDepDir(
  dirName: string,
  srcDepDir: string,
  dstDepDir: string,
  baseCwd: string,
  labRoot: string,
): void {
  const srcReal = safeRealpath(srcDepDir);
  mkdirSync(dstDepDir, { recursive: true, mode: 0o700 });
  let entries;
  try {
    entries = readdirSync(srcReal, { withFileTypes: true });
  } catch {
    return;
  }
  const isNodeModules = dirName === "node_modules";

  for (const ent of entries) {
    const srcChild = join(srcReal, ent.name);
    const dstChild = join(dstDepDir, ent.name);

    if (isNodeModules && NODE_MODULES_WRITABLE_CACHE_DIRS.has(ent.name)) {
      mkdirSync(dstChild, { recursive: true, mode: 0o700 });
      continue;
    }

    if (isNodeModules && ent.name.startsWith("@")) {
      let isScopeDir = ent.isDirectory() && !ent.isSymbolicLink();
      if (!isScopeDir && ent.isSymbolicLink()) {
        try {
          isScopeDir = statSync(srcChild).isDirectory();
        } catch {}
      }
      if (isScopeDir) {
        const srcScopeReal = safeRealpath(srcChild);
        mkdirSync(dstChild, { recursive: true, mode: 0o700 });
        let scopedEntries;
        try {
          scopedEntries = readdirSync(srcScopeReal, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scoped of scopedEntries) {
          const srcPkg = join(srcScopeReal, scoped.name);
          const dstPkg = join(dstChild, scoped.name);
          const wsTarget = resolveWorkspacePackageSymlink(baseCwd, labRoot, srcPkg);
          const linkTarget = wsTarget ?? safeRealpath(srcPkg);
          try {
            symlinkSync(linkTarget, dstPkg);
          } catch {}
        }
        continue;
      }
    }

    const wsTarget = isNodeModules ? resolveWorkspacePackageSymlink(baseCwd, labRoot, srcChild) : undefined;
    const linkTarget = wsTarget ?? safeRealpath(srcChild);
    try {
      symlinkSync(linkTarget, dstChild);
    } catch {}
  }
}

function materializeDirTree(
  srcDir: string,
  dstDir: string,
  baseCwd: string,
  labRoot: string,
  depth: number,
): LabCloneMethod {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  const batchClone: string[] = [];
  let method: LabCloneMethod = process.platform === "darwin" ? "apfs_clonefile" : "copy_with_dep_symlinks";

  for (const ent of entries) {
    if (ALWAYS_SKIP_DIRS.has(ent.name)) continue;
    const srcEntry = join(srcDir, ent.name);
    const dstEntry = join(dstDir, ent.name);

    if (HEAVY_DEP_DIRS.has(ent.name)) {
      let isDir = ent.isDirectory();
      if (!isDir && ent.isSymbolicLink()) {
        try {
          isDir = statSync(srcEntry).isDirectory();
        } catch {}
      }
      if (isDir) {
        populateSymlinkedDepDir(ent.name, srcEntry, dstEntry, baseCwd, labRoot);
        continue;
      }
    }

    if (ent.isDirectory() && !ent.isSymbolicLink() && depth < MAX_DEP_SCAN_DEPTH) {
      if (dirContainsSpecialAtDepth(srcEntry, depth + 1)) {
        const subMethod = materializeDirTree(srcEntry, dstEntry, baseCwd, labRoot, depth + 1);
        if (subMethod === "copy_with_dep_symlinks") method = subMethod;
        continue;
      }
    }

    batchClone.push(srcEntry);
  }

  if (batchClone.length > 0) {
    const batchMethod = copyBatchCowSync(batchClone, dstDir);
    if (batchMethod === "copy_with_dep_symlinks" || method === "apfs_clonefile") {
      method = batchMethod;
    }
  }
  return method;
}

function prepareLabSandboxHome(homeDir: string, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const realHome = env.HOME || homedir();
  if (!realHome) return;
  if (process.platform === "darwin") {
    const darwinPw = join(realHome, "Library", "Caches", "ms-playwright");
    if (existsSync(darwinPw)) {
      try {
        const pwParent = join(homeDir, "Library", "Caches");
        mkdirSync(pwParent, { recursive: true, mode: 0o700 });
        const dstLink = join(pwParent, "ms-playwright");
        if (!existsSync(dstLink)) symlinkSync(darwinPw, dstLink);
      } catch {}
    }
  } else {
    const linuxPw = join(realHome, ".cache", "ms-playwright");
    if (existsSync(linuxPw)) {
      try {
        const pwParent = join(homeDir, ".cache");
        mkdirSync(pwParent, { recursive: true, mode: 0o700 });
        const dstLink = join(pwParent, "ms-playwright");
        if (!existsSync(dstLink)) symlinkSync(linuxPw, dstLink);
      } catch {}
    }
  }
}

export function buildLabChildEnv(
  lab: LabInstance,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const realHome = baseEnv.HOME || homedir();
  let preservedPlaywrightPath = baseEnv.PLAYWRIGHT_BROWSERS_PATH;
  if (!preservedPlaywrightPath && realHome) {
    const darwinPw = join(realHome, "Library", "Caches", "ms-playwright");
    const linuxPw = join(realHome, ".cache", "ms-playwright");
    if (process.platform === "darwin" && existsSync(darwinPw)) {
      preservedPlaywrightPath = darwinPw;
    } else if (existsSync(linuxPw)) {
      preservedPlaywrightPath = linuxPw;
    }
  }
  mkdirSync(lab.homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(lab.xdgStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(lab.xdgCacheDir, { recursive: true, mode: 0o700 });
  mkdirSync(lab.tmpDir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOME: lab.homeDir,
    XDG_STATE_HOME: lab.xdgStateDir,
    XDG_CACHE_HOME: lab.xdgCacheDir,
    TMPDIR: lab.tmpDir,
    ...(preservedPlaywrightPath ? { PLAYWRIGHT_BROWSERS_PATH: preservedPlaywrightPath } : {}),
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  return env;
}

export function getOrCreateLabWorkspace(baseCwd: string, sessionIdOrCtx?: unknown): LabInstance {
  const reg = getRegistry();
  const existingFromPath = findActiveLabForPath(baseCwd);
  if (existingFromPath) return existingFromPath;

  const sessionId = resolveLabSessionId(sessionIdOrCtx);
  const canonBase = safeRealpath(baseCwd);
  if (!existsSync(canonBase) || !statSync(canonBase).isDirectory()) {
    throw new Error(`Cannot materialize @lab: base cwd does not exist or is not a directory: ${baseCwd}`);
  }

  const key = `${sessionId}::${canonBase}`;
  const existing = reg.byKey.get(key);
  if (existing && existsSync(existing.labRoot)) {
    return existing;
  }

  const baseDir = labsStateBaseDir();
  const baseHash = createHash("sha256").update(key).digest("hex").slice(0, 12);
  const slug = `${sanitizeSlug(sessionId, "s", 16)}-${baseHash}-${randomBytes(3).toString("hex")}`;
  const metaDir = join(baseDir, slug);
  const workDir = join(metaDir, "work");
  const homeDir = join(metaDir, "home");
  const xdgStateDir = join(metaDir, "xdg-state");
  const xdgCacheDir = join(metaDir, "xdg-cache");
  const tmpDir = join(metaDir, "tmp");

  mkdirSync(metaDir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgCacheDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  prepareLabSandboxHome(homeDir);

  const cloneMethod = materializeDirTree(canonBase, workDir, canonBase, safeRealpath(workDir), 0);
  const labRoot = safeRealpath(workDir);
  const baseline = captureWorkspaceBaseline(labRoot);

  const inst: LabInstance = {
    key,
    sessionId,
    baseCwd: canonBase,
    labRoot,
    metaDir: safeRealpath(metaDir),
    homeDir: safeRealpath(homeDir),
    xdgStateDir: safeRealpath(xdgStateDir),
    xdgCacheDir: safeRealpath(xdgCacheDir),
    tmpDir: safeRealpath(tmpDir),
    createdAt: Date.now(),
    cloneMethod,
    materializedDepPackages: new Set<string>(),
    baseline,
  };

  reg.byKey.set(key, inst);
  reg.byLabRoot.set(labRoot, inst);
  let sessKeys = reg.bySession.get(sessionId);
  if (!sessKeys) {
    sessKeys = new Set<string>();
    reg.bySession.set(sessionId, sessKeys);
  }
  sessKeys.add(key);

  return inst;
}

export function resolveLabCwd(
  rawCwd: string,
  baseCwd: string,
  sessionIdOrCtx?: unknown,
): LabCwdResolution {
  const parsed = parseLabCwdSpec(rawCwd);
  if (!parsed.isLab) {
    const resolved = resolve(baseCwd, rawCwd);
    const active = findActiveLabForPath(resolved);
    return {
      isLab: Boolean(active),
      effectiveCwd: resolved,
      ...(active ? { lab: active } : {}),
    };
  }
  const lab = getOrCreateLabWorkspace(baseCwd, sessionIdOrCtx);
  const effectiveCwd = parsed.subpath ? resolve(lab.labRoot, parsed.subpath) : lab.labRoot;
  if (!isInsideRoot(lab.labRoot, effectiveCwd)) {
    throw new Error(`Invalid @lab cwd (escapes lab root): ${rawCwd}`);
  }
  if (!existsSync(effectiveCwd) || !statSync(effectiveCwd).isDirectory()) {
    throw new Error(`@lab cwd subpath does not exist or is not a directory: ${rawCwd}`);
  }
  return {
    isLab: true,
    effectiveCwd,
    lab,
    subpath: parsed.subpath,
  };
}

/**
 * On-demand `node_modules/<pkg>` (and `@scope/<pkg>`, `.venv/*`, `target/*`) de-symlink
 * before `edit` or `write` mutates any path inside `@lab`.
 * Replaces ONLY the traversed symlinked package/entry with a real APFS CoW (`cp -c -p -R`)
 * copy inside `@lab` so the real checkout stays 100% untouched byte-for-byte.
 */
export function ensureLabPathMaterialized(
  targetAbsPath: string,
): { materialized: boolean; depPath?: string; lab?: LabInstance } {
  const lab = findActiveLabForPath(targetAbsPath);
  if (!lab) return { materialized: false };

  const lexicalAbs = resolve(targetAbsPath);
  let targetInLab = lexicalAbs;
  if (!isInsideRoot(lab.labRoot, lexicalAbs)) {
    const canonAnc = canonicalizeLexicalWithExistingAncestor(targetAbsPath);
    if (!isInsideRoot(lab.labRoot, canonAnc)) {
      return { materialized: false };
    }
    targetInLab = canonAnc;
  }

  const relFromLab = relative(lab.labRoot, targetInLab);
  if (!relFromLab || relFromLab.startsWith("..") || isAbsolute(relFromLab)) {
    return { materialized: false, lab };
  }

  const segs = relFromLab.split(sep).filter(Boolean);
  let cur = lab.labRoot;
  let materialized = false;
  let depPath: string | undefined;

  for (const seg of segs) {
    cur = join(cur, seg);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch {
      // Does not exist yet (e.g. creating a new file inside an already-materialized parent dir).
      break;
    }
    if (lst.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = realpathSync.native(cur);
      } catch {
        // Dangling symlink inside lab: remove symlink so caller writes cleanly inside lab.
        try { unlinkSync(cur); } catch {}
        materialized = true;
        depPath = toPosixRel(relative(lab.labRoot, cur));
        lab.materializedDepPackages.add(depPath);
        break;
      }
      if (!isInsideRoot(lab.labRoot, realTarget)) {
        const tmpCopy = `${cur}.__lab_cow_${randomBytes(4).toString("hex")}`;
        try {
          copyEntryCowSync(realTarget, tmpCopy);
          unlinkSync(cur);
          renameSync(tmpCopy, cur);
          materialized = true;
          depPath = toPosixRel(relative(lab.labRoot, cur));
          lab.materializedDepPackages.add(depPath);
        } catch (err) {
          try { rmSync(tmpCopy, { recursive: true, force: true }); } catch {}
          throw new Error(
            `Failed to materialize @lab symlinked package '${toPosixRel(relative(lab.labRoot, cur))}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  // Final containment verification: refuse any mutation that would still resolve outside labRoot.
  if (existsSync(targetInLab)) {
    const finalReal = safeRealpath(targetInLab);
    if (!isInsideRoot(lab.labRoot, finalReal)) {
      throw new Error(`Refused @lab mutation escaping sandbox root: ${targetAbsPath}`);
    }
  } else {
    const ancReal = canonicalizeLexicalWithExistingAncestor(targetInLab);
    if (!isInsideRoot(lab.labRoot, ancReal)) {
      throw new Error(`Refused @lab mutation escaping sandbox root: ${targetAbsPath}`);
    }
  }

  return { materialized, ...(depPath ? { depPath } : {}), lab };
}

export function formatLabReceiptTag(displayPath: string, hash?: string): string {
  return `[@lab: ${displayPath}${hash ? `#${hash}` : ""} — sandbox twin; real workspace untouched. Call lab.promote() to apply or lab.reset() to discard]`;
}

interface WalkedFileEntry {
  absPath: string;
  size: number;
  mtimeMs: number;
}

function walkWorkspaceFiles(
  rootDir: string,
  opts: { includeDeps?: boolean; labRootForSymlinkGuard?: string; skipExternalSymlinks?: boolean } = {},
): Map<string, WalkedFileEntry> {
  const result = new Map<string, WalkedFileEntry>();
  const includeDeps = opts.includeDeps === true;

  const visit = (dir: string, relPrefix: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ALWAYS_SKIP_DIRS.has(ent.name) || IGNORED_DIFF_BASENAMES.has(ent.name)) continue;
      if (!includeDeps && HEAVY_DEP_DIRS.has(ent.name)) continue;
      const abs = join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;

      if (ent.isSymbolicLink()) {
        if (opts.skipExternalSymlinks && opts.labRootForSymlinkGuard) {
          try {
            const realTarget = realpathSync.native(abs);
            if (!isInsideRoot(opts.labRootForSymlinkGuard, realTarget)) continue;
          } catch {
            continue;
          }
        }
        // Do not descend through symlinks during diff walks.
        continue;
      }

      if (ent.isDirectory()) {
        visit(abs, rel);
      } else if (ent.isFile()) {
        try {
          const st = statSync(abs);
          result.set(rel, { absPath: abs, size: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  };

  visit(rootDir, "");
  return result;
}

function filesDiffer(a: WalkedFileEntry, b: WalkedFileEntry): boolean {
  if (a.size !== b.size) return true;
  try {
    const bufA = readFileSync(a.absPath);
    const bufB = readFileSync(b.absPath);
    return !bufA.equals(bufB);
  } catch {
    return true;
  }
}

function computeFileDigest(absPath: string): LabBaselineEntry | undefined {
  try {
    const buf = readFileSync(absPath);
    return {
      sha256: createHash("sha256").update(buf).digest("hex"),
      size: buf.length,
    };
  } catch {
    return undefined;
  }
}

function captureWorkspaceBaseline(labRoot: string): Map<string, LabBaselineEntry> {
  const walked = walkWorkspaceFiles(labRoot, {
    includeDeps: false,
    labRootForSymlinkGuard: labRoot,
    skipExternalSymlinks: true,
  });
  const baseline = new Map<string, LabBaselineEntry>();
  for (const [rel, entry] of walked.entries()) {
    const digest = computeFileDigest(entry.absPath);
    if (digest) baseline.set(rel, digest);
  }
  return baseline;
}

function entryMatchesBaseline(
  entry: WalkedFileEntry,
  baseline: LabBaselineEntry,
): { matches: boolean; digest?: LabBaselineEntry } {
  if (entry.size !== baseline.size) {
    return { matches: false };
  }
  const digest = computeFileDigest(entry.absPath);
  if (!digest) return { matches: false };
  return { matches: digest.size === baseline.size && digest.sha256 === baseline.sha256, digest };
}

export function getLabStatus(opts: {
  baseCwd?: string;
  sessionId?: unknown;
  includeDeps?: boolean;
} = {}): LabStatusResult {
  const lab = findActiveLabForSession(opts.baseCwd, resolveLabSessionId(opts.sessionId));
  if (!lab || !existsSync(lab.labRoot)) {
    return {
      active: false,
      labRoot: null,
      modifiedFiles: [],
      deletedFiles: [],
      createdFiles: [],
      conflicts: [],
    };
  }

  const includeDeps = opts.includeDeps === true;
  const labFiles = walkWorkspaceFiles(lab.labRoot, {
    includeDeps,
    labRootForSymlinkGuard: lab.labRoot,
    skipExternalSymlinks: true,
  });
  const baseFiles = walkWorkspaceFiles(lab.baseCwd, {
    includeDeps: false,
  });

  const modifiedFiles: string[] = [];
  const createdFiles: string[] = [];
  const deletedFiles: string[] = [];
  const conflicts: string[] = [];

  const labWorkspacePaths = new Set<string>();
  for (const [rel, labEntry] of labFiles.entries()) {
    if (isDepRelativePath(rel)) {
      if (!includeDeps) continue;
      // Only inspect dep files inside packages that were actually materialized in @lab.
      const baseAbs = join(lab.baseCwd, rel);
      if (!existsSync(baseAbs)) {
        createdFiles.push(rel);
      } else {
        try {
          const baseSt = statSync(baseAbs);
          if (filesDiffer(labEntry, { absPath: baseAbs, size: baseSt.size, mtimeMs: baseSt.mtimeMs })) {
            modifiedFiles.push(rel);
          }
        } catch {
          modifiedFiles.push(rel);
        }
      }
      continue;
    }
    labWorkspacePaths.add(rel);
  }

  // 3-way baseline comparison: B0 = recorded @lab baseline, L = @lab, R = real baseCwd.
  // A file is only classified as modified/created/deleted in @lab when L differs from B0,
  // so newer edits/creations/deletions in baseCwd are NEVER overwritten by untouched @lab copies.
  const baseline = lab.baseline instanceof Map ? lab.baseline : new Map<string, LabBaselineEntry>();
  const allWorkspacePaths = new Set<string>([
    ...baseline.keys(),
    ...labWorkspacePaths,
    ...baseFiles.keys(),
  ]);

  for (const rel of allWorkspacePaths) {
    const b0 = baseline.get(rel);
    const labEntry = labFiles.get(rel);
    const baseEntry = baseFiles.get(rel);

    if (b0) {
      if (labEntry) {
        const labVsB0 = entryMatchesBaseline(labEntry, b0);
        if (labVsB0.matches) {
          // @lab never modified this file from its baseline snapshot.
          continue;
        }
        if (!baseEntry) {
          // @lab edited while baseCwd deleted -> conflict.
          createdFiles.push(rel);
          conflicts.push(rel);
          continue;
        }
        const baseVsB0 = entryMatchesBaseline(baseEntry, b0);
        if (baseVsB0.matches) {
          modifiedFiles.push(rel);
          continue;
        }
        // Both @lab and baseCwd changed from baseline; check if they converged identically.
        const labDigest = labVsB0.digest ?? computeFileDigest(labEntry.absPath);
        const baseDigest = baseVsB0.digest ?? computeFileDigest(baseEntry.absPath);
        if (
          labDigest &&
          baseDigest &&
          labDigest.size === baseDigest.size &&
          labDigest.sha256 === baseDigest.sha256
        ) {
          continue;
        }
        modifiedFiles.push(rel);
        conflicts.push(rel);
      } else {
        // @lab deleted a file that existed at baseline.
        if (!baseEntry) continue;
        const baseVsB0 = entryMatchesBaseline(baseEntry, b0);
        deletedFiles.push(rel);
        if (!baseVsB0.matches) {
          conflicts.push(rel);
        }
      }
    } else {
      if (!labEntry) {
        // Created in baseCwd after @lab materialized; untouched in @lab.
        continue;
      }
      if (!baseEntry) {
        createdFiles.push(rel);
        continue;
      }
      if (!filesDiffer(labEntry, baseEntry)) {
        continue;
      }
      modifiedFiles.push(rel);
      conflicts.push(rel);
    }
  }

  modifiedFiles.sort();
  createdFiles.sort();
  deletedFiles.sort();
  conflicts.sort();

  return {
    active: true,
    labRoot: lab.labRoot,
    baseCwd: lab.baseCwd,
    modifiedFiles,
    deletedFiles,
    createdFiles,
    conflicts,
    ...(includeDeps ? { materializedDeps: [...lab.materializedDepPackages].sort() } : {}),
  };
}

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type DiffOp = { kind: "eq" | "del" | "add"; line: string };

function computeLineOps(before: string[], after: string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix
    && suffix < after.length - prefix
    && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }
  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: "eq", line: before[i]! });

  const n = midBefore.length;
  const m = midAfter.length;
  if (n === 0) {
    for (const line of midAfter) ops.push({ kind: "add", line });
  } else if (m === 0) {
    for (const line of midBefore) ops.push({ kind: "del", line });
  } else if (n * m <= 250_000) {
    // Exact LCS DP on the changed middle slice.
    const cols = m + 1;
    const dp = new Int32Array((n + 1) * cols);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midBefore[i] === midAfter[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * cols + j]!;
          const right = dp[i * cols + (j + 1)]!;
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: "eq", line: midBefore[i]! });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        ops.push({ kind: "del", line: midBefore[i]! });
        i++;
      } else {
        ops.push({ kind: "add", line: midAfter[j]! });
        j++;
      }
    }
    while (i < n) ops.push({ kind: "del", line: midBefore[i++]! });
    while (j < m) ops.push({ kind: "add", line: midAfter[j++]! });
  } else {
    for (const line of midBefore) ops.push({ kind: "del", line });
    for (const line of midAfter) ops.push({ kind: "add", line });
  }

  for (let i = before.length - suffix; i < before.length; i++) {
    ops.push({ kind: "eq", line: before[i]! });
  }
  return ops;
}

function formatUnifiedFileDiff(
  relPath: string,
  beforeBuf: Buffer | null,
  afterBuf: Buffer | null,
  contextLines = 3,
): string {
  const isBin = (buf: Buffer | null): boolean => {
    if (!buf) return false;
    const limit = Math.min(buf.length, 8192);
    for (let i = 0; i < limit; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  };
  if (isBin(beforeBuf) || isBin(afterBuf)) {
    return `Binary files a/${relPath} and b/${relPath} differ`;
  }
  const beforeLines = beforeBuf ? splitDiffLines(beforeBuf.toString("utf8")) : [];
  const afterLines = afterBuf ? splitDiffLines(afterBuf.toString("utf8")) : [];
  const ops = computeLineOps(beforeLines, afterLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind !== "eq") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return "";

  const headerA = beforeBuf === null ? "/dev/null" : `a/${relPath}`;
  const headerB = afterBuf === null ? "/dev/null" : `b/${relPath}`;
  const out: string[] = [`--- ${headerA}`, `+++ ${headerB}`];

  // Group change indices into hunks with contextLines surrounding each change.
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  // Precompute 1-based line numbers before each op.
  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let ol = 1;
  let nl = 1;
  for (const op of ops) {
    oldLineAt.push(ol);
    newLineAt.push(nl);
    if (op.kind !== "add") ol++;
    if (op.kind !== "del") nl++;
  }

  for (const h of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = h.start; i <= h.end; i++) {
      const op = ops[i]!;
      if (op.kind === "eq") {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.kind === "del") {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineAt[h.start]! - 1) : oldLineAt[h.start]!;
    const newStart = newCount === 0 ? Math.max(0, newLineAt[h.start]! - 1) : newLineAt[h.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }
  return out.join("\n");
}

function normalizeFilterPaths(paths?: readonly string[]): Set<string> | undefined {
  if (!Array.isArray(paths) || paths.length === 0) return undefined;
  const set = new Set<string>();
  for (const raw of paths) {
    const clean = toPosixRel(String(raw ?? "").trim()).replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
    if (clean) set.add(clean);
  }
  return set.size > 0 ? set : undefined;
}

function matchesFilterSet(relPath: string, filterSet: Set<string> | undefined): boolean {
  if (!filterSet) return true;
  if (filterSet.has(relPath)) return true;
  for (const f of filterSet) {
    if (relPath.startsWith(`${f}/`)) return true;
  }
  return false;
}

export function getLabDiff(opts: {
  baseCwd?: string;
  sessionId?: unknown;
  paths?: readonly string[];
  includeDeps?: boolean;
} = {}): LabDiffResult {
  const status = getLabStatus({
    baseCwd: opts.baseCwd,
    sessionId: opts.sessionId,
    includeDeps: opts.includeDeps,
  });
  if (!status.active || !status.labRoot || !status.baseCwd) {
    return {
      active: false,
      labRoot: null,
      diff: "",
      files: [],
      modifiedFiles: [],
      createdFiles: [],
      deletedFiles: [],
      conflicts: [],
    };
  }

  const filterSet = normalizeFilterPaths(opts.paths);
  const createdFiles = status.createdFiles.filter((p) => matchesFilterSet(p, filterSet));
  const modifiedFiles = status.modifiedFiles.filter((p) => matchesFilterSet(p, filterSet));
  const deletedFiles = status.deletedFiles.filter((p) => matchesFilterSet(p, filterSet));
  const conflicts = status.conflicts.filter((p) => matchesFilterSet(p, filterSet));

  const files: LabDiffFile[] = [
    ...modifiedFiles.map((path) => ({ path, status: "modified" as const })),
    ...createdFiles.map((path) => ({ path, status: "created" as const })),
    ...deletedFiles.map((path) => ({ path, status: "deleted" as const })),
  ].sort((a, b) => a.path.localeCompare(b.path));

  const patches: string[] = [];
  for (const f of files) {
    const baseAbs = join(status.baseCwd, f.path);
    const labAbs = join(status.labRoot, f.path);
    const beforeBuf = f.status === "created" || !existsSync(baseAbs) ? null : readFileSync(baseAbs);
    const afterBuf = f.status === "deleted" || !existsSync(labAbs) ? null : readFileSync(labAbs);
    const patch = formatUnifiedFileDiff(f.path, beforeBuf, afterBuf, 3);
    if (patch) patches.push(patch);
  }

  return {
    active: true,
    labRoot: status.labRoot,
    diff: patches.join("\n\n"),
    files,
    modifiedFiles,
    createdFiles,
    deletedFiles,
    conflicts,
  };
}

export function promoteLab(opts: {
  baseCwd?: string;
  sessionId?: unknown;
  paths?: readonly string[];
  force?: boolean;
  recordSnapshot?: (
    canonicalPath: string,
    text: string,
    seenLines?: Iterable<number>,
  ) => { tag: string; digest: string } | undefined;
} = {}): LabPromoteResult {
  const lab = findActiveLabForSession(opts.baseCwd, resolveLabSessionId(opts.sessionId));
  if (!lab || !existsSync(lab.labRoot)) {
    return {
      ok: false,
      promotedFiles: [],
      labRoot: null,
      error: "No active @lab workspace for this session.",
    };
  }

  // Strictly refuse promoting dependency paths (node_modules, .venv, venv, target) or traversals.
  if (Array.isArray(opts.paths)) {
    for (const raw of opts.paths) {
      const clean = toPosixRel(String(raw ?? "").trim()).replace(/^\.\//, "");
      if (!clean) continue;
      if (clean.includes("\0") || isAbsolute(clean) || clean.split("/").includes("..")) {
        return {
          ok: false,
          promotedFiles: [],
          labRoot: lab.labRoot,
          error: `Refused invalid promote path: ${raw}`,
        };
      }
      if (isDepRelativePath(clean)) {
        return {
          ok: false,
          promotedFiles: [],
          labRoot: lab.labRoot,
          error: `Refused to promote dependency path '${clean}' from @lab (node_modules/.venv/target debug edits stay sandboxed).`,
        };
      }
    }
  }

  const status = getLabStatus({
    baseCwd: lab.baseCwd,
    sessionId: lab.sessionId,
    includeDeps: false,
  });
  const filterSet = normalizeFilterPaths(opts.paths);

  const matchingConflicts = status.conflicts.filter((p) => matchesFilterSet(p, filterSet)).sort();
  if (matchingConflicts.length > 0 && opts.force !== true) {
    return {
      ok: false,
      promotedFiles: [],
      conflicts: matchingConflicts,
      labRoot: lab.labRoot,
      error: `Refused to promote ${matchingConflicts.length} conflicted file(s) modified in both real workspace and @lab (${matchingConflicts.join(", ")}). Inspect with lab.diff(), promote non-conflicted files via lab.promote({ paths: [...] }), or pass { force: true } to overwrite.`,
    };
  }

  const toCopy = [
    ...status.createdFiles.filter((p) => matchesFilterSet(p, filterSet)),
    ...status.modifiedFiles.filter((p) => matchesFilterSet(p, filterSet)),
  ].sort();
  const toDelete = status.deletedFiles.filter((p) => matchesFilterSet(p, filterSet)).sort();

  // Stage backups so promotion is all-or-nothing atomic on I/O failures.
  const backups: Array<{ destAbs: string; existed: boolean; prevBytes?: Buffer; prevMode?: number }> = [];
  const writtenTargets: Array<{ rel: string; destAbs: string; buf: Buffer }> = [];

  try {
    for (const rel of toCopy) {
      const srcAbs = join(lab.labRoot, rel);
      const destAbs = join(lab.baseCwd, rel);
      if (!isInsideRoot(lab.baseCwd, resolve(destAbs))) {
        throw new Error(`Refused promote destination escaping base workspace: ${rel}`);
      }
      const buf = readFileSync(srcAbs);
      const srcMode = statSync(srcAbs).mode & 0o777;
      const existed = existsSync(destAbs);
      const prevBytes = existed ? readFileSync(destAbs) : undefined;
      const prevMode = existed ? (statSync(destAbs).mode & 0o777) : undefined;
      backups.push({ destAbs, existed, prevBytes, prevMode });

      mkdirSync(dirname(destAbs), { recursive: true });
      const tmpDest = `${destAbs}.__lab_promote_${randomBytes(4).toString("hex")}`;
      writeFileSync(tmpDest, buf, { mode: srcMode || 0o644 });
      renameSync(tmpDest, destAbs);
      writtenTargets.push({ rel, destAbs, buf });
    }

    for (const rel of toDelete) {
      const destAbs = join(lab.baseCwd, rel);
      if (!isInsideRoot(lab.baseCwd, resolve(destAbs))) {
        throw new Error(`Refused delete destination escaping base workspace: ${rel}`);
      }
      if (existsSync(destAbs)) {
        backups.push({
          destAbs,
          existed: true,
          prevBytes: readFileSync(destAbs),
          prevMode: statSync(destAbs).mode & 0o777,
        });
        unlinkSync(destAbs);
      }
    }
  } catch (err) {
    // Roll back any landed writes/deletes in reverse order.
    for (const b of backups.reverse()) {
      try {
        if (b.existed && b.prevBytes !== undefined) {
          mkdirSync(dirname(b.destAbs), { recursive: true });
          writeFileSync(b.destAbs, b.prevBytes, b.prevMode ? { mode: b.prevMode } : undefined);
        } else if (!b.existed && existsSync(b.destAbs)) {
          unlinkSync(b.destAbs);
        }
      } catch {}
    }
    return {
      ok: false,
      promotedFiles: [],
      labRoot: lab.labRoot,
      error: `lab.promote failed and rolled back cleanly: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Seed SnapshotStore #HASH authority on the real canonical paths.
  const bridge = (globalThis as Record<PropertyKey, any>)[SNAPSHOT_AUTHORITY_BRIDGE_KEY];
  const recordFn = opts.recordSnapshot
    ?? (typeof bridge?.recordSnapshotAuthority === "function"
      ? (canonicalPath: string, text: string, seenLines?: Iterable<number>) =>
          bridge.recordSnapshotAuthority(canonicalPath, text, seenLines)
      : undefined);

  const promotedFiles: LabPromotedFile[] = [];
  for (const item of writtenTargets) {
    const canonicalDest = safeRealpath(item.destAbs);
    const isBinary = item.buf.subarray(0, 8192).includes(0);
    let hash: string;
    if (!isBinary) {
      const text = item.buf.toString("utf8");
      const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const rawLines = normalized.split("\n");
      if (normalized.endsWith("\n")) rawLines.pop();
      const seenLines = rawLines.map((_, idx) => idx + 1);
      const recorded = recordFn ? recordFn(canonicalDest, text, seenLines) : undefined;
      hash = recorded?.tag ?? computeSnapshotTagLocal(text);
    } else {
      hash = createHash("sha256").update(item.buf).digest("hex").toUpperCase().slice(0, PUBLIC_HASH_LENGTH);
    }
    promotedFiles.push({ path: item.rel, hash });
  }

  // Sync @lab baseline timestamp so newly promoted files are baseline-clean.
  if (lab.baseline instanceof Map) {
    for (const item of writtenTargets) {
      lab.baseline.set(item.rel, {
        sha256: createHash("sha256").update(item.buf).digest("hex"),
        size: item.buf.length,
      });
    }
    for (const rel of toDelete) {
      lab.baseline.delete(rel);
    }
  }
  lab.createdAt = Date.now();

  return {
    ok: true,
    promotedFiles,
    ...(toDelete.length > 0 ? { deletedFiles: toDelete } : {}),
    labRoot: lab.labRoot,
  };
}

function unregisterLab(inst: LabInstance): void {
  const reg = getRegistry();
  reg.byKey.delete(inst.key);
  reg.byLabRoot.delete(inst.labRoot);
  const sessKeys = reg.bySession.get(inst.sessionId);
  if (sessKeys) {
    sessKeys.delete(inst.key);
    if (sessKeys.size === 0) reg.bySession.delete(inst.sessionId);
  }
}

export function resetLab(opts: {
  baseCwd?: string;
  sessionId?: unknown;
} = {}): LabResetResult {
  const lab = findActiveLabForSession(opts.baseCwd, resolveLabSessionId(opts.sessionId));
  if (!lab) {
    return { ok: true, removed: false, labRoot: null };
  }
  unregisterLab(lab);
  try {
    rmSync(lab.metaDir, { recursive: true, force: true });
  } catch {}
  return { ok: true, removed: true, labRoot: lab.labRoot };
}

export function cleanupSessionLabs(sessionIdOrCtx?: unknown): { removed: number; paths: string[] } {
  const reg = getRegistry();
  const sid = resolveLabSessionId(sessionIdOrCtx);
  const keys = reg.bySession.get(sid);
  if (!keys || keys.size === 0) return { removed: 0, paths: [] };
  const removedPaths: string[] = [];
  for (const key of [...keys]) {
    const inst = reg.byKey.get(key);
    if (!inst) continue;
    unregisterLab(inst);
    try {
      rmSync(inst.metaDir, { recursive: true, force: true });
    } catch {}
    removedPaths.push(inst.metaDir);
  }
  return { removed: removedPaths.length, paths: removedPaths };
}

export function getUnpromotedLabWorkspaceFiles(opts: {
  sessionId?: unknown;
  baseCwd?: string;
} = {}): { active: boolean; labRoot: string | null; files: string[] } {
  const status = getLabStatus({
    baseCwd: opts.baseCwd,
    sessionId: opts.sessionId,
    includeDeps: false,
  });
  if (!status.active) {
    return { active: false, labRoot: null, files: [] };
  }
  const files = [...status.modifiedFiles, ...status.createdFiles].sort();
  return {
    active: true,
    labRoot: status.labRoot,
    files,
  };
}
