// `World Engine` CoW Sandbox Substrate (`Wave D1`).
// - `<10ms` macOS APFS `cp -cR` (`clonefile(2)`) / Linux `cp --reflink=auto -R` CoW worlds
//   under `~/.pi/navigation/worlds/<session>-<id>` (`0o700` parent dir).
// - Preserves `node_modules` / `.venv` / `target` via CoW clone (or verified read-only symlinks
//   on cross-volume fallback) without copying GBs of bytes.
// - Strict `realpath` containment + symlink-escape refusal on every write/delete/move/run/cleanup.
// - Jailed `NO_NETWORK` execution (`<=30s` timeout, process-group kill) + TTL & `session_shutdown` reaping.

import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { diffLines as computeLineDiff } from "diff";

import { isDangerousScanRoot, navigationStateHome } from "./navigation-config.ts";
import { preparePatchDryRun, type RecoverEditAuthority } from "./patch-apply.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { normalizeShadowPlanInput, type ShadowOp, type ShadowPlanInput, type ShadowVirtualWrite } from "./shadow-workspace.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

const execFileP = promisify(execFile);

export const DEFAULT_WORLD_TTL_MS = 15 * 60_000;
export const MAX_WORLD_RUN_TIMEOUT_MS = 30_000;
const DEFAULT_WORLD_RUN_TIMEOUT_MS = 15_000;
const MAX_WORLD_OUTPUT_BYTES = 512 * 1024;
const MAX_SYMLINK_HOPS = 32;
const EXIT_PIPE_FLUSH_MS = 80;
const WORLD_META_FILENAME = ".jeito-world.json";
const HEAVY_DEP_DIRS = new Set(["node_modules", ".venv", "venv"]);
const NODE_MODULES_WRITABLE_CACHE_DIRS = [".vite-temp", ".vite", ".cache"] as const;
const NODE_MODULES_WRITABLE_CACHE_SET = new Set<string>(NODE_MODULES_WRITABLE_CACHE_DIRS);
const ALWAYS_SKIP_CLONE_DIRS = new Set([".git", ".hg", ".svn", ".turbo", ".next", "coverage", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache"]);
const WORKSPACE_CONTAINER_DIRS = new Set(["packages", "apps", "extensions", "libs", "services", "crates", "workspaces"]);
export type WorldCloneMethod = "apfs_clonefile" | "reflink" | "copy_with_dep_symlinks";
export interface WorldHandle {
  id: string;
  sessionId: string;
  sourceRoot: string;
  worldPath: string;
  cloneMethod: WorldCloneMethod;
  createdAt: number;
  ttlMs: number;
  elapsedMs: number;
}

export type WorldPlanInput =
  | string
  | {
    input?: string;
    patch?: string;
    ops?: ShadowOp[];
    writes?: ShadowVirtualWrite[];
    files?: Record<string, string | null>;
    deletes?: string[];
    [key: string]: unknown;
  };

export interface AppliedWorldFile {
  relPath: string;
  operation: "edit" | "write" | "delete" | "move";
  destinationRelPath?: string;
  diffLines: number;
  touchedRanges: Array<[number, number]>;
}

export interface ForkWorldResult {
  ok: boolean;
  world?: WorldHandle;
  appliedFiles: AppliedWorldFile[];
  overrides: Record<string, string | null>;
  diffLines: number;
  error?: string;
}

export interface RunInWorldResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  output: string;
  elapsedMs: number;
  error?: string;
}

export interface WorldCleanupResult {
  ok: boolean;
  removed: number;
  paths: string[];
  error?: string;
}

const activeWorldsById = new Map<string, WorldHandle>();
const activeWorldsBySession = new Map<string, Set<string>>();
const lastWorldSweepAt = new Map<string, number>();
const SWEEP_DEDUPE_MS = 500;

function sanitizeSegment(raw: string, fallback: string, maxLen = 24): string {
  const cleaned = String(raw ?? "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
  return cleaned || fallback;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  if (candidateReal === rootReal) return true;
  const rel = relative(rootReal, candidateReal);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Resolve & create `~/.pi/navigation/worlds` with strict `0o700` permissions. */
export function worldsBaseDir(env: Record<string, string | undefined> = process.env): string {
  const base = join(navigationStateHome(env), "worlds");
  if (!existsSync(base)) {
    mkdirSync(base, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(base, 0o700);
  } catch {}
  return base;
}

function canonicalWorldsBase(env: Record<string, string | undefined> = process.env): string {
  const base = worldsBaseDir(env);
  try {
    return realpathSync.native(base);
  } catch {
    return resolve(base);
  }
}

/**
 * Strictly verify that `targetRelOrAbs` stays contained inside `worldRealPath`.
 * Refuses path traversal (`..`), NUL bytes, absolute escape paths, and any existing
 * ancestor or leaf symlink whose target escapes `worldRealPath`!
 */
export function assertContainedWorldPath(
  worldRealPath: string,
  targetRelOrAbs: string,
): { absPath: string; relPath: string } {
  const raw = String(targetRelOrAbs ?? "");
  if (!raw.trim()) {
    throw new Error("path_refused: empty path is not allowed inside world sandbox.");
  }
  if (raw.includes("\0")) {
    throw new Error("path_refused: NUL byte is not allowed inside world sandbox.");
  }
  const normalizedWorld = realpathSync.native(resolve(worldRealPath));
  const resolved = isAbsolute(raw) ? resolve(raw) : resolve(normalizedWorld, raw);
  const relFromWorld = relative(normalizedWorld, resolved);
  if (relFromWorld === ".." || relFromWorld.startsWith(`..${sep}`) || isAbsolute(relFromWorld)) {
    throw new Error(`path_traversal_refused: '${raw}' escapes world sandbox.`);
  }

  // Iteratively walk path segments & follow symlink chains up to MAX_SYMLINK_HOPS (32),
  // verifying containment at EVERY hop (including multi-hop dangling symlinks and loops).
  const queue = relFromWorld ? relFromWorld.split(sep).filter(Boolean) : [];
  let cur = normalizedWorld;
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      const parent = dirname(cur);
      if (!isInsideRoot(normalizedWorld, parent)) {
        throw new Error(`path_traversal_refused: '${raw}' traverses outside world sandbox.`);
      }
      cur = parent;
      continue;
    }
    const next = join(cur, part);
    if (!isInsideRoot(normalizedWorld, next)) {
      throw new Error(`path_traversal_refused: '${raw}' escapes world sandbox.`);
    }
    let lst;
    try {
      lst = lstatSync(next);
    } catch (err: any) {
      if (err?.code === "ELOOP") {
        throw new Error(`symlink_escape_refused: '${raw}' contains a symlink loop.`);
      }
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        // Non-existent segment: continue checking remaining queued segments (e.g. `..` from a symlink target).
        cur = next;
        continue;
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      hops++;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`symlink_escape_refused: '${raw}' exceeded ${MAX_SYMLINK_HOPS} symlink hops or contains a symlink loop.`);
      }
      // Defense-in-depth: if the OS can resolve it directly, confirm the final realpath stays inside world.
      try {
        const directReal = realpathSync.native(next);
        if (!isInsideRoot(normalizedWorld, directReal)) {
          throw new Error(`symlink_escape_refused: '${raw}' traverses symlink pointing outside world sandbox.`);
        }
      } catch (err: any) {
        if (err instanceof Error && err.message.startsWith("symlink_escape_refused:")) throw err;
        if (err?.code === "ELOOP") {
          throw new Error(`symlink_escape_refused: '${raw}' contains a symlink loop.`);
        }
        // ENOENT / dangling symlink: iteratively expand below!
      }
      const rawLink = readlinkSync(next);
      const linkBase = dirname(next);
      const linkTargetResolved = isAbsolute(rawLink) ? resolve(rawLink) : resolve(linkBase, rawLink);
      if (!isInsideRoot(normalizedWorld, linkTargetResolved)) {
        throw new Error(`symlink_escape_refused: '${raw}' traverses symlink pointing outside world sandbox.`);
      }
      if (isAbsolute(rawLink)) {
        const rawSuffix = rawLink === normalizedWorld
          ? ""
          : rawLink.startsWith(`${normalizedWorld}${sep}`)
            ? rawLink.slice(normalizedWorld.length + 1)
            : relative(normalizedWorld, linkTargetResolved);
        const expanded = rawSuffix ? rawSuffix.split(/[\\/]/).filter(Boolean) : [];
        cur = normalizedWorld;
        queue.unshift(...expanded);
      } else {
        const expanded = rawLink.split(/[\\/]/).filter(Boolean);
        cur = linkBase;
        queue.unshift(...expanded);
      }
    } else {
      const nextReal = realpathSync.native(next);
      if (!isInsideRoot(normalizedWorld, nextReal)) {
        throw new Error(`symlink_escape_refused: '${raw}' resolves outside world sandbox.`);
      }
      cur = nextReal;
    }
  }

  return {
    absPath: resolved,
    relPath: relFromWorld.replace(/\\/g, "/"),
  };
}

