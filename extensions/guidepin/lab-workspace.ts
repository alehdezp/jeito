// Shared Copy-on-Write `@lab` Workspace Twin Manager.
//
// Canonical owner: `shared/lab-workspace.ts`.
// Each extension ships a byte-identical local copy inside its own workspace root:
//   - extensions/codeweave-pi/src/core/lab-workspace.ts
//   - extensions/shell/lab-workspace.ts
//   - extensions/guidepin/lab-workspace.ts
// All copies share one process-wide registry via `globalThis[Symbol.for("pi.jeito.labWorkspace.v1")]`.
// Zero external dependencies (Node stdlib only).

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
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
const MAX_BASE_BLOB_BYTES = 2 * 1024 * 1024;
export const DEFAULT_LAB_BRANCH = "default";
export const LAB_BRANCH_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/i;

export type LabCloneMethod = "apfs_clonefile" | "reflink" | "copy_with_dep_symlinks";

export interface LabBaselineEntry {
  sha256: string;
  size: number;
}

export interface LabInstance {
  key: string;
  sessionId: string;
  branch: string;
  baseCwd: string;
  labRoot: string;
  metaDir: string;
  baseBlobsDir: string;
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
  branch?: string;
  subpath?: string;
}

export interface LabConflictHunk {
  startLine: number;
  endLine: number;
  realPreview: string;
  labPreview: string;
}

export interface LabConflictDetail {
  path: string;
  reason: string;
  hunks?: LabConflictHunk[];
}

export interface LabStatusResult {
  active: boolean;
  branch?: string;
  branches?: string[];
  labRoot: string | null;
  baseCwd?: string;
  modifiedFiles: string[];
  deletedFiles: string[];
  createdFiles: string[];
  conflicts: string[];
  materializedDeps?: string[];
  error?: string;
}

export interface LabListItem {
  branch: string;
  labRoot: string;
  baseCwd: string;
  createdAt: number;
  cloneMethod: LabCloneMethod;
  modifiedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  conflicts: string[];
}

export interface LabListResult {
  active: boolean;
  labs: LabListItem[];
  branches: string[];
}

export interface LabDiffFile {
  path: string;
  status: "created" | "modified" | "deleted";
}

export interface LabDiffResult {
  active: boolean;
  branch?: string;
  from?: string;
  to?: string;
  fromRoot?: string;
  toRoot?: string;
  labRoot: string | null;
  diff: string;
  files: LabDiffFile[];
  modifiedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  conflicts: string[];
  error?: string;
}

export interface LabPromotedFile {
  path: string;
  hash: string;
  merged?: boolean;
}

export interface LabPromoteResult {
  ok: boolean;
  branch?: string;
  promotedFiles: LabPromotedFile[];
  mergedFiles?: string[];
  deletedFiles?: string[];
  conflicts?: string[];
  conflictDetails?: LabConflictDetail[];
  syntaxErrors?: Array<{ path: string; text: string }>;
  labRoot?: string | null;
  error?: string;
}

export interface LabSyncResult {
  ok: boolean;
  active: boolean;
  branch?: string;
  labRoot: string | null;
  syncedFiles: string[];
  fastForwardedFiles: string[];
  mergedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  conflicts: string[];
  conflictDetails?: LabConflictDetail[];
  syntaxErrors?: Array<{ path: string; text: string }>;
  error?: string;
}