function discoverWorkspaceContainers(canonSrc: string): Set<string> {
  const containers = new Set<string>(WORKSPACE_CONTAINER_DIRS);
  try {
    const pnpmYaml = join(canonSrc, "pnpm-workspace.yaml");
    if (existsSync(pnpmYaml)) {
      const raw = readFileSync(pnpmYaml, "utf8");
      for (const m of raw.matchAll(/^\s*-\s*['"]?([A-Za-z0-9._-]+)\/\*/gm)) {
        if (m[1]) containers.add(m[1]);
      }
    }
  } catch {}
  try {
    const pkgPath = join(canonSrc, "package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
      const wsList: unknown[] = Array.isArray(parsed?.workspaces)
        ? parsed.workspaces
        : Array.isArray(parsed?.workspaces?.packages)
          ? parsed.workspaces.packages
          : [];
      for (const item of wsList) {
        const m = /^([A-Za-z0-9._-]+)\/\*/.exec(String(item ?? "").trim());
        if (m?.[1]) containers.add(m[1]);
      }
    }
  } catch {}
  return containers;
}

function jsonValueReferencesDir(val: unknown, dirName: string): boolean {
  if (typeof val === "string") {
    const norm = val.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    return norm === dirName || norm.startsWith(`${dirName}/`) || norm.includes(`/${dirName}/`);
  }
  if (Array.isArray(val)) return val.some(item => jsonValueReferencesDir(item, dirName));
  if (val && typeof val === "object") {
    return Object.values(val as Record<string, unknown>).some(v => jsonValueReferencesDir(v, dirName));
  }
  return false;
}

function packageJsonReferencesBuildDir(parentDir: string, dirName: string): boolean {
  const pkgPath = join(parentDir, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    for (const key of ["main", "module", "types", "typings", "browser", "bin", "exports", "files"]) {
      if (jsonValueReferencesDir(parsed[key], dirName)) return true;
    }
  } catch {}
  return false;
}

function shouldSkipBuildOutputDir(dirName: string, parentDir: string, depth = 0): boolean {
  if (ALWAYS_SKIP_CLONE_DIRS.has(dirName)) return true;
  if (dirName === "target") {
    return existsSync(join(parentDir, "Cargo.toml")) || existsSync(join(parentDir, "pom.xml"));
  }
  if (dirName === "dist") {
    // Preserve prebuilt `dist/` inside workspace packages (depth >= 1) and any package whose
    // package.json main/module/exports/bin/files references `./dist/...` so `@scope/pkg` symlinks resolve.
    if (depth >= 1) return false;
    if (packageJsonReferencesBuildDir(parentDir, "dist")) return false;
    return existsSync(join(parentDir, "package.json")) || existsSync(join(parentDir, "tsconfig.json"));
  }
  return false;
}

function symlinkHeavyDepDir(canonSrc: string, srcEntry: string, dstEntry: string): boolean {
  try {
    const lst = lstatSync(srcEntry);
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      const srcReal = realpathSync.native(srcEntry);
      if (isInsideRoot(canonSrc, srcReal)) {
        symlinkSync(srcReal, dstEntry, "dir");
        return true;
      }
    }
  } catch {}
  return false;
}

function copyShallowDirSync(canonSrc: string, srcDir: string, dstDir: string, containers: Set<string>, depth: number): void {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    const srcEntry = join(srcDir, ent.name);
    const dstEntry = join(dstDir, ent.name);
    if (!ent.isSymbolicLink() && ent.isDirectory()) {
      if (shouldSkipBuildOutputDir(ent.name, srcDir, depth)) continue;
      if (HEAVY_DEP_DIRS.has(ent.name)) {
        if (symlinkHeavyDepDir(canonSrc, srcEntry, dstEntry)) continue;
      }
      if (depth === 0 && containers.has(ent.name)) {
        copyShallowDirSync(canonSrc, srcEntry, dstEntry, containers, depth + 1);
        continue;
      }
      if (depth === 1 && (existsSync(join(srcEntry, "node_modules")) || existsSync(join(srcEntry, "package.json")) || existsSync(join(srcEntry, "Cargo.toml")) || existsSync(join(srcEntry, "pyproject.toml")))) {
        copyShallowDirSync(canonSrc, srcEntry, dstEntry, containers, depth + 1);
        continue;
      }
    }
    cpSync(srcEntry, dstEntry, {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: false,
    });
  }
}

export function cloneWithDepSymlinksFallback(sourceCanon: string, worldDest: string): WorldCloneMethod {
  const canonSrc = realpathSync.native(resolve(sourceCanon));
  const containers = discoverWorkspaceContainers(canonSrc);
  copyShallowDirSync(canonSrc, canonSrc, worldDest, containers, 0);
  return "copy_with_dep_symlinks";
}

async function cloneBatchCow(
  platformMode: "apfs" | "reflink",
  srcEntries: string[],
  dstDir: string,
): Promise<void> {
  if (srcEntries.length === 0) return;
  if (platformMode === "apfs") {
    await execFileP("cp", ["-cR", ...srcEntries, dstDir], { timeout: 10_000 });
  } else {
    await execFileP("cp", ["--reflink=auto", "-R", ...srcEntries, dstDir], { timeout: 10_000 });
  }
}

async function cloneShallowDirCow(
  platformMode: "apfs" | "reflink",
  canonSrc: string,
  srcDir: string,
  dstDir: string,
  containers: Set<string>,
  depth: number,
): Promise<void> {
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  const batchClone: string[] = [];
  const nestedWork: Array<Promise<void>> = [];

  for (const ent of entries) {
    const srcEntry = join(srcDir, ent.name);
    const dstEntry = join(dstDir, ent.name);
    if (!ent.isSymbolicLink() && ent.isDirectory()) {
      if (shouldSkipBuildOutputDir(ent.name, srcDir, depth)) continue;
      if (HEAVY_DEP_DIRS.has(ent.name)) {
        if (symlinkHeavyDepDir(canonSrc, srcEntry, dstEntry)) continue;
      }
      if (depth === 0 && containers.has(ent.name)) {
        nestedWork.push(cloneShallowDirCow(platformMode, canonSrc, srcEntry, dstEntry, containers, depth + 1));
        continue;
      }
      if (depth === 1 && (existsSync(join(srcEntry, "node_modules")) || existsSync(join(srcEntry, "package.json")) || existsSync(join(srcEntry, "Cargo.toml")) || existsSync(join(srcEntry, "pyproject.toml")))) {
        nestedWork.push(cloneShallowDirCow(platformMode, canonSrc, srcEntry, dstEntry, containers, depth + 1));
        continue;
      }
    }
    batchClone.push(srcEntry);
  }

  if (batchClone.length > 0) {
    nestedWork.push(cloneBatchCow(platformMode, batchClone, dstDir));
  }
  await Promise.all(nestedWork);
}

function resolveWorkspaceSymlinkToWorld(
  sourceCanon: string,
  worldReal: string,
  entryPath: string,
): string | undefined {
  try {
    const st = lstatSync(entryPath);
    if (!st.isSymbolicLink()) return undefined;
    const realTarget = realpathSync.native(entryPath);
    if (!isInsideRoot(sourceCanon, realTarget)) return undefined;
    const relFromSrc = relative(sourceCanon, realTarget).replace(/\\/g, "/");
    if (!relFromSrc || relFromSrc.startsWith("..")) return undefined;
    const parts = relFromSrc.split("/");
    if (parts.includes("node_modules")) return undefined;
    const worldTarget = join(worldReal, relFromSrc);
    return existsSync(worldTarget) ? worldTarget : undefined;
  } catch {
    return undefined;
  }
}

function ensureWritableNodeModulesCacheDirs(worldNmPath: string): void {
  for (const cacheName of NODE_MODULES_WRITABLE_CACHE_DIRS) {
    const cacheDir = join(worldNmPath, cacheName);
    try {
      const lst = lstatSync(cacheDir);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        unlinkSync(cacheDir);
        mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      }
    } catch {
      try {
        mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      } catch {}
    }
  }
}

/**
 * Materialize a `node_modules` directory inside `worldReal` as a shallow directory whose top-level
 * entries symlink to `sourceCanon/.../node_modules/<entry>` (with workspace package overrides
 * pointing into `worldReal/<pkg>`) EXCEPT `.vite-temp`, `.vite`, and `.cache`, which are created
 * as real writable directories inside `worldReal/.../node_modules/` so Vite 7 / Vitest config
 * bundling succeeds cleanly under macOS Seatbelt while `sourceCanon` stays 100% read-only.
 */
function materializeShallowNodeModulesDir(
  sourceCanon: string,
  worldReal: string,
  worldNmPath: string,
  srcNmPath: string,
  onlyIfWorkspaceLinks = false,
): string | undefined {
  try {
    if (!existsSync(srcNmPath)) return undefined;
    let lst;
    try {
      lst = lstatSync(worldNmPath);
    } catch {
      return undefined;
    }
    if (!lst.isSymbolicLink()) {
      if (!lst.isDirectory()) return undefined;
      ensureWritableNodeModulesCacheDirs(worldNmPath);
      return realpathSync.native(worldNmPath);
    }

    const srcEntries = readdirSync(srcNmPath, { withFileTypes: true });
    const directMapped = new Map<string, string>();
    const scopedMapped = new Map<string, { entries: Dirent[]; mapped: Map<string, string> }>();
    let hasAnyWorkspaceLink = false;

    for (const ent of srcEntries) {
      if (NODE_MODULES_WRITABLE_CACHE_SET.has(ent.name)) continue;
      const childSrc = join(srcNmPath, ent.name);
      if (ent.name.startsWith("@") && ent.isDirectory() && !ent.isSymbolicLink()) {
        let scopeEntries: Dirent[];
        try {
          scopeEntries = readdirSync(childSrc, { withFileTypes: true });
        } catch {
          continue;
        }
        const sMap = new Map<string, string>();
        for (const se of scopeEntries) {
          if (!se.isSymbolicLink()) continue;
          const mapped = resolveWorkspaceSymlinkToWorld(sourceCanon, worldReal, join(childSrc, se.name));
          if (mapped) sMap.set(se.name, mapped);
        }
        if (sMap.size > 0) {
          hasAnyWorkspaceLink = true;
          scopedMapped.set(ent.name, { entries: scopeEntries, mapped: sMap });
        }
        continue;
      }
      if (ent.isSymbolicLink()) {
        const mapped = resolveWorkspaceSymlinkToWorld(sourceCanon, worldReal, childSrc);
        if (mapped) {
          hasAnyWorkspaceLink = true;
          directMapped.set(ent.name, mapped);
        }
      }
    }

    if (onlyIfWorkspaceLinks && !hasAnyWorkspaceLink) return undefined;

    unlinkSync(worldNmPath);
    mkdirSync(worldNmPath, { recursive: true, mode: 0o700 });
    for (const ent of srcEntries) {
      if (NODE_MODULES_WRITABLE_CACHE_SET.has(ent.name)) continue;
      const childSrc = join(srcNmPath, ent.name);
      const childDst = join(worldNmPath, ent.name);
      const scopeInfo = scopedMapped.get(ent.name);
      if (scopeInfo) {
        mkdirSync(childDst, { recursive: true, mode: 0o700 });
        for (const se of scopeInfo.entries) {
          const sChildSrc = join(childSrc, se.name);
          const sChildDst = join(childDst, se.name);
          const mapped = scopeInfo.mapped.get(se.name);
          try {
            symlinkSync(mapped ?? sChildSrc, sChildDst, se.isDirectory() || se.isSymbolicLink() ? "dir" : "file");
          } catch {}
        }
        continue;
      }
      const mapped = directMapped.get(ent.name);
      try {
        symlinkSync(mapped ?? childSrc, childDst, ent.isDirectory() || ent.isSymbolicLink() ? "dir" : "file");
      } catch {}
    }
    ensureWritableNodeModulesCacheDirs(worldNmPath);
    return realpathSync.native(worldNmPath);
  } catch {
    return undefined;
  }
}

/**
 * Localize workspace package symlinks & materialize shallow `node_modules` (with writable
 * `.vite-temp`, `.vite`, `.cache` dirs) inside root `node_modules` and workspace package
 * `node_modules` (`packages/*`, `apps/*`, etc. — regardless of whether 0, 1, or >=2 packages
 * were edited!) so hoisted and per-package workspace symlinks (`@scope/pkg -> ../../packages/pkg`)
 * resolve inside `worldReal` instead of leaking back into `sourceCanon`.
 */
function applyCrossPackageWorkspaceOverrides(sourceCanon: string, worldReal: string, modifiedRelPaths: string[]): void {
  // 1. Always materialize hoisted root `node_modules` when present in `sourceCanon`
  materializeShallowNodeModulesDir(
    sourceCanon,
    worldReal,
    join(worldReal, "node_modules"),
    join(sourceCanon, "node_modules"),
    false,
  );

  // 2. Inspect workspace package `node_modules` under discovered containers + modified package dirs
  const containers = discoverWorkspaceContainers(sourceCanon);
  const modifiedPkgRels = new Set<string>();
  const candidatePkgRels = new Set<string>();
  for (const rel of modifiedRelPaths) {
    const norm = rel.replace(/\\/g, "/");
    const parts = norm.split("/");
    if (parts.length >= 2 && containers.has(parts[0]!)) {
      const pkgRel = `${parts[0]}/${parts[1]}`;
      modifiedPkgRels.add(pkgRel);
      candidatePkgRels.add(pkgRel);
    }
  }
  for (const container of containers) {
    const containerSrc = join(sourceCanon, container);
    try {
      if (!existsSync(containerSrc) || !lstatSync(containerSrc).isDirectory()) continue;
      for (const ent of readdirSync(containerSrc, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.isSymbolicLink()) {
          candidatePkgRels.add(`${container}/${ent.name}`);
        }
      }
    } catch {}
  }
  const materializeAllPackages = candidatePkgRels.size <= 64;
  for (const pkgRel of candidatePkgRels) {
    const eager = materializeAllPackages || modifiedPkgRels.has(pkgRel);
    materializeShallowNodeModulesDir(
      sourceCanon,
      worldReal,
      join(worldReal, pkgRel, "node_modules"),
      join(sourceCanon, pkgRel, "node_modules"),
      !eager,
    );
  }
}

async function cloneDirectoryCow(sourceCanon: string, worldDest: string): Promise<WorldCloneMethod> {
  const canonSrc = realpathSync.native(resolve(sourceCanon));
  const containers = discoverWorkspaceContainers(canonSrc);
  if (process.platform === "darwin") {
    try {
      await cloneShallowDirCow("apfs", canonSrc, canonSrc, worldDest, containers, 0);
      return "apfs_clonefile";
    } catch {
      try { rmSync(worldDest, { recursive: true, force: true }); } catch {}
      return cloneWithDepSymlinksFallback(sourceCanon, worldDest);
    }
  }
  if (process.platform === "linux") {
    try {
      await cloneShallowDirCow("reflink", canonSrc, canonSrc, worldDest, containers, 0);
      return "reflink";
    } catch {
      try { rmSync(worldDest, { recursive: true, force: true }); } catch {}
      return cloneWithDepSymlinksFallback(sourceCanon, worldDest);
    }
  }
  return cloneWithDepSymlinksFallback(sourceCanon, worldDest);
}