export interface LabResetResult {
  ok: boolean;
  removed: boolean;
  branch?: string;
  removedBranches?: string[];
  labRoot?: string | null;
  error?: string;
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

export function normalizeLabBranch(raw?: unknown): string {
  if (raw === undefined || raw === null) return DEFAULT_LAB_BRANCH;
  let trimmed = String(raw).trim();
  if (!trimmed || trimmed === "@lab") return DEFAULT_LAB_BRANCH;
  if (trimmed.startsWith("@lab:")) trimmed = trimmed.slice(5).trim();
  if (!trimmed) return DEFAULT_LAB_BRANCH;
  if (!LAB_BRANCH_RE.test(trimmed)) {
    throw new Error(`Invalid @lab branch name '${trimmed}' (must match ${LAB_BRANCH_RE.source}).`);
  }
  return trimmed;
}

export function isLabCwdSpec(rawCwd: unknown): boolean {
  if (typeof rawCwd !== "string") return false;
  const trimmed = rawCwd.trim();
  return (
    trimmed === "@lab"
    || trimmed.startsWith("@lab/")
    || trimmed.startsWith("@lab\\")
    || trimmed.startsWith("@lab:")
  );
}

export function parseLabCwdSpec(rawCwd: string): { isLab: true; branch: string; subpath: string } | { isLab: false } {
  const trimmed = String(rawCwd ?? "").trim();
  if (!isLabCwdSpec(trimmed)) return { isLab: false };
  if (trimmed.includes("\0")) {
    throw new Error("Invalid @lab cwd: NUL byte is not allowed.");
  }
  let branch = DEFAULT_LAB_BRANCH;
  let rest = "";
  if (trimmed.startsWith("@lab:")) {
    const afterColon = trimmed.slice(5);
    const fwdIdx = afterColon.indexOf("/");
    const bwdIdx = afterColon.indexOf("\\");
    const slashIdx = fwdIdx >= 0 && bwdIdx >= 0 ? Math.min(fwdIdx, bwdIdx) : Math.max(fwdIdx, bwdIdx);
    const rawBranch = slashIdx >= 0 ? afterColon.slice(0, slashIdx) : afterColon;
    if (!rawBranch || !LAB_BRANCH_RE.test(rawBranch)) {
      throw new Error(`Invalid @lab branch name in cwd '${rawCwd}' (must match ${LAB_BRANCH_RE.source}).`);
    }
    branch = rawBranch;
    rest = slashIdx >= 0 ? afterColon.slice(slashIdx + 1) : "";
  } else if (trimmed.length > 4) {
    rest = trimmed.slice(5);
  }
  const normalized = rest.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (normalized) {
    const segs = normalized.split("/").filter(Boolean);
    if (segs.some((s) => s === "..")) {
      throw new Error(`Invalid @lab cwd subpath (path traversal refused): ${rawCwd}`);
    }
  }
  return { isLab: true, branch, subpath: normalized };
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

function sortLabInstances(list: LabInstance[]): LabInstance[] {
  return list.sort((a, b) => {
    const ab = a.branch || DEFAULT_LAB_BRANCH;
    const bb = b.branch || DEFAULT_LAB_BRANCH;
    if (ab === DEFAULT_LAB_BRANCH && bb !== DEFAULT_LAB_BRANCH) return -1;
    if (bb === DEFAULT_LAB_BRANCH && ab !== DEFAULT_LAB_BRANCH) return 1;
    return ab.localeCompare(bb);
  });
}

export function findAllActiveLabsForSession(baseCwd: string | undefined, sessionId?: unknown): LabInstance[] {
  const reg = getRegistry();
  const sid = resolveLabSessionId(sessionId);
  const byPath = baseCwd ? findActiveLabForPath(baseCwd) : undefined;
  const effectiveBase = byPath ? byPath.baseCwd : (baseCwd ? safeRealpath(baseCwd) : undefined);
  const found: LabInstance[] = [];
  const seen = new Set<string>();
  for (const inst of reg.byKey.values()) {
    if (inst.sessionId !== sid || !existsSync(inst.labRoot)) continue;
    if (effectiveBase && inst.baseCwd !== effectiveBase && !isInsideRoot(inst.baseCwd, effectiveBase)) {
      continue;
    }
    if (!seen.has(inst.key)) {
      seen.add(inst.key);
      found.push(inst);
    }
  }
  return sortLabInstances(found);
}

export function findActiveLabForSession(
  baseCwd: string | undefined,
  sessionId?: unknown,
  branch?: string,
): LabInstance | undefined {
  const reg = getRegistry();
  const explicitBranch = typeof branch === "string" && branch.trim() ? normalizeLabBranch(branch) : undefined;
  const byPath = baseCwd ? findActiveLabForPath(baseCwd) : undefined;
  if (byPath) {
    if (!explicitBranch || (byPath.branch || DEFAULT_LAB_BRANCH) === explicitBranch) {
      return byPath;
    }
    baseCwd = byPath.baseCwd;
  }
  const sid = resolveLabSessionId(sessionId);
  const targetBranch = explicitBranch ?? DEFAULT_LAB_BRANCH;
  if (baseCwd) {
    const canonBase = safeRealpath(baseCwd);
    const exact = reg.byKey.get(`${sid}::${canonBase}::${targetBranch}`)
      ?? (targetBranch === DEFAULT_LAB_BRANCH ? reg.byKey.get(`${sid}::${canonBase}`) : undefined);
    if (exact && existsSync(exact.labRoot)) return exact;
    // Also check if baseCwd is a subdirectory of an existing lab's baseCwd in the same session.
    for (const inst of reg.byKey.values()) {
      if (
        inst.sessionId === sid
        && (inst.branch || DEFAULT_LAB_BRANCH) === targetBranch
        && existsSync(inst.labRoot)
        && isInsideRoot(inst.baseCwd, canonBase)
      ) {
        return inst;
      }
    }
    // When no explicit branch was requested and "default" is absent, auto-select if exactly 1 named branch exists.
    if (!explicitBranch) {
      const all = findAllActiveLabsForSession(canonBase, sid);
      if (all.length === 1) return all[0];
    }
    return undefined;
  }
  // Fallback when baseCwd wasn't supplied: match explicit branch or default/sole active lab for this session.
  const all = findAllActiveLabsForSession(undefined, sid);
  if (explicitBranch) {
    return all.find((inst) => (inst.branch || DEFAULT_LAB_BRANCH) === explicitBranch);
  }
  const def = all.find((inst) => (inst.branch || DEFAULT_LAB_BRANCH) === DEFAULT_LAB_BRANCH);
  if (def) return def;
  return all.length === 1 ? all[0] : undefined;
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
  nestedLabsDir?: string,
): LabCloneMethod {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  const batchClone: string[] = [];
  let method: LabCloneMethod = process.platform === "darwin" ? "apfs_clonefile" : "copy_with_dep_symlinks";

  for (const ent of entries) {
    if (ALWAYS_SKIP_DIRS.has(ent.name)) continue;
    const srcEntry = join(srcDir, ent.name);
    if (nestedLabsDir && (srcEntry === nestedLabsDir || isInsideRoot(srcEntry, nestedLabsDir))) {
      if (srcEntry === nestedLabsDir) continue;
      if (ent.isDirectory() && !ent.isSymbolicLink()) {
        const subMethod = materializeDirTree(srcEntry, join(dstDir, ent.name), baseCwd, labRoot, depth + 1, nestedLabsDir);
        if (subMethod === "copy_with_dep_symlinks") method = subMethod;
        continue;
      }
    }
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
        const subMethod = materializeDirTree(srcEntry, dstEntry, baseCwd, labRoot, depth + 1, nestedLabsDir);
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

export function getOrCreateLabWorkspace(
  baseCwd: string,
  sessionIdOrCtx?: unknown,
  branch: string = DEFAULT_LAB_BRANCH,
): LabInstance {
  const reg = getRegistry();
  const normBranch = normalizeLabBranch(branch);
  const existingFromPath = findActiveLabForPath(baseCwd);
  if (existingFromPath) {
    if ((existingFromPath.branch || DEFAULT_LAB_BRANCH) === normBranch) {
      return existingFromPath;
    }
    baseCwd = existingFromPath.baseCwd;
  }

  const sessionId = resolveLabSessionId(sessionIdOrCtx);
  const canonBase = safeRealpath(baseCwd);
  if (!existsSync(canonBase) || !statSync(canonBase).isDirectory()) {
    throw new Error(`Cannot materialize @lab: base cwd does not exist or is not a directory: ${baseCwd}`);
  }

  const key = `${sessionId}::${canonBase}::${normBranch}`;
  const existing = reg.byKey.get(key);
  if (existing && existsSync(existing.labRoot)) {
    return existing;
  }

  const baseDir = labsStateBaseDir();
  const baseHash = createHash("sha256").update(key).digest("hex").slice(0, 12);
  const branchSlug = sanitizeSlug(normBranch, "def", 12);
  const slug = `${sanitizeSlug(sessionId, "s", 16)}-${branchSlug}-${baseHash}-${randomBytes(3).toString("hex")}`;
  const metaDir = join(baseDir, slug);
  const workDir = join(metaDir, "work");
  const baseBlobsDir = join(metaDir, "base-blobs");
  const homeDir = join(metaDir, "home");
  const xdgStateDir = join(metaDir, "xdg-state");
  const xdgCacheDir = join(metaDir, "xdg-cache");
  const tmpDir = join(metaDir, "tmp");

  mkdirSync(metaDir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(baseBlobsDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgStateDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgCacheDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  prepareLabSandboxHome(homeDir);

  const nestedLabsDir = isInsideRoot(canonBase, baseDir) && baseDir !== canonBase ? baseDir : undefined;
  const cloneMethod = materializeDirTree(canonBase, workDir, canonBase, safeRealpath(workDir), 0, nestedLabsDir);
  const labRoot = safeRealpath(workDir);
  const canonBaseBlobsDir = safeRealpath(baseBlobsDir);
  const baseline = captureWorkspaceBaseline(labRoot, canonBaseBlobsDir);

  const inst: LabInstance = {
    key,
    sessionId,
    branch: normBranch,
    baseCwd: canonBase,
    labRoot,
    metaDir: safeRealpath(metaDir),
    baseBlobsDir: canonBaseBlobsDir,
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
      ...(active ? { lab: active, branch: active.branch || DEFAULT_LAB_BRANCH } : {}),
    };
  }
  const lab = getOrCreateLabWorkspace(baseCwd, sessionIdOrCtx, parsed.branch);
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
    branch: lab.branch || DEFAULT_LAB_BRANCH,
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
    // Lazily ensure original base-blob bytes are captured before the first mutation on this file.
    const relPosix = toPosixRel(relFromLab);
    if (!isDepRelativePath(relPosix)) {
      ensureBaseBlobForFile(lab, relPosix, finalReal);
    }
  } else {
    const ancReal = canonicalizeLexicalWithExistingAncestor(targetInLab);
    if (!isInsideRoot(lab.labRoot, ancReal)) {
      throw new Error(`Refused @lab mutation escaping sandbox root: ${targetAbsPath}`);
    }
  }

  return { materialized, ...(depPath ? { depPath } : {}), lab };
}

export function formatLabReceiptTag(displayPath: string, hash?: string, branch?: string): string {
  const label = branch && branch !== DEFAULT_LAB_BRANCH ? `@lab:${branch}` : "@lab";
  const promoteCall = branch && branch !== DEFAULT_LAB_BRANCH ? `lab.promote({ branch: "${branch}" })` : "lab.promote()";
  const resetCall = branch && branch !== DEFAULT_LAB_BRANCH ? `lab.reset({ branch: "${branch}" })` : "lab.reset()";
  return `[${label}: ${displayPath}${hash ? `#${hash}` : ""} — sandbox twin; real workspace untouched. Call ${promoteCall} to apply or ${resetCall} to discard]`;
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

function isBinaryBuffer(buf: Buffer | null | undefined): boolean {
  if (!buf) return false;
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function saveBaseBlobBytes(baseBlobsDir: string, sha256: string, srcAbsOrBuf: string | Buffer): string | undefined {
  if (!baseBlobsDir || !sha256) return undefined;
  const blobPath = join(baseBlobsDir, sha256);
  if (existsSync(blobPath)) return blobPath;
  try {
    if (!existsSync(baseBlobsDir)) mkdirSync(baseBlobsDir, { recursive: true, mode: 0o700 });
    if (typeof srcAbsOrBuf === "string") {
      const st = statSync(srcAbsOrBuf);
      if (!st.isFile() || st.size > MAX_BASE_BLOB_BYTES) return undefined;
      try {
        copyFileSync(srcAbsOrBuf, blobPath, fsConstants.COPYFILE_FICLONE);
        return blobPath;
      } catch {
        const buf = readFileSync(srcAbsOrBuf);
        if (isBinaryBuffer(buf)) return undefined;
        writeFileSync(blobPath, buf, { mode: 0o600 });
        return blobPath;
      }
    }
    if (srcAbsOrBuf.length > MAX_BASE_BLOB_BYTES || isBinaryBuffer(srcAbsOrBuf)) return undefined;
    writeFileSync(blobPath, srcAbsOrBuf, { mode: 0o600 });
    return blobPath;
  } catch {
    return undefined;
  }
}

function ensureBaseBlobForFile(lab: LabInstance, relPosix: string, fileAbsInLab: string): void {
  const b0 = lab.baseline?.get(relPosix);
  if (!b0 || !lab.baseBlobsDir) return;
  const blobPath = join(lab.baseBlobsDir, b0.sha256);
  if (existsSync(blobPath)) return;
  try {
    const buf = readFileSync(fileAbsInLab);
    if (buf.length === b0.size && createHash("sha256").update(buf).digest("hex") === b0.sha256) {
      saveBaseBlobBytes(lab.baseBlobsDir, b0.sha256, buf);
    }
  } catch {}
}

function resolveBaseBlobPath(lab: LabInstance, relPosix: string): string | undefined {
  const b0 = lab.baseline?.get(relPosix);
  if (!b0 || !lab.baseBlobsDir) return undefined;
  const blobPath = join(lab.baseBlobsDir, b0.sha256);
  return existsSync(blobPath) ? blobPath : undefined;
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

function captureWorkspaceBaseline(labRoot: string, baseBlobsDir?: string): Map<string, LabBaselineEntry> {
  const walked = walkWorkspaceFiles(labRoot, {
    includeDeps: false,
    labRootForSymlinkGuard: labRoot,
    skipExternalSymlinks: true,
  });
  const baseline = new Map<string, LabBaselineEntry>();
  for (const [rel, entry] of walked.entries()) {
    try {
      const buf = readFileSync(entry.absPath);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      baseline.set(rel, { sha256, size: buf.length });
      if (baseBlobsDir && buf.length <= MAX_BASE_BLOB_BYTES && !isBinaryBuffer(buf)) {
        saveBaseBlobBytes(baseBlobsDir, sha256, entry.absPath);
      }
    } catch {}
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
  branch?: string;
  includeDeps?: boolean;
} = {}): LabStatusResult {
  const sid = resolveLabSessionId(opts.sessionId);
  const allLabs = findAllActiveLabsForSession(opts.baseCwd, sid);
  const allBranches = allLabs.map((l) => l.branch || DEFAULT_LAB_BRANCH);
  const lab = findActiveLabForSession(opts.baseCwd, sid, opts.branch);
  if (!lab || !existsSync(lab.labRoot)) {
    const multiErr = !opts.branch && allBranches.length > 1
      ? `Multiple active @lab branches (${allBranches.join(", ")}); pass { branch: "${allBranches[0]}" } or inspect with lab.list().`
      : undefined;
    return {
      active: false,
      labRoot: null,
      ...(allBranches.length > 0 ? { branches: allBranches } : {}),
      modifiedFiles: [],
      deletedFiles: [],
      createdFiles: [],
      conflicts: [],
      ...(multiErr ? { error: multiErr } : {}),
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
    branch: lab.branch || DEFAULT_LAB_BRANCH,
    ...(allBranches.length > 0 ? { branches: allBranches } : {}),
    labRoot: lab.labRoot,
    baseCwd: lab.baseCwd,
    modifiedFiles,
    deletedFiles,
    createdFiles,
    conflicts,
    ...(includeDeps ? { materializedDeps: [...lab.materializedDepPackages].sort() } : {}),
  };
}

export function listLabs(opts: {
  baseCwd?: string;
  sessionId?: unknown;
} = {}): LabListResult {
  const sid = resolveLabSessionId(opts.sessionId);
  const all = findAllActiveLabsForSession(opts.baseCwd, sid);
  const labs: LabListItem[] = all.map((inst) => {
    const branch = inst.branch || DEFAULT_LAB_BRANCH;
    const st = getLabStatus({ baseCwd: inst.baseCwd, sessionId: sid, branch, includeDeps: false });
    return {
      branch,
      labRoot: inst.labRoot,
      baseCwd: inst.baseCwd,
      createdAt: inst.createdAt,
      cloneMethod: inst.cloneMethod,
      modifiedFiles: st.modifiedFiles,
      createdFiles: st.createdFiles,
      deletedFiles: st.deletedFiles,
      conflicts: st.conflicts,
    };
  });
  return {
    active: labs.length > 0,
    labs,
    branches: labs.map((l) => l.branch),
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
  branch?: string;
  from?: string;
  to?: string;
  vs?: string;
  paths?: readonly string[];
  includeDeps?: boolean;
} = {}): LabDiffResult {
  const sid = resolveLabSessionId(opts.sessionId);
  const hasCrossBranch = opts.from !== undefined || opts.to !== undefined || opts.vs !== undefined;
  if (hasCrossBranch) {
    const rawFrom = opts.from ?? opts.branch ?? DEFAULT_LAB_BRANCH;
    const rawTo = opts.to ?? opts.vs ?? DEFAULT_LAB_BRANCH;
    const fromIsReal = String(rawFrom).trim().toLowerCase() === "real";
    const toIsReal = String(rawTo).trim().toLowerCase() === "real";
    const fromBranch = fromIsReal ? "real" : normalizeLabBranch(rawFrom);
    const toBranch = toIsReal ? "real" : normalizeLabBranch(rawTo);
    const labFrom = fromIsReal ? undefined : findActiveLabForSession(opts.baseCwd, sid, fromBranch);
    const labTo = toIsReal ? undefined : findActiveLabForSession(opts.baseCwd, sid, toBranch);
    const baseRealRoot = labFrom?.baseCwd ?? labTo?.baseCwd ?? (opts.baseCwd ? safeRealpath(opts.baseCwd) : undefined);
    const rootFrom = fromIsReal ? baseRealRoot : labFrom?.labRoot;
    const rootTo = toIsReal ? baseRealRoot : labTo?.labRoot;
    if (!rootFrom || !existsSync(rootFrom)) {
      return {
        active: false,
        from: fromBranch,
        to: toBranch,
        labRoot: null,
        diff: "",
        files: [],
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        conflicts: [],
        error: `No active @lab branch '${fromBranch}' for this session.`,
      };
    }
    if (!rootTo || !existsSync(rootTo)) {
      return {
        active: false,
        from: fromBranch,
        to: toBranch,
        labRoot: null,
        diff: "",
        files: [],
        modifiedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        conflicts: [],
        error: `No active @lab branch '${toBranch}' for this session.`,
      };
    }
    const includeDeps = opts.includeDeps === true;
    const filesA = walkWorkspaceFiles(rootFrom, {
      includeDeps,
      ...(labFrom ? { labRootForSymlinkGuard: labFrom.labRoot, skipExternalSymlinks: true } : {}),
    });
    const filesB = walkWorkspaceFiles(rootTo, {
      includeDeps,
      ...(labTo ? { labRootForSymlinkGuard: labTo.labRoot, skipExternalSymlinks: true } : {}),
    });
    const filterSet = normalizeFilterPaths(opts.paths);
    const allRel = new Set<string>([...filesA.keys(), ...filesB.keys()]);
    const createdFiles: string[] = [];
    const modifiedFiles: string[] = [];
    const deletedFiles: string[] = [];
    for (const rel of allRel) {
      if (!matchesFilterSet(rel, filterSet)) continue;
      const a = filesA.get(rel);
      const b = filesB.get(rel);
      if (!a && b) createdFiles.push(rel);
      else if (a && !b) deletedFiles.push(rel);
      else if (a && b && filesDiffer(a, b)) modifiedFiles.push(rel);
    }
    createdFiles.sort();
    modifiedFiles.sort();
    deletedFiles.sort();
    const files: LabDiffFile[] = [
      ...modifiedFiles.map((path) => ({ path, status: "modified" as const })),
      ...createdFiles.map((path) => ({ path, status: "created" as const })),
      ...deletedFiles.map((path) => ({ path, status: "deleted" as const })),
    ].sort((a, b) => a.path.localeCompare(b.path));
    const patches: string[] = [];
    for (const f of files) {
      const absA = join(rootFrom, f.path);
      const absB = join(rootTo, f.path);
      const beforeBuf = f.status === "created" || !existsSync(absA) ? null : readFileSync(absA);
      const afterBuf = f.status === "deleted" || !existsSync(absB) ? null : readFileSync(absB);
      const patch = formatUnifiedFileDiff(f.path, beforeBuf, afterBuf, 3);
      if (patch) patches.push(patch);
    }
    return {
      active: true,
      from: fromBranch,
      to: toBranch,
      fromRoot: rootFrom,
      toRoot: rootTo,
      labRoot: rootTo,
      diff: patches.join("\n\n"),
      files,
      modifiedFiles,
      createdFiles,
      deletedFiles,
      conflicts: [],
    };
  }

  const status = getLabStatus({
    baseCwd: opts.baseCwd,
    sessionId: sid,
    branch: opts.branch,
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
      ...(status.error ? { error: status.error } : {}),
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
    branch: status.branch,
    labRoot: status.labRoot,
    diff: patches.join("\n\n"),
    files,
    modifiedFiles,
    createdFiles,
    deletedFiles,
    conflicts,
  };
}

type ThreeWayMergeOutcome =
  | { kind: "clean"; mergedBuf: Buffer }
  | { kind: "conflict"; hunks: LabConflictHunk[] }
  | { kind: "unavailable"; reason: string };

function parseConflictHunksFromMergeOutput(text: string, oursIsLab = false): LabConflictHunk[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const hunks: LabConflictHunk[] = [];
  let inOurs = false;
  let inBase = false;
  let inTheirs = false;
  let startLine = 0;
  let oursLines: string[] = [];
  let theirsLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("<<<<<<< ")) {
      inOurs = true;
      inBase = false;
      inTheirs = false;
      startLine = i + 1;
      oursLines = [];
      theirsLines = [];
    } else if (inOurs && line.startsWith("||||||| ")) {
      inOurs = false;
      inBase = true;
    } else if ((inOurs || inBase) && line === "=======") {
      inOurs = false;
      inBase = false;
      inTheirs = true;
    } else if (inTheirs && line.startsWith(">>>>>>> ")) {
      const realLines = oursIsLab ? theirsLines : oursLines;
      const labLines = oursIsLab ? oursLines : theirsLines;
      hunks.push({
        startLine,
        endLine: i + 1,
        realPreview: realLines.slice(0, 6).join("\n"),
        labPreview: labLines.slice(0, 6).join("\n"),
      });
      inOurs = false;
      inBase = false;
      inTheirs = false;
    } else if (inOurs) {
      oursLines.push(line);
    } else if (inTheirs) {
      theirsLines.push(line);
    }
  }
  return hunks;
}

function runThreeWayMergeFile(
  oursAbs: string,
  baseAbs: string,
  theirsAbs: string,
  labelOurs: string,
  labelBase: string,
  labelTheirs: string,
  oursIsLab = false,
): ThreeWayMergeOutcome {
  try {
    const oursBuf = readFileSync(oursAbs);
    const baseBuf = readFileSync(baseAbs);
    const theirsBuf = readFileSync(theirsAbs);
    if (isBinaryBuffer(oursBuf) || isBinaryBuffer(baseBuf) || isBinaryBuffer(theirsBuf)) {
      return { kind: "unavailable", reason: "binary file cannot be 3-way text merged" };
    }
  } catch (err) {
    return { kind: "unavailable", reason: err instanceof Error ? err.message : String(err) };
  }
  const res = spawnSync(
    "git",
    ["merge-file", "-p", "-L", labelOurs, "-L", labelBase, "-L", labelTheirs, oursAbs, baseAbs, theirsAbs],
    { encoding: null, maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
  );
  if (res.error) {
    return { kind: "unavailable", reason: `git merge-file unavailable: ${res.error.message}` };
  }
  if (res.status === 0) {
    return { kind: "clean", mergedBuf: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? "") };
  }
  if (typeof res.status === "number" && res.status > 0) {
    const outText = Buffer.isBuffer(res.stdout) ? res.stdout.toString("utf8") : String(res.stdout ?? "");
    return { kind: "conflict", hunks: parseConflictHunksFromMergeOutput(outText, oursIsLab) };
  }
  const errMsg = Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8").trim() : String(res.stderr ?? "").trim();
  return { kind: "unavailable", reason: errMsg || "git merge-file exited abnormally" };
}

interface PlannedPromoteWrite {
  rel: string;
  srcAbs: string;
  destAbs: string;
  buf: Buffer;
  srcMode: number;
  merged: boolean;
  realBeforeText?: string;
}

interface PromotePlan {
  ok: true;
  lab: LabInstance;
  writes: PlannedPromoteWrite[];
  toDelete: string[];
}

export type LabSyntaxGateResult = { status: "worsened" | "unavailable"; text: string } | undefined;
export type LabSyntaxValidatorAsync = (input: {
  path: string;
  before: string;
  after: string;
  mode?: "advisory" | "gate";
}) => Promise<LabSyntaxGateResult>;

export interface PromoteLabOptions {
  baseCwd?: string;
  sessionId?: unknown;
  branch?: string;
  paths?: readonly string[];
  force?: boolean;
  validateSyntax?: LabSyntaxValidatorAsync;
  recordSnapshot?: (
    canonicalPath: string,
    text: string,
    seenLines?: Iterable<number>,
  ) => { tag: string; digest: string } | undefined;
}

function planPromoteLab(opts: PromoteLabOptions): PromotePlan | LabPromoteResult {
  const sid = resolveLabSessionId(opts.sessionId);
  const allLabs = findAllActiveLabsForSession(opts.baseCwd, sid);
  const lab = findActiveLabForSession(opts.baseCwd, sid, opts.branch);
  if (!lab || !existsSync(lab.labRoot)) {
    const multiErr = !opts.branch && allLabs.length > 1
      ? `Multiple active @lab branches (${allLabs.map((l) => l.branch).join(", ")}); specify { branch: "${allLabs[0]!.branch}" } to promote.`
      : opts.branch
        ? `No active @lab branch '${normalizeLabBranch(opts.branch)}' for this session.`
        : "No active @lab workspace for this session.";
    return {
      ok: false,
      promotedFiles: [],
      labRoot: null,
      error: multiErr,
    };
  }
  const branch = lab.branch || DEFAULT_LAB_BRANCH;

  // Strictly refuse promoting dependency paths (node_modules, .venv, venv, target) or traversals.
  if (Array.isArray(opts.paths)) {
    for (const raw of opts.paths) {
      const clean = toPosixRel(String(raw ?? "").trim()).replace(/^\.\//, "");
      if (!clean) continue;
      if (clean.includes("\0") || isAbsolute(clean) || clean.split("/").includes("..")) {
        return {
          ok: false,
          branch,
          promotedFiles: [],
          labRoot: lab.labRoot,
          error: `Refused invalid promote path: ${raw}`,
        };
      }
      if (isDepRelativePath(clean)) {
        return {
          ok: false,
          branch,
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
    branch,
    includeDeps: false,
  });
  const filterSet = normalizeFilterPaths(opts.paths);

  const matchingConflicts = status.conflicts.filter((p) => matchesFilterSet(p, filterSet)).sort();
  const unresolvedConflicts: string[] = [];
  const conflictDetails: LabConflictDetail[] = [];
  const mergedByRel = new Map<string, { buf: Buffer; realBeforeText: string }>();

  if (matchingConflicts.length > 0 && opts.force !== true) {
    for (const rel of matchingConflicts) {
      const labAbs = join(lab.labRoot, rel);
      const realAbs = join(lab.baseCwd, rel);
      const baseBlobAbs = resolveBaseBlobPath(lab, rel);
      if (!existsSync(labAbs) || !existsSync(realAbs)) {
        unresolvedConflicts.push(rel);
        conflictDetails.push({
          path: rel,
          reason: !existsSync(labAbs)
            ? "deleted in @lab while modified in real workspace"
            : "modified in @lab while deleted in real workspace",
        });
        continue;
      }
      if (!baseBlobAbs) {
        unresolvedConflicts.push(rel);
        conflictDetails.push({
          path: rel,
          reason: "both real workspace and @lab modified file with no 3-way base blob available",
        });
        continue;
      }
      const mergeRes = runThreeWayMergeFile(realAbs, baseBlobAbs, labAbs, "real", "base", `lab:${branch}`);
      if (mergeRes.kind === "clean") {
        mergedByRel.set(rel, {
          buf: mergeRes.mergedBuf,
          realBeforeText: readFileSync(realAbs, "utf8"),
        });
      } else if (mergeRes.kind === "conflict") {
        unresolvedConflicts.push(rel);
        conflictDetails.push({
          path: rel,
          reason: `overlapping edits in ${mergeRes.hunks.length || 1} hunk(s)`,
          ...(mergeRes.hunks.length > 0 ? { hunks: mergeRes.hunks } : {}),
        });
      } else {
        unresolvedConflicts.push(rel);
        conflictDetails.push({ path: rel, reason: mergeRes.reason });
      }
    }
    if (unresolvedConflicts.length > 0) {
      const hunkSummary = conflictDetails
        .map((d) => {
          const spans = d.hunks?.map((h) => `L${h.startLine}..${h.endLine}`).join(", ");
          return spans ? `${d.path} (${spans})` : `${d.path} (${d.reason})`;
        })
        .join("; ");
      return {
        ok: false,
        branch,
        promotedFiles: [],
        conflicts: unresolvedConflicts,
        conflictDetails,
        labRoot: lab.labRoot,
        error: `Refused to promote ${unresolvedConflicts.length} conflicted file(s) modified in both real workspace and @lab (${hunkSummary}). Inspect with lab.diff(), promote non-conflicted files via lab.promote({ paths: [...] }), or pass { force: true } to overwrite.`,
      };
    }
  }

  const toCopy = [
    ...status.createdFiles.filter((p) => matchesFilterSet(p, filterSet)),
    ...status.modifiedFiles.filter((p) => matchesFilterSet(p, filterSet)),
  ].sort();
  const toDelete = status.deletedFiles.filter((p) => matchesFilterSet(p, filterSet)).sort();

  const writes: PlannedPromoteWrite[] = [];
  for (const rel of toCopy) {
    const srcAbs = join(lab.labRoot, rel);
    const destAbs = join(lab.baseCwd, rel);
    if (!isInsideRoot(lab.baseCwd, resolve(destAbs))) {
      return {
        ok: false,
        branch,
        promotedFiles: [],
        labRoot: lab.labRoot,
        error: `Refused promote destination escaping base workspace: ${rel}`,
      };
    }
    const mergedEntry = mergedByRel.get(rel);
    const buf = mergedEntry ? mergedEntry.buf : readFileSync(srcAbs);
    const srcMode = statSync(srcAbs).mode & 0o777;
    writes.push({
      rel,
      srcAbs,
      destAbs,
      buf,
      srcMode,
      merged: Boolean(mergedEntry),
      ...(mergedEntry ? { realBeforeText: mergedEntry.realBeforeText } : {}),
    });
  }

  return { ok: true, lab, writes, toDelete };
}

function commitPromotePlan(plan: PromotePlan, opts: PromoteLabOptions): LabPromoteResult {
  const { lab, writes, toDelete } = plan;
  const branch = lab.branch || DEFAULT_LAB_BRANCH;

  // Stage backups so promotion is all-or-nothing atomic on I/O failures.
  const backups: Array<{ destAbs: string; existed: boolean; prevBytes?: Buffer; prevMode?: number }> = [];
  const writtenTargets: Array<{ rel: string; srcAbs: string; destAbs: string; buf: Buffer; merged: boolean; srcMode: number }> = [];

  try {
    for (const item of writes) {
      const existed = existsSync(item.destAbs);
      const prevBytes = existed ? readFileSync(item.destAbs) : undefined;
      const prevMode = existed ? (statSync(item.destAbs).mode & 0o777) : undefined;
      backups.push({ destAbs: item.destAbs, existed, prevBytes, prevMode });

      mkdirSync(dirname(item.destAbs), { recursive: true });
      const tmpDest = `${item.destAbs}.__lab_promote_${randomBytes(4).toString("hex")}`;
      writeFileSync(tmpDest, item.buf, { mode: item.srcMode || 0o644 });
      renameSync(tmpDest, item.destAbs);
      writtenTargets.push(item);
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
      branch,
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
  const mergedFiles: string[] = [];
  for (const item of writtenTargets) {
    const canonicalDest = safeRealpath(item.destAbs);
    const isBinary = isBinaryBuffer(item.buf);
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
    promotedFiles.push({ path: item.rel, hash, ...(item.merged ? { merged: true } : {}) });
    if (item.merged) {
      mergedFiles.push(item.rel);
      // Keep @lab copy aligned with the cleanly merged real bytes so subsequent lab.diff() is clean.
      try {
        const tmpLab = `${item.srcAbs}.__lab_merge_${randomBytes(4).toString("hex")}`;
        writeFileSync(tmpLab, item.buf, { mode: item.srcMode || 0o644 });
        renameSync(tmpLab, item.srcAbs);
      } catch {}
    }
  }

  // Sync @lab baseline & base-blobs so newly promoted/merged files are baseline-clean.
  if (lab.baseline instanceof Map) {
    for (const item of writtenTargets) {
      const sha256 = createHash("sha256").update(item.buf).digest("hex");
      lab.baseline.set(item.rel, { sha256, size: item.buf.length });
      if (lab.baseBlobsDir) {
        saveBaseBlobBytes(lab.baseBlobsDir, sha256, item.buf);
      }
    }
    for (const rel of toDelete) {
      lab.baseline.delete(rel);
    }
  }
  lab.createdAt = Date.now();

  return {
    ok: true,
    branch,
    promotedFiles,
    ...(mergedFiles.length > 0 ? { mergedFiles } : {}),
    ...(toDelete.length > 0 ? { deletedFiles: toDelete } : {}),
    labRoot: lab.labRoot,
  };
}

export function promoteLab(opts: PromoteLabOptions = {}): LabPromoteResult {
  const planned = planPromoteLab(opts);
  if (!("writes" in planned)) return planned;
  return commitPromotePlan(planned, opts);
}

export async function promoteLabAsync(opts: PromoteLabOptions = {}): Promise<LabPromoteResult> {
  const planned = planPromoteLab(opts);
  if (!("writes" in planned)) return planned;

  const bridge = (globalThis as Record<PropertyKey, any>)[SNAPSHOT_AUTHORITY_BRIDGE_KEY];
  const validator: LabSyntaxValidatorAsync | undefined = opts.validateSyntax
    ?? (typeof bridge?.validateLandedSyntax === "function" ? bridge.validateLandedSyntax : undefined);

  if (validator) {
    const syntaxErrors: Array<{ path: string; text: string }> = [];
    for (const item of planned.writes) {
      if (!item.merged || isBinaryBuffer(item.buf)) continue;
      try {
        const note = await validator({
          path: item.destAbs,
          before: item.realBeforeText ?? "",
          after: item.buf.toString("utf8"),
          mode: "gate",
        });
        if (note && note.status === "worsened") {
          syntaxErrors.push({ path: item.rel, text: note.text });
        }
      } catch {}
    }
    if (syntaxErrors.length > 0) {
      const branch = planned.lab.branch || DEFAULT_LAB_BRANCH;
      return {
        ok: false,
        branch,
        promotedFiles: [],
        conflicts: syntaxErrors.map((e) => e.path),
        syntaxErrors,
        labRoot: planned.lab.labRoot,
        error: `Refused 3-way merged promote: Tree-sitter syntax gate failed on ${syntaxErrors.map((e) => `${e.path} (${e.text})`).join("; ")}. Real workspace left untouched.`,
      };
    }
  }

  return commitPromotePlan(planned, opts);
}

export interface SyncLabOptions {
  baseCwd?: string;
  sessionId?: unknown;
  branch?: string;
  paths?: readonly string[];
  validateSyntax?: LabSyntaxValidatorAsync;
}

type PlannedSyncOp =
  | { kind: "create"; rel: string; labAbs: string; buf: Buffer; mode: number; sha256: string }
  | { kind: "fast_forward"; rel: string; labAbs: string; buf: Buffer; mode: number; sha256: string }
  | { kind: "merge"; rel: string; labAbs: string; buf: Buffer; labBeforeText: string; mode: number; realBuf: Buffer; realSha: string }
  | { kind: "delete"; rel: string; labAbs: string }
  | { kind: "baseline_set"; rel: string; buf: Buffer; sha256: string }
  | { kind: "baseline_delete"; rel: string };

interface SyncPlan {
  lab: LabInstance;
  branch: string;
  baseline: Map<string, LabBaselineEntry>;
  ops: PlannedSyncOp[];
  conflicts: string[];
  conflictDetails: LabConflictDetail[];
}

function planSyncLab(opts: SyncLabOptions = {}): SyncPlan | LabSyncResult {
  const sid = resolveLabSessionId(opts.sessionId);
  const allLabs = findAllActiveLabsForSession(opts.baseCwd, sid);
  const lab = findActiveLabForSession(opts.baseCwd, sid, opts.branch);
  if (!lab || !existsSync(lab.labRoot)) {
    const multiErr = !opts.branch && allLabs.length > 1
      ? `Multiple active @lab branches (${allLabs.map((l) => l.branch).join(", ")}); specify { branch: "${allLabs[0]!.branch}" } to sync.`
      : opts.branch
        ? `No active @lab branch '${normalizeLabBranch(opts.branch)}' for this session.`
        : "No active @lab workspace for this session.";
    return {
      ok: false,
      active: false,
      labRoot: null,
      syncedFiles: [],
      fastForwardedFiles: [],
      mergedFiles: [],
      createdFiles: [],
      deletedFiles: [],
      conflicts: [],
      error: multiErr,
    };
  }
  const branch = lab.branch || DEFAULT_LAB_BRANCH;
  const filterSet = normalizeFilterPaths(opts.paths);
  const labFiles = walkWorkspaceFiles(lab.labRoot, {
    includeDeps: false,
    labRootForSymlinkGuard: lab.labRoot,
    skipExternalSymlinks: true,
  });
  const baseFiles = walkWorkspaceFiles(lab.baseCwd, { includeDeps: false });
  const baseline = lab.baseline instanceof Map ? lab.baseline : new Map<string, LabBaselineEntry>();

  const allPaths = new Set<string>([...baseline.keys(), ...labFiles.keys(), ...baseFiles.keys()]);
  const ops: PlannedSyncOp[] = [];
  const conflicts: string[] = [];
  const conflictDetails: LabConflictDetail[] = [];

  for (const rel of allPaths) {
    if (isDepRelativePath(rel) || !matchesFilterSet(rel, filterSet)) continue;
    const b0 = baseline.get(rel);
    const labEntry = labFiles.get(rel);
    const realEntry = baseFiles.get(rel);
    const labAbs = join(lab.labRoot, rel);
    const realAbs = join(lab.baseCwd, rel);

    if (!b0) {
      if (!labEntry && realEntry) {
        const buf = readFileSync(realAbs);
        const mode = statSync(realAbs).mode & 0o777;
        const sha256 = createHash("sha256").update(buf).digest("hex");
        ops.push({ kind: "create", rel, labAbs, buf, mode: mode || 0o644, sha256 });
      } else if (labEntry && realEntry && filesDiffer(labEntry, realEntry)) {
        conflicts.push(rel);
        conflictDetails.push({ path: rel, reason: "created independently in both real workspace and @lab" });
      } else if (labEntry && realEntry) {
        const buf = readFileSync(realAbs);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        ops.push({ kind: "baseline_set", rel, buf, sha256 });
      }
      continue;
    }

    const labMatchesB0 = labEntry ? entryMatchesBaseline(labEntry, b0).matches : false;
    const realMatchesB0 = realEntry ? entryMatchesBaseline(realEntry, b0).matches : false;

    if (realEntry && realMatchesB0) {
      continue;
    }

    if (!realEntry) {
      if (!labEntry) {
        ops.push({ kind: "baseline_delete", rel });
      } else if (labMatchesB0) {
        ops.push({ kind: "delete", rel, labAbs });
      } else {
        conflicts.push(rel);
        conflictDetails.push({ path: rel, reason: "deleted in real workspace while modified in @lab" });
      }
      continue;
    }

    if (!labEntry) {
      conflicts.push(rel);
      conflictDetails.push({ path: rel, reason: "modified in real workspace while deleted in @lab" });
      continue;
    }

    if (labMatchesB0) {
      const realBuf = readFileSync(realAbs);
      const mode = statSync(realAbs).mode & 0o777;
      const sha256 = createHash("sha256").update(realBuf).digest("hex");
      ops.push({ kind: "fast_forward", rel, labAbs, buf: realBuf, mode: mode || 0o644, sha256 });
      continue;
    }

    const realBuf = readFileSync(realAbs);
    const labBuf = readFileSync(labAbs);
    if (realBuf.equals(labBuf)) {
      const sha256 = createHash("sha256").update(realBuf).digest("hex");
      ops.push({ kind: "baseline_set", rel, buf: realBuf, sha256 });
      continue;
    }

    const baseBlobAbs = resolveBaseBlobPath(lab, rel);
    if (!baseBlobAbs) {
      conflicts.push(rel);
      conflictDetails.push({ path: rel, reason: "no 3-way base blob available for merge" });
      continue;
    }

    const mergeRes = runThreeWayMergeFile(labAbs, baseBlobAbs, realAbs, `lab:${branch}`, "base", "real", true);
    if (mergeRes.kind === "clean") {
      const mode = statSync(labAbs).mode & 0o777;
      const realSha = createHash("sha256").update(realBuf).digest("hex");
      ops.push({
        kind: "merge",
        rel,
        labAbs,
        buf: mergeRes.mergedBuf,
        labBeforeText: isBinaryBuffer(labBuf) ? "" : labBuf.toString("utf8"),
        mode: mode || 0o644,
        realBuf,
        realSha,
      });
    } else if (mergeRes.kind === "conflict") {
      conflicts.push(rel);
      conflictDetails.push({
        path: rel,
        reason: `overlapping edits in ${mergeRes.hunks.length || 1} hunk(s)`,
        ...(mergeRes.hunks.length > 0 ? { hunks: mergeRes.hunks } : {}),
      });
    } else {
      conflicts.push(rel);
      conflictDetails.push({ path: rel, reason: mergeRes.reason });
    }
  }

  return { lab, branch, baseline, ops, conflicts, conflictDetails };
}

function commitSyncPlan(plan: SyncPlan): LabSyncResult {
  const { lab, branch, baseline, ops, conflicts, conflictDetails } = plan;
  const syncedFiles: string[] = [];
  const fastForwardedFiles: string[] = [];
  const mergedFiles: string[] = [];
  const createdFiles: string[] = [];
  const deletedFiles: string[] = [];

  for (const op of ops) {
    if (op.kind === "create") {
      mkdirSync(dirname(op.labAbs), { recursive: true });
      const tmpLab = `${op.labAbs}.__lab_sync_${randomBytes(4).toString("hex")}`;
      writeFileSync(tmpLab, op.buf, { mode: op.mode });
      renameSync(tmpLab, op.labAbs);
      baseline.set(op.rel, { sha256: op.sha256, size: op.buf.length });
      if (lab.baseBlobsDir) saveBaseBlobBytes(lab.baseBlobsDir, op.sha256, op.buf);
      createdFiles.push(op.rel);
      syncedFiles.push(op.rel);
    } else if (op.kind === "fast_forward") {
      const tmpLab = `${op.labAbs}.__lab_sync_${randomBytes(4).toString("hex")}`;
      writeFileSync(tmpLab, op.buf, { mode: op.mode });
      renameSync(tmpLab, op.labAbs);
      baseline.set(op.rel, { sha256: op.sha256, size: op.buf.length });
      if (lab.baseBlobsDir) saveBaseBlobBytes(lab.baseBlobsDir, op.sha256, op.buf);
      fastForwardedFiles.push(op.rel);
      syncedFiles.push(op.rel);
    } else if (op.kind === "merge") {
      const tmpLab = `${op.labAbs}.__lab_sync_${randomBytes(4).toString("hex")}`;
      writeFileSync(tmpLab, op.buf, { mode: op.mode });
      renameSync(tmpLab, op.labAbs);
      baseline.set(op.rel, { sha256: op.realSha, size: op.realBuf.length });
      if (lab.baseBlobsDir) saveBaseBlobBytes(lab.baseBlobsDir, op.realSha, op.realBuf);
      mergedFiles.push(op.rel);
      syncedFiles.push(op.rel);
    } else if (op.kind === "delete") {
      try { unlinkSync(op.labAbs); } catch {}
      baseline.delete(op.rel);
      deletedFiles.push(op.rel);
      syncedFiles.push(op.rel);
    } else if (op.kind === "baseline_set") {
      baseline.set(op.rel, { sha256: op.sha256, size: op.buf.length });
      if (lab.baseBlobsDir) saveBaseBlobBytes(lab.baseBlobsDir, op.sha256, op.buf);
    } else if (op.kind === "baseline_delete") {
      baseline.delete(op.rel);
    }
  }

  syncedFiles.sort();
  fastForwardedFiles.sort();
  mergedFiles.sort();
  createdFiles.sort();
  deletedFiles.sort();
  conflicts.sort();

  return {
    ok: conflicts.length === 0,
    active: true,
    branch,
    labRoot: lab.labRoot,
    syncedFiles,
    fastForwardedFiles,
    mergedFiles,
    createdFiles,
    deletedFiles,
    conflicts,
    ...(conflictDetails.length > 0 ? { conflictDetails } : {}),
    ...(conflicts.length > 0
      ? { error: `lab.sync left ${conflicts.length} conflicted file(s) untouched in @lab:${branch} (${conflicts.join(", ")}).` }
      : {}),
  };
}

export function syncLab(opts: SyncLabOptions = {}): LabSyncResult {
  const planned = planSyncLab(opts);
  if (!("ops" in planned)) return planned;
  return commitSyncPlan(planned);
}

export async function syncLabAsync(opts: SyncLabOptions = {}): Promise<LabSyncResult> {
  const planned = planSyncLab(opts);
  if (!("ops" in planned)) return planned;

  const bridge = (globalThis as Record<PropertyKey, any>)[SNAPSHOT_AUTHORITY_BRIDGE_KEY];
  const validator: LabSyntaxValidatorAsync | undefined = opts.validateSyntax
    ?? (typeof bridge?.validateLandedSyntax === "function" ? bridge.validateLandedSyntax : undefined);

  if (validator) {
    const syntaxErrors: Array<{ path: string; text: string }> = [];
    for (const op of planned.ops) {
      if (op.kind !== "merge" || isBinaryBuffer(op.buf)) continue;
      try {
        const note = await validator({
          path: op.labAbs,
          before: op.labBeforeText,
          after: op.buf.toString("utf8"),
          mode: "gate",
        });
        if (note && note.status === "worsened") {
          syntaxErrors.push({ path: op.rel, text: note.text });
        }
      } catch {}
    }
    if (syntaxErrors.length > 0) {
      const allConflicts = [...new Set([...planned.conflicts, ...syntaxErrors.map((e) => e.path)])].sort();
      const allDetails: LabConflictDetail[] = [
        ...planned.conflictDetails,
        ...syntaxErrors.map((e) => ({ path: e.path, reason: `syntax gate failed: ${e.text}` })),
      ];
      return {
        ok: false,
        active: true,
        branch: planned.branch,
        labRoot: planned.lab.labRoot,
        syncedFiles: [],
        fastForwardedFiles: [],
        mergedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        conflicts: allConflicts,
        conflictDetails: allDetails,
        syntaxErrors,
        error: `Refused 3-way merged sync: Tree-sitter syntax gate failed on ${syntaxErrors.map((e) => `${e.path} (${e.text})`).join("; ")}. @lab:${planned.branch} left untouched.`,
      };
    }
  }

  return commitSyncPlan(planned);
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
  branch?: string;
  all?: boolean;
} = {}): LabResetResult {
  const sid = resolveLabSessionId(opts.sessionId);
  if (opts.all === true) {
    const allLabs = findAllActiveLabsForSession(opts.baseCwd, sid);
    const removedBranches: string[] = [];
    for (const inst of allLabs) {
      unregisterLab(inst);
      try { rmSync(inst.metaDir, { recursive: true, force: true }); } catch {}
      removedBranches.push(inst.branch || DEFAULT_LAB_BRANCH);
    }
    return {
      ok: true,
      removed: removedBranches.length > 0,
      removedBranches,
      labRoot: allLabs[0]?.labRoot ?? null,
    };
  }
  const allLabs = findAllActiveLabsForSession(opts.baseCwd, sid);
  const lab = findActiveLabForSession(opts.baseCwd, sid, opts.branch);
  if (!lab) {
    if (!opts.branch && allLabs.length > 1) {
      return {
        ok: false,
        removed: false,
        labRoot: null,
        error: `Multiple active @lab branches (${allLabs.map((l) => l.branch).join(", ")}); pass { branch: "${allLabs[0]!.branch}" } or { all: true }.`,
      };
    }
    return { ok: true, removed: false, labRoot: null };
  }
  const branch = lab.branch || DEFAULT_LAB_BRANCH;
  unregisterLab(lab);
  try {
    rmSync(lab.metaDir, { recursive: true, force: true });
  } catch {}
  return { ok: true, removed: true, branch, labRoot: lab.labRoot };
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
  branch?: string;
} = {}): { active: boolean; labRoot: string | null; files: string[]; branches?: string[] } {
  const sid = resolveLabSessionId(opts.sessionId);
  if (opts.branch) {
    const status = getLabStatus({
      baseCwd: opts.baseCwd,
      sessionId: sid,
      branch: opts.branch,
      includeDeps: false,
    });
    if (!status.active) return { active: false, labRoot: null, files: [] };
    return {
      active: true,
      labRoot: status.labRoot,
      files: [...status.modifiedFiles, ...status.createdFiles].sort(),
      branches: [status.branch ?? DEFAULT_LAB_BRANCH],
    };
  }
  const allLabs = findAllActiveLabsForSession(opts.baseCwd, sid);
  if (allLabs.length === 0) {
    return { active: false, labRoot: null, files: [] };
  }
  const fileSet = new Set<string>();
  const dirtyBranches: string[] = [];
  let firstDirtyRoot: string | null = null;
  for (const inst of allLabs) {
    const br = inst.branch || DEFAULT_LAB_BRANCH;
    const st = getLabStatus({ baseCwd: inst.baseCwd, sessionId: sid, branch: br, includeDeps: false });
    const changed = [...st.modifiedFiles, ...st.createdFiles];
    if (changed.length > 0) {
      if (!firstDirtyRoot) firstDirtyRoot = st.labRoot;
      dirtyBranches.push(br);
      for (const f of changed) fileSet.add(f);
    }
  }
  return {
    active: true,
    labRoot: firstDirtyRoot ?? allLabs[0]!.labRoot,
    files: [...fileSet].sort(),
    ...(dirtyBranches.length > 0 ? { branches: dirtyBranches } : {}),
  };
}