function countDiffLines(beforeText: string, afterText: string): { diffLines: number; touchedRanges: Array<[number, number]> } {
  const beforeNorm = normalizeToLF(stripBom(beforeText).text);
  const afterNorm = normalizeToLF(stripBom(afterText).text);
  if (beforeNorm === afterNorm) return { diffLines: 0, touchedRanges: [] };
  const parts = computeLineDiff(beforeNorm, afterNorm);
  let total = 0;
  let afterLine = 1;
  const ranges: Array<[number, number]> = [];
  for (const part of parts) {
    const count = part.count ?? 0;
    if (part.added) {
      total += count;
      if (count > 0) ranges.push([afterLine, afterLine + count - 1]);
      afterLine += count;
    } else if (part.removed) {
      total += count;
    } else {
      afterLine += count;
    }
  }
  if (ranges.length === 0 && total > 0) {
    ranges.push([Math.max(1, afterLine - 1), Math.max(1, afterLine - 1)]);
  }
  return { diffLines: total, touchedRanges: ranges };
}

function readOptionalText(absPath: string): string {
  try {
    if (!existsSync(absPath)) return "";
    const lst = lstatSync(absPath);
    if (!lst.isFile()) return "";
    return readFileSync(absPath, "utf8");
  } catch {
    return "";
  }
}

async function applyPlanIntoWorld(params: {
  sourceCwd: string;
  worldRealPath: string;
  plan?: WorldPlanInput;
  signal?: AbortSignal;
  recoverAuthority?: RecoverEditAuthority;
}): Promise<{
  ok: true;
  appliedFiles: AppliedWorldFile[];
  overrides: Record<string, string | null>;
  diffLines: number;
} | {
  ok: false;
  error: string;
}> {
  const { sourceCwd, worldRealPath, plan, signal, recoverAuthority } = params;
  const appliedFiles: AppliedWorldFile[] = [];
  const overrides: Record<string, string | null> = {};
  let totalDiffLines = 0;

  if (!plan) {
    return { ok: true, appliedFiles, overrides, diffLines: 0 };
  }

  const writeContained = (relPath: string, content: string, op: "edit" | "write"): void => {
    const { absPath, relPath: cleanRel } = assertContainedWorldPath(worldRealPath, relPath);
    const before = readOptionalText(absPath);
    const parentDir = dirname(absPath);
    mkdirSync(parentDir, { recursive: true });
    // Re-check after mkdirSync to guarantee no ancestor symlink escapes world (TOCTOU guard)
    assertContainedWorldPath(worldRealPath, cleanRel);
    const normalizedWorld = realpathSync.native(resolve(worldRealPath));
    const parentReal = realpathSync.native(parentDir);
    if (!isInsideRoot(normalizedWorld, parentReal)) {
      throw new Error(`symlink_escape_refused: ancestor of '${cleanRel}' resolves outside world sandbox.`);
    }
    // Never follow a leaf symlink on write (even an internal symlink): unlink leaf symlink first!
    try {
      if (lstatSync(absPath).isSymbolicLink()) {
        unlinkSync(absPath);
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    writeFileSync(absPath, content, "utf8");
    const { diffLines, touchedRanges } = countDiffLines(before, content);
    totalDiffLines += diffLines;
    overrides[cleanRel] = normalizeToLF(stripBom(content).text);
    appliedFiles.push({ relPath: cleanRel, operation: op, diffLines, touchedRanges });
  };

  const deleteContained = (relPath: string): void => {
    const { absPath, relPath: cleanRel } = assertContainedWorldPath(worldRealPath, relPath);
    const before = readOptionalText(absPath);
    let lst;
    try {
      lst = lstatSync(absPath);
    } catch {
      lst = undefined;
    }
    if (lst) {
      if (lst.isSymbolicLink() || lst.isFile()) unlinkSync(absPath);
      else rmSync(absPath, { recursive: true, force: true });
    }
    const { diffLines } = countDiffLines(before, "");
    totalDiffLines += diffLines;
    overrides[cleanRel] = null;
    appliedFiles.push({ relPath: cleanRel, operation: "delete", diffLines, touchedRanges: [] });
  };

  try {
    // 1. Direct `files` map (`{ "src/a.ts": "new content", "src/old.ts": null }`) & `deletes`
    if (typeof plan === "object" && plan !== null && !Array.isArray(plan)) {
      if (plan.files && typeof plan.files === "object" && !Array.isArray(plan.files)) {
        for (const [rel, content] of Object.entries(plan.files)) {
          if (content === null) deleteContained(rel);
          else if (typeof content === "string") writeContained(rel, content, "write");
        }
      }
      if (Array.isArray(plan.deletes)) {
        for (const rel of plan.deletes) {
          if (typeof rel === "string" && rel.trim()) deleteContained(rel);
        }
      }
    }

    // 2. Patch string / ShadowPlanInput (`input`, `patch`, `ops`, `writes`, structured `edits`)
    const hasShadowFields = typeof plan === "string"
      || Boolean(
        plan
        && typeof plan === "object"
        && (plan.input !== undefined || plan.patch !== undefined || plan.ops !== undefined || plan.writes !== undefined || (plan as any).edits !== undefined),
      );

    if (hasShadowFields) {
      const norm = normalizeShadowPlanInput(plan as ShadowPlanInput);
      if (!norm.ok) {
        // If `files` or `deletes` already handled the plan, don't fail on empty shadow input
        if (appliedFiles.length === 0) return { ok: false, error: norm.error };
      } else {
        if (norm.input.trim().length > 0) {
          const dry = await preparePatchDryRun({
            cwd: sourceCwd,
            patch: norm.input,
            signal,
            recoverAuthority,
          });
          if (dry.failures.length > 0) {
            return { ok: false, error: dry.failures.map(f => `${f.path}: ${f.message}`).join("\n") };
          }
          if (dry.syntaxErrors.length > 0) {
            return { ok: false, error: dry.syntaxErrors.map(e => `${e.path}: ${e.message}`).join("\n") };
          }
          for (const f of dry.files) {
            const rel = relative(sourceCwd, f.canonicalPath).replace(/\\/g, "/");
            if (f.operation === "delete") {
              deleteContained(rel);
            } else if (f.operation === "move" && f.destinationPath) {
              const destRel = relative(sourceCwd, f.destinationPath).replace(/\\/g, "/");
              deleteContained(rel);
              writeContained(destRel, f.finalText, "write");
            } else {
              writeContained(rel, f.finalText, "edit");
            }
          }
        }
        for (const w of norm.writes) {
          writeContained(w.path, w.content, "write");
        }
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  return { ok: true, appliedFiles, overrides, diffLines: totalDiffLines };
}

function registerWorldHandle(handle: WorldHandle): void {
  activeWorldsById.set(handle.id, handle);
  const sessKey = handle.sessionId || "__default__";
  let set = activeWorldsBySession.get(sessKey);
  if (!set) {
    set = new Set();
    activeWorldsBySession.set(sessKey, set);
  }
  set.add(handle.id);
}

function unregisterWorldHandle(id: string): void {
  const existing = activeWorldsById.get(id);
  if (!existing) return;
  activeWorldsById.delete(id);
  const sessKey = existing.sessionId || "__default__";
  const set = activeWorldsBySession.get(sessKey);
  if (set) {
    set.delete(id);
    if (set.size === 0) activeWorldsBySession.delete(sessKey);
  }
}

export function getWorldHandle(worldIdOrPath: string): WorldHandle | undefined {
  const direct = activeWorldsById.get(worldIdOrPath);
  if (direct) return direct;
  const resolved = resolve(worldIdOrPath);
  for (const h of activeWorldsById.values()) {
    if (h.worldPath === resolved) return h;
  }
  return undefined;
}

interface WorldMetadata {
  id?: string;
  pid: number;
  sessionId: string;
  sourceRoot?: string;
  createdAt: number;
  ttlMs: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function writeWorldMetadata(handle: WorldHandle): void {
  const metaPath = join(handle.worldPath, WORLD_META_FILENAME);
  const meta: WorldMetadata = {
    id: handle.id,
    pid: process.pid,
    sessionId: handle.sessionId,
    sourceRoot: handle.sourceRoot,
    createdAt: handle.createdAt,
    ttlMs: handle.ttlMs,
  };
  try {
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {}
}

function readWorldMetadata(worldPath: string): WorldMetadata | undefined {
  try {
    const metaPath = join(worldPath, WORLD_META_FILENAME);
    if (!existsSync(metaPath)) return undefined;
    const lst = lstatSync(metaPath);
    if (!lst.isFile()) return undefined;
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<WorldMetadata>;
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return {
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
      pid: typeof parsed.pid === "number" ? parsed.pid : -1,
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "",
      ...(typeof parsed.sourceRoot === "string" ? { sourceRoot: parsed.sourceRoot } : {}),
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
      ttlMs: typeof parsed.ttlMs === "number" ? parsed.ttlMs : 0,
    };
  } catch {
    return undefined;
  }
}

function inferWorldIdFromPath(worldReal: string): string | undefined {
  const meta = readWorldMetadata(worldReal);
  if (meta?.id) return meta.id;
  const m = /(wld_[0-9a-f]+)/i.exec(worldReal);
  return m?.[1];
}

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildDarwinSandboxProfile(
  worldReal: string,
  sourceRoot?: string,
  readonlyNodeModulesDirs: readonly string[] = [],
): string {
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    '  (subpath "/private/tmp")',
    '  (subpath "/tmp")',
    '  (subpath "/private/var/folders")',
    '  (subpath "/dev"))',
  ];
  if (sourceRoot && sourceRoot !== worldReal) {
    let srcReal = sourceRoot;
    try { srcReal = realpathSync.native(sourceRoot); } catch {}
    if (srcReal && srcReal !== worldReal) {
      lines.push("(deny file-write*", `  (subpath "${escapeSbplString(srcReal)}"))`);
    }
  }
  lines.push("(allow file-write*", `  (subpath "${escapeSbplString(worldReal)}"))`);
  const nmDirs = [...new Set(readonlyNodeModulesDirs.filter(Boolean))];
  if (nmDirs.length > 0) {
    lines.push(
      "(deny file-write*",
      ...nmDirs.map((nm) => `  (subpath "${escapeSbplString(nm)}")`),
      ")",
    );
    const writableCacheSubpaths: string[] = [];
    for (const nm of nmDirs) {
      for (const cacheName of NODE_MODULES_WRITABLE_CACHE_DIRS) {
        writableCacheSubpaths.push(`  (subpath "${escapeSbplString(join(nm, cacheName))}")`);
      }
    }
    lines.push("(allow file-write*", ...writableCacheSubpaths, ")");
  }
  return lines.join("\n");
}

function collectWorldSurvivorPidsFromOutputs(params: {
  worldReal: string;
  worldId?: string;
  childPid?: number;
  psOutput?: string;
  lsofCwdOutput?: string;
}): number[] {
  const { worldReal, worldId, childPid, psOutput, lsofCwdOutput } = params;
  const selfPid = process.pid;
  const parentPid = process.ppid;
  const pids = new Set<number>();
  const addPid = (pid: number) => {
    if (Number.isInteger(pid) && pid > 1 && pid !== selfPid && pid !== parentPid) {
      pids.add(pid);
    }
  };

  if (psOutput) {
    for (const line of psOutput.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(trimmed);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmdLine = m[3] ?? "";
      if (childPid && ppid === childPid) {
        addPid(pid);
      } else if (cmdLine.includes(worldReal) || (worldId && cmdLine.includes(worldId))) {
        addPid(pid);
      }
    }
  }

  if (lsofCwdOutput) {
    let curPid = 0;
    const prefix = worldReal.endsWith(sep) ? worldReal : `${worldReal}${sep}`;
    for (const line of lsofCwdOutput.split("\n")) {
      if (line.startsWith("p")) {
        curPid = Number(line.slice(1));
      } else if (line.startsWith("n")) {
        const cwdPath = line.slice(1);
        if (cwdPath === worldReal || cwdPath.startsWith(prefix)) {
          addPid(curPid);
        }
      }
    }
  }

  return [...pids];
}

function scanLinuxProcSurvivors(worldReal: string, worldId?: string): number[] {
  const pids: number[] = [];
  const selfPid = process.pid;
  const parentPid = process.ppid;
  const prefix = worldReal.endsWith("/") ? worldReal : `${worldReal}/`;
  const envNeedle = worldId ? `JEITO_WORLD_ID=${worldId}` : undefined;
  try {
    for (const ent of readdirSync("/proc")) {
      if (!/^\d+$/.test(ent)) continue;
      const pid = Number(ent);
      if (pid <= 1 || pid === selfPid || pid === parentPid) continue;
      let matched = false;
      try {
        const cwdLink = readlinkSync(`/proc/${ent}/cwd`);
        if (cwdLink === worldReal || cwdLink.startsWith(prefix)) matched = true;
      } catch {}
      if (!matched) {
        try {
          const cmdline = readFileSync(`/proc/${ent}/cmdline`, "utf8");
          if (cmdline.includes(worldReal) || (worldId && cmdline.includes(worldId))) matched = true;
        } catch {}
      }
      if (!matched && envNeedle) {
        try {
          const environ = readFileSync(`/proc/${ent}/environ`, "utf8");
          if (environ.includes(envNeedle)) matched = true;
        } catch {}
      }
      if (matched) pids.push(pid);
    }
  } catch {}
  return pids;
}

function killPidsSigkill(pids: readonly number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function killWorldProcessSurvivorsSync(worldReal: string, worldId?: string, childPid?: number): void {
  if (process.platform === "win32") return;
  if (process.platform === "linux") {
    killPidsSigkill(scanLinuxProcSurvivors(worldReal, worldId));
    return;
  }
  let psOutput = "";
  try {
    psOutput = execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 1_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {}
  let lsofCwdOutput = "";
  try {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : undefined;
    const args = uid
      ? ["-n", "-P", "-a", "-u", uid, "-d", "cwd", "-Fpn"]
      : ["-n", "-P", "-d", "cwd", "-Fpn"];
    lsofCwdOutput = execFileSync("lsof", args, { encoding: "utf8", timeout: 1_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch (err: any) {
    if (typeof err?.stdout === "string") lsofCwdOutput = err.stdout;
  }
  killPidsSigkill(collectWorldSurvivorPidsFromOutputs({ worldReal, worldId, childPid, psOutput, lsofCwdOutput }));
}

async function killWorldProcessSurvivorsAsync(worldReal: string, worldId?: string, childPid?: number): Promise<void> {
  if (process.platform === "win32") return;
  let killed: number[] = [];
  if (process.platform === "linux") {
    killed = scanLinuxProcSurvivors(worldReal, worldId);
    killPidsSigkill(killed);
  } else {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : undefined;
    const lsofArgs = uid
      ? ["-n", "-P", "-a", "-u", uid, "-d", "cwd", "-Fpn"]
      : ["-n", "-P", "-d", "cwd", "-Fpn"];
    const [psOutput, lsofCwdOutput] = await Promise.all([
      execFileP("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 1_000 })
        .then(r => r.stdout)
        .catch(() => ""),
      execFileP("lsof", lsofArgs, { encoding: "utf8", timeout: 1_000 })
        .then(r => r.stdout)
        .catch((err: any) => (typeof err?.stdout === "string" ? err.stdout : "")),
    ]);
    killed = collectWorldSurvivorPidsFromOutputs({ worldReal, worldId, childPid, psOutput, lsofCwdOutput });
    killPidsSigkill(killed);
  }
  if (killed.length > 0) {
    const waitUntil = Date.now() + 120;
    while (Date.now() < waitUntil && killed.some(isProcessAlive)) {
      await new Promise(res => setTimeout(res, 5));
    }
  }
}
export function reapExpiredWorlds(ttlMs = DEFAULT_WORLD_TTL_MS): WorldCleanupResult {
  const removed: string[] = [];
  const baseReal = canonicalWorldsBase();
  const now = Date.now();
  const trackedLivePaths = new Set<string>();

  // 1. Check in-memory tracked worlds first (using each world's own ttlMs!)
  for (const handle of [...activeWorldsById.values()]) {
    if (now - handle.createdAt > Math.max(1_000, handle.ttlMs)) {
      const res = cleanupWorld(handle.id);
      if (res.ok) removed.push(...res.paths);
    } else {
      trackedLivePaths.add(handle.worldPath);
    }
  }

  // 2. Sweep stale on-disk world directories, respecting persisted `.jeito-world.json` (`ttlMs` + live `pid`)!
  try {
    for (const ent of readdirSync(baseReal, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (!ent.name.includes("-wld_")) continue;
      const full = join(baseReal, ent.name);
      try {
        const fullReal = realpathSync.native(full);
        if (!isInsideRoot(baseReal, fullReal) || fullReal === baseReal) continue;
        if (trackedLivePaths.has(fullReal)) continue;
        const meta = readWorldMetadata(fullReal);
        const st = statSync(fullReal);
        let shouldReap = false;
        if (meta && (meta.createdAt > 0 || meta.ttlMs > 0 || meta.pid > 0)) {
          const effectiveTtl = meta.ttlMs > 0 ? Math.max(1_000, meta.ttlMs) : ttlMs;
          const createdAt = meta.createdAt > 0 ? meta.createdAt : st.mtimeMs;
          const ageMs = now - createdAt;
          const expired = ageMs > effectiveTtl;
          const ownerDead = meta.pid > 0 && !isProcessAlive(meta.pid);
          shouldReap = expired || ownerDead;
        } else {
          shouldReap = now - st.mtimeMs > ttlMs;
        }
        if (shouldReap) {
          killWorldProcessSurvivorsSync(fullReal, meta?.id ?? inferWorldIdFromPath(fullReal));
          rmSync(fullReal, { recursive: true, force: true });
          if (meta?.id) unregisterWorldHandle(meta.id);
          removed.push(fullReal);
        }
      } catch {}
    }
  } catch {}

  return { ok: true, removed: removed.length, paths: removed };
}

/** Fork an isolated O(1) Copy-on-Write world sandbox and optionally apply a candidate plan. */
export async function forkWorld(params: {
  cwd: string;
  sessionId?: string;
  ttlMs?: number;
  plan?: WorldPlanInput;
  files?: Record<string, string | null>;
  writes?: ShadowVirtualWrite[];
  input?: string;
  ops?: ShadowOp[];
  deletes?: string[];
  signal?: AbortSignal;
  recoverAuthority?: RecoverEditAuthority;
}): Promise<ForkWorldResult> {
  const started = performance.now();
  const rawCwd = resolve(params.cwd);
  if (!existsSync(rawCwd) || !statSync(rawCwd).isDirectory()) {
    return {
      ok: false,
      appliedFiles: [],
      overrides: {},
      diffLines: 0,
      error: `World source directory does not exist: ${rawCwd}`,
    };
  }
  const sourceCanon = canonicalExistingPath(rawCwd);
  if (isDangerousScanRoot(sourceCanon)) {
    return {
      ok: false,
      appliedFiles: [],
      overrides: {},
      diffLines: 0,
      error: `Refused to fork world from dangerous root: ${sourceCanon}`,
    };
  }

  // Opportunistically reap expired worlds (non-fatal)
  try { reapExpiredWorlds(DEFAULT_WORLD_TTL_MS); } catch {}

  const baseReal = canonicalWorldsBase();
  const id = `wld_${randomBytes(4).toString("hex")}`;
  const sessionId = params.sessionId || "default";
  const dirName = `${sanitizeSegment(sessionId, "sess")}-${id}`;
  const worldDest = join(baseReal, dirName);
  const ttlMs = typeof params.ttlMs === "number" && Number.isFinite(params.ttlMs) && params.ttlMs > 0
    ? Math.min(60 * 60_000, Math.max(5_000, Math.trunc(params.ttlMs)))
    : DEFAULT_WORLD_TTL_MS;

  let cloneMethod: WorldCloneMethod;
  try {
    cloneMethod = await cloneDirectoryCow(sourceCanon, worldDest);
  } catch (err) {
    return {
      ok: false,
      appliedFiles: [],
      overrides: {},
      diffLines: 0,
      error: `CoW world clone failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const worldRealPath = realpathSync.native(worldDest);
  const handle: WorldHandle = {
    id,
    sessionId,
    sourceRoot: sourceCanon,
    worldPath: worldRealPath,
    cloneMethod,
    createdAt: Date.now(),
    ttlMs,
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };

  // Merge inline plan args if caller passed `files`/`writes`/`input`/`ops`/`deletes` directly
  const effectivePlan: WorldPlanInput | undefined = params.plan !== undefined
    ? params.plan
    : (params.files || params.writes || params.input || params.ops || params.deletes)
      ? {
        ...(params.files ? { files: params.files } : {}),
        ...(params.writes ? { writes: params.writes } : {}),
        ...(params.input ? { input: params.input } : {}),
        ...(params.ops ? { ops: params.ops } : {}),
        ...(params.deletes ? { deletes: params.deletes } : {}),
      }
      : undefined;

  const applied = await applyPlanIntoWorld({
    sourceCwd: sourceCanon,
    worldRealPath,
    plan: effectivePlan,
    signal: params.signal,
    recoverAuthority: params.recoverAuthority,
  });

  if (!applied.ok) {
    try { rmSync(worldRealPath, { recursive: true, force: true }); } catch {}
    return {
      ok: false,
      appliedFiles: [],
      overrides: {},
      diffLines: 0,
      error: applied.error,
    };
  }

  // Cross-package workspace symlink override when modified files span >=2 workspace packages
  try {
    applyCrossPackageWorkspaceOverrides(sourceCanon, worldRealPath, Object.keys(applied.overrides));
  } catch {}
  handle.elapsedMs = Number((performance.now() - started).toFixed(2));
  writeWorldMetadata(handle);
  registerWorldHandle(handle);

  return {
    ok: true,
    world: handle,
    appliedFiles: applied.appliedFiles,
    overrides: applied.overrides,
    diffLines: applied.diffLines,
  };
}

/** Run a shell command inside a CoW world with strict containment, `NO_NETWORK` jail, and `<=30s` timeout. */
export async function runInWorld(params: {
  worldId?: string;
  worldPath?: string;
  command: string;
  subCwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<RunInWorldResult> {
  const started = performance.now();
  const cmd = String(params.command ?? "").trim();
  if (!cmd) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      output: "",
      elapsedMs: 0,
      error: "world.run requires a non-empty command.",
    };
  }

  const handle = params.worldId ? getWorldHandle(params.worldId) : (params.worldPath ? getWorldHandle(params.worldPath) : undefined);
  const rawWorldPath = handle?.worldPath ?? params.worldPath;
  if (!rawWorldPath) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      output: "",
      elapsedMs: 0,
      error: `World not found: ${params.worldId ?? "(missing worldId/worldPath)"}`,
    };
  }

  const baseReal = canonicalWorldsBase();
  let worldReal: string;
  try {
    worldReal = realpathSync.native(resolve(rawWorldPath));
    if (!isInsideRoot(baseReal, worldReal) || worldReal === baseReal) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        output: "",
        elapsedMs: 0,
        error: `containment_refused: world path '${rawWorldPath}' is outside worlds sandbox root.`,
      };
    }
  } catch {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "",
      output: "",
      elapsedMs: 0,
      error: `World path does not exist: ${rawWorldPath}`,
    };
  }

  let execCwd = worldReal;
  if (params.subCwd) {
    try {
      const contained = assertContainedWorldPath(worldReal, params.subCwd);
      execCwd = contained.absPath;
    } catch (err) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        output: "",
        elapsedMs: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const timeoutMs = Math.max(
    100,
    Math.min(
      MAX_WORLD_RUN_TIMEOUT_MS,
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
        ? Math.trunc(params.timeoutMs)
        : DEFAULT_WORLD_RUN_TIMEOUT_MS,
    ),
  );

  const worldMeta = readWorldMetadata(worldReal);
  const effectiveWorldId = handle?.id ?? worldMeta?.id ?? inferWorldIdFromPath(worldReal);
  const effectiveSourceRoot = handle?.sourceRoot ?? worldMeta?.sourceRoot;
  const cacheRoot = join(worldReal, ".jeito-cache");
  const pybootDir = join(cacheRoot, "pyboot");
  const xdgCacheDir = join(cacheRoot, "xdg");
  const tmpCacheDir = join(cacheRoot, "tmp");
  const pytestCacheDir = join(cacheRoot, "pytest");
  const uvCacheDir = join(cacheRoot, "uv");
  const viteCacheDir = join(cacheRoot, "vite");
  try {
    for (const d of [cacheRoot, viteCacheDir, xdgCacheDir, tmpCacheDir, pytestCacheDir, uvCacheDir]) {
      if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
    }
  } catch {}

  // Python editable-install (`.pth` / `uv` / `hatchling` / `setuptools`) sandbox isolation:
  // Inject a tiny `sitecustomize.py` that rewrites `sourceCanon` prefixes in `sys.path` and
  // editable meta_path finders to `worldReal`, so `baseDiff: true` never leaks back into `sourceCanon`!
  let pythonPathPrefix = "";
  const needsPyBoot = Boolean(
    effectiveSourceRoot && (
      existsSync(join(worldReal, ".venv"))
      || existsSync(join(worldReal, "pyproject.toml"))
      || existsSync(join(worldReal, "setup.py"))
      || /\b(?:pytest|python3?|py\.test)\b/.test(cmd)
    ),
  );
  if (needsPyBoot && effectiveSourceRoot) {
    try {
      if (!existsSync(pybootDir)) mkdirSync(pybootDir, { recursive: true, mode: 0o700 });
      const siteCustomizePath = join(pybootDir, "sitecustomize.py");
      if (!existsSync(siteCustomizePath)) {
        const pyBootCode = [
          "import os, sys",
          "src = os.environ.get('JEITO_WORLD_SRC_ROOT', '')",
          "wld = os.environ.get('JEITO_WORLD_ROOT', '')",
          "if src and wld:",
          "    src_r = os.path.realpath(src)",
          "    wld_r = os.path.realpath(wld)",
          "    prefixes = sorted(set([src, src_r]), key=len, reverse=True)",
          "    _DICT_ATTRS = ('MAPPING', '_mapping', 'FILES', '_files', 'NAMESPACES', '_namespaces')",
          "    _PATH_ATTRS = ('_path', 'path', '_root', 'root', 'PATHS', 'ROOTS')",
          "    _patched_mods = set()",
          "    def _rw(p):",
          "        if not isinstance(p, str):",
          "            return p",
          "        p_strip = p.rstrip(os.sep) if len(p) > 1 else p",
          "        for pre in prefixes:",
          "            if p == pre or p_strip == pre:",
          "                return wld_r",
          "            if p.startswith(pre + os.sep):",
          "                return wld_r + p[len(pre):]",
          "        return p",
          "    def _rw_val(v):",
          "        if isinstance(v, str):",
          "            return _rw(v)",
          "        if isinstance(v, os.PathLike):",
          "            s = os.fspath(v)",
          "            if isinstance(s, str):",
          "                ns = _rw(s)",
          "                if ns != s:",
          "                    try: return type(v)(ns)",
          "                    except Exception: return ns",
          "            return v",
          "        if isinstance(v, dict):",
          "            for k, iv in list(v.items()):",
          "                nv = _rw_val(iv)",
          "                if nv is not iv:",
          "                    v[k] = nv",
          "            return v",
          "        if isinstance(v, list):",
          "            for i, iv in enumerate(v):",
          "                nv = _rw_val(iv)",
          "                if nv is not iv:",
          "                    v[i] = nv",
          "            return v",
          "        if isinstance(v, tuple):",
          "            return tuple(_rw_val(iv) for iv in v)",
          "        return v",
          "    def _patch_mod(mod):",
          "        md = getattr(mod, '__dict__', None)",
          "        if not isinstance(md, dict):",
          "            return",
          "        for attr in _DICT_ATTRS:",
          "            val = md.get(attr)",
          "            if isinstance(val, dict):",
          "                _rw_val(val)",
          "        for attr in _PATH_ATTRS:",
          "            val = md.get(attr)",
          "            if isinstance(val, (str, os.PathLike)):",
          "                nv = _rw_val(val)",
          "                if nv is not val:",
          "                    try: md[attr] = nv",
          "                    except Exception: pass",
          "            elif isinstance(val, list):",
          "                _rw_val(val)",
          "            elif isinstance(val, tuple):",
          "                nv = _rw_val(val)",
          "                if nv != val:",
          "                    try: md[attr] = nv",
          "                    except Exception: pass",
          "    def _patch_obj(obj):",
          "        if obj is None:",
          "            return",
          "        for attr in _DICT_ATTRS:",
          "            try: val = getattr(obj, attr, None)",
          "            except Exception: val = None",
          "            if isinstance(val, dict):",
          "                _rw_val(val)",
          "        for attr in _PATH_ATTRS:",
          "            try: val = getattr(obj, attr, None)",
          "            except Exception: val = None",
          "            if isinstance(val, (str, os.PathLike)):",
          "                nv = _rw_val(val)",
          "                if nv is not val:",
          "                    try: setattr(obj, attr, nv)",
          "                    except Exception: pass",
          "            elif isinstance(val, list):",
          "                _rw_val(val)",
          "            elif isinstance(val, tuple):",
          "                nv = _rw_val(val)",
          "                if nv != val:",
          "                    try: setattr(obj, attr, nv)",
          "                    except Exception: pass",
          "    def _patch_all(full=False):",
          "        sys.path[:] = [_rw(p) for p in sys.path]",
          "        for finder in list(sys.meta_path):",
          "            if finder is _JeitoWorldRewriter:",
          "                continue",
          "            _patch_obj(finder)",
          "            mod_name = getattr(finder, '__module__', None)",
          "            if isinstance(mod_name, str) and mod_name in sys.modules:",
          "                _patch_mod(sys.modules[mod_name])",
          "        for name, mod in list(sys.modules.items()):",
          "            if mod is None:",
          "                continue",
          "            if not full and name in _patched_mods:",
          "                continue",
          "            _patched_mods.add(name)",
          "            if 'editable' in name.lower():",
          "                _patch_mod(mod)",
          "            else:",
          "                md = getattr(mod, '__dict__', None)",
          "                if isinstance(md, dict) and any(k in md for k in _DICT_ATTRS):",
          "                    _patch_mod(mod)",
          "    class _JeitoWorldRewriter:",
          "        @classmethod",
          "        def find_spec(cls, fullname, path=None, target=None):",
          "            _patch_all(full=False)",
          "            return None",
          "    _patch_all(full=True)",
          "    sys.meta_path.insert(0, _JeitoWorldRewriter)",
          "",
        ].join("\n");
        writeFileSync(siteCustomizePath, pyBootCode, "utf8");
      }
      const srcDir = join(worldReal, "src");
      const bootParts = [pybootDir, worldReal, ...(existsSync(srcDir) ? [srcDir] : [])];
      pythonPathPrefix = bootParts.join(":");
    } catch {}
  }
  const mergedPythonPath = [
    pythonPathPrefix,
    params.env?.PYTHONPATH ?? process.env.PYTHONPATH ?? "",
  ].filter(Boolean).join(":");

  // Jailed environment: enforce NO_NETWORK + proxy blackholes + offline package managers + local cache redirection
  const jailedEnv: Record<string, string | undefined> = {
    ...process.env,
    ...(params.env ?? {}),
    NO_NETWORK: "1",
    JEITO_WORLD_SANDBOX: "1",
    ...(effectiveWorldId ? { JEITO_WORLD_ID: effectiveWorldId } : {}),
    ...(effectiveSourceRoot ? { JEITO_WORLD_SRC_ROOT: effectiveSourceRoot } : {}),
    JEITO_WORLD_ROOT: worldReal,
    CARGO_TARGET_DIR: join(cacheRoot, "cargo-target"),
    PYTHONPYCACHEPREFIX: join(cacheRoot, "pycache"),
    VITE_CACHE_DIR: viteCacheDir,
    XDG_CACHE_HOME: xdgCacheDir,
    TMPDIR: tmpCacheDir,
    UV_CACHE_DIR: uvCacheDir,
    UV_NO_SYNC: "1",
    UV_OFFLINE: "1",
    ...(mergedPythonPath ? { PYTHONPATH: mergedPythonPath } : {}),
    HTTP_PROXY: "http://127.0.0.1:0",
    HTTPS_PROXY: "http://127.0.0.1:0",
    ALL_PROXY: "http://127.0.0.1:0",
    http_proxy: "http://127.0.0.1:0",
    https_proxy: "http://127.0.0.1:0",
    NO_PROXY: "",
    npm_config_offline: "true",
    PIP_NO_INDEX: "1",
    CARGO_NET_OFFLINE: "true",
    GOPROXY: "off",
  };
  // Strip parent Node test-runner IPC vars so nested `node --test` runs in CoW worlds report true exit codes.
  delete jailedEnv.NODE_TEST_CONTEXT;
  delete jailedEnv.NODE_TEST_WORKER_ID;
  // Ensure root `node_modules` and every `node_modules` along `execCwd -> worldReal` are
  // materialized as shallow directories with real writable `.vite-temp`, `.vite`, `.cache` dirs,
  // while keeping the rest of `node_modules` and `sourceCanon` read-only under macOS Seatbelt.
  const materializedNodeModulesDirs = new Set<string>();
  if (effectiveSourceRoot) {
    let cur = execCwd;
    while (isInsideRoot(worldReal, cur)) {
      const rel = relative(worldReal, cur);
      const worldNm = join(cur, "node_modules");
      const srcNm = rel ? join(effectiveSourceRoot, rel, "node_modules") : join(effectiveSourceRoot, "node_modules");
      const mat = materializeShallowNodeModulesDir(effectiveSourceRoot, worldReal, worldNm, srcNm, false);
      if (mat) materializedNodeModulesDirs.add(mat);
      if (cur === worldReal) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    // Also include already-materialized workspace package node_modules under discovered containers
    try {
      const containers = discoverWorkspaceContainers(effectiveSourceRoot);
      for (const container of containers) {
        const containerWorld = join(worldReal, container);
        if (!existsSync(containerWorld)) continue;
        for (const ent of readdirSync(containerWorld, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          const pkgNm = join(containerWorld, ent.name, "node_modules");
          try {
            const st = lstatSync(pkgNm);
            if (st.isDirectory() && !st.isSymbolicLink()) {
              ensureWritableNodeModulesCacheDirs(pkgNm);
              materializedNodeModulesDirs.add(realpathSync.native(pkgNm));
            }
          } catch {}
        }
      }
    } catch {}
  }

  // On macOS, wrap command execution with Seatbelt (`sandbox-exec`) so writes outside `worldReal` & temp dirs
  // (including symlinked `node_modules`/`.venv` inside the parent checkout) are kernel-enforced read-only!
  const useDarwinSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
  const spawnBin = useDarwinSandbox ? "/usr/bin/sandbox-exec" : "/bin/sh";
  const spawnArgs = useDarwinSandbox
    ? ["-p", buildDarwinSandboxProfile(worldReal, effectiveSourceRoot, Array.from(materializedNodeModulesDirs)), "/bin/sh", "-c", cmd]
    : ["-c", cmd];

  return new Promise(resolvePromise => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settling = false;
    let exitCodeSeen: number | null = null;
    let exitFlushTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(spawnBin, spawnArgs, {
      cwd: execCwd,
      env: jailedEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killProcessGroup = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    lastWorldSweepAt.delete(worldReal);
    const killTreeAsync = async () => {
      killProcessGroup();
      await killWorldProcessSurvivorsAsync(worldReal, effectiveWorldId, child.pid);
      lastWorldSweepAt.set(worldReal, Date.now());
    };

    const finish = (code: number | null, errMsg?: string) => {
      if (settling) return;
      settling = true;
      clearTimeout(timer);
      if (exitFlushTimer) {
        clearTimeout(exitFlushTimer);
        exitFlushTimer = undefined;
      }
      params.signal?.removeEventListener("abort", onAbort);
      void killTreeAsync().finally(() => {
        const output = [stdout, stderr].filter(Boolean).join(stdout && stderr ? "\n" : "");
        resolvePromise({
          ok: !timedOut && !errMsg && code === 0,
          exitCode: code,
          timedOut,
          stdout,
          stderr,
          output,
          elapsedMs: Number((performance.now() - started).toFixed(2)),
          ...(errMsg ? { error: errMsg } : {}),
        });
      });
    };

    const onAbort = () => {
      timedOut = true;
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      killProcessGroup();
      finish(null, "aborted");
    };
    if (params.signal?.aborted) {
      onAbort();
      return;
    }
    params.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      killProcessGroup();
      finish(null, `world.run timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length >= MAX_WORLD_OUTPUT_BYTES) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdout += s.slice(0, MAX_WORLD_OUTPUT_BYTES - stdout.length);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= MAX_WORLD_OUTPUT_BYTES) return;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderr += s.slice(0, MAX_WORLD_OUTPUT_BYTES - stderr.length);
    });
    child.once("error", err => finish(null, err.message));
    child.once("exit", code => {
      exitCodeSeen = code;
      if (settling) return;
      // Allow at most EXIT_PIPE_FLUSH_MS (80ms) for stdout/stderr pipes to drain, then destroy pipes & reap background children!
      exitFlushTimer = setTimeout(() => {
        if (settling) return;
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(exitCodeSeen);
      }, EXIT_PIPE_FLUSH_MS);
      exitFlushTimer.unref?.();
    });
    child.once("close", code => finish(code ?? exitCodeSeen));
  });
}

/** Clean up a single world by `worldId` or `worldPath` (strictly contained under `worldsBaseDir()`). */
export function cleanupWorld(
  worldIdOrPath: string,
  opts?: { skipProcessSweep?: boolean },
): WorldCleanupResult {
  const baseReal = canonicalWorldsBase();
  const handle = getWorldHandle(worldIdOrPath);
  const rawTarget = handle?.worldPath ?? worldIdOrPath;
  if (!rawTarget || !rawTarget.trim()) {
    return { ok: false, removed: 0, paths: [], error: "world.cleanup requires a worldId or worldPath." };
  }
  const resolved = resolve(rawTarget);
  let targetReal = resolved;
  if (existsSync(resolved)) {
    try {
      targetReal = realpathSync.native(resolved);
    } catch {
      targetReal = resolved;
    }
  } else if (handle) {
    unregisterWorldHandle(handle.id);
    return { ok: true, removed: 0, paths: [] };
  } else {
    return { ok: true, removed: 0, paths: [] };
  }

  if (!isInsideRoot(baseReal, targetReal) || targetReal === baseReal) {
    return {
      ok: false,
      removed: 0,
      paths: [],
      error: `containment_refused: refusing to delete path outside worlds sandbox root (${rawTarget}).`,
    };
  }

  try {
    if (!opts?.skipProcessSweep) {
      const lastSweep = lastWorldSweepAt.get(targetReal);
      if (!lastSweep || Date.now() - lastSweep > SWEEP_DEDUPE_MS) {
        killWorldProcessSurvivorsSync(targetReal, handle?.id ?? inferWorldIdFromPath(targetReal));
      }
    }
    lastWorldSweepAt.delete(targetReal);
    rmSync(targetReal, { recursive: true, force: true });
    if (handle) unregisterWorldHandle(handle.id);
    return { ok: true, removed: 1, paths: [targetReal] };
  } catch (err) {
    return {
      ok: false,
      removed: 0,
      paths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Clean up all worlds created by a specific session (never wiping another session's or external process's active worlds). */
export function cleanupSessionWorlds(sessionId: string): WorldCleanupResult {
  const sessKey = sessionId || "__default__";
  const ids = [...(activeWorldsBySession.get(sessKey) ?? [])];
  const paths: string[] = [];
  const cleanedPaths = new Set<string>();
  for (const id of ids) {
    const res = cleanupWorld(id);
    if (res.ok) {
      for (const p of res.paths) {
        cleanedPaths.add(p);
        paths.push(p);
      }
    }
  }
  activeWorldsBySession.delete(sessKey);

  // Also sweep any on-disk world owned by THIS process AND THIS exact sessionId
  try {
    const baseReal = canonicalWorldsBase();
    for (const ent of readdirSync(baseReal, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.includes("-wld_")) continue;
      const full = join(baseReal, ent.name);
      try {
        const fullReal = realpathSync.native(full);
        if (!isInsideRoot(baseReal, fullReal) || fullReal === baseReal || cleanedPaths.has(fullReal)) continue;
        const meta = readWorldMetadata(fullReal);
        if (meta && meta.pid === process.pid && meta.sessionId === sessKey) {
          const res = cleanupWorld(fullReal);
          if (res.ok) {
            for (const p of res.paths) {
              cleanedPaths.add(p);
              paths.push(p);
            }
          }
        }
      } catch {}
    }
  } catch {}

  return { ok: true, removed: paths.length, paths };
}

/** Clean up all active worlds in this process (called on `session_shutdown`). */
export function cleanupAllWorlds(): WorldCleanupResult {
  const ids = [...activeWorldsById.keys()];
  const paths: string[] = [];
  for (const id of ids) {
    const res = cleanupWorld(id);
    if (res.ok) paths.push(...res.paths);
  }
  activeWorldsById.clear();
  activeWorldsBySession.clear();
  const expired = reapExpiredWorlds(DEFAULT_WORLD_TTL_MS);
  paths.push(...expired.paths);
  return { ok: true, removed: paths.length, paths };
}
