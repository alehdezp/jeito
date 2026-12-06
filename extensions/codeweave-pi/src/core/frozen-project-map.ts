// Cache-Frozen Turn-1 Repo & Doc Map (computed once per session epoch, < 80ms cap, <= 450 tokens).
// Keeps before_agent_start system context 100% byte-identical across turns (0% KV-cache invalidation).
// Mid-session git HEAD movement emits only a 1-line tail notice without mutating the frozen map.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants as fsConstants, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, join, relative, resolve } from "node:path";
import { resolveGitDirFast, resolveProjectProfile, type ProjectProfile } from "./project-profile.ts";
import { canonicalProjectPath, detectProjectRoot, isUnsafePreparationRoot, PACKAGE_ROOT_MARKERS } from "./project-root.ts";
import { resolvePackageTestRunner } from "./world-engine.ts";

export const FROZEN_MAP_DEFAULT_BUDGET_MS = 75;
/** Fast conservative token estimator (~0.01ms, avoids 250ms cold Tiktoken BPE load on Turn-1). */
function estimateMapTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}
export const FROZEN_MAP_MAX_TOKENS = 510;
const MAX_SCANNED_CODE_FILES = 800;
const MAX_LENS_FILE_BYTES = 64 * 1024;
const MAX_PACKED_REFS_BYTES = 256 * 1024;
const MAX_WORKSPACE_DIR_ENTRIES = 200;
const MAX_PKG_JSON_BYTES = 128 * 1024;
const HEADER_PROBE_BYTES = 2048;

const SKIP_DIRS = new Set([
  ".git", "node_modules", "target", "dist", "build", ".next", ".nuxt",
  ".venv", "venv", ".pi", ".cache", "vendor", "coverage", "fixtures", ".tmp", "__pycache__",
]);

const CODE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi", ".rs", ".go",
  ".java", ".kt", ".kts", ".scala",
  ".c", ".h", ".cpp", ".hpp", ".cc", ".cxx",
  ".proto", ".sql", ".swift", ".zig", ".rb", ".php", ".cs",
]);

const JS_TS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function mapLanguageLabel(ext: string): string {
  if ([".ts", ".tsx", ".mts", ".cts"].includes(ext)) return "TS";
  if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "JS";
  if (ext === ".go") return "Go";
  if (ext === ".rs") return "Rust";
  if (ext === ".py" || ext === ".pyi") return "Python";
  if (ext === ".proto") return "Proto";
  if (ext === ".sql") return "SQL";
  if (ext === ".java") return "Java";
  if (ext === ".kt" || ext === ".kts") return "Kotlin";
  if (ext === ".scala") return "Scala";
  if ([".c", ".h", ".cpp", ".hpp", ".cc", ".cxx"].includes(ext)) return "C/C++";
  if (ext === ".swift") return "Swift";
  if (ext === ".zig") return "Zig";
  if (ext === ".rb") return "Ruby";
  if (ext === ".php") return "PHP";
  if (ext === ".cs") return "C#";
  return ext.slice(1).toUpperCase();
}
const WORKSPACE_CONTAINER_DIRS = ["extensions", "packages", "apps", "crates", "services", "libs"];
const TEST_FILE_RE = /(?:^|\/)(?:__tests__\/|tests\/|test\/|[^/]+(?:\.(?:test|spec)|_test)\.[^/.]+$|test_[^/]+\.py$)/i;

export interface FrozenProjectMapSnapshot {
  sessionId: string;
  root: string;
  initialHead?: string;
  mapText: string;
  tokenCount: number;
  computedMs: number;
  workspaces: string[];
  languages?: Array<{ name: string; count: number }>;
  adrDirs?: Array<{ dir: string; count: number }>;
  hubs: Array<{ path: string; inDegree: number }>;
  governingDocs: string[];
  projectLenses: Array<{ name: string; doc: string }>;
  workspaceLibsHint?: string;
  profileName?: string;
  guardrails: string[];
  runtimeSummary?: string;
  smallRepoFiles?: string[];
}

export interface BuildProjectMapOptions {
  sessionId?: string;
  budgetMs?: number;
  maxTokens?: number;
  homeDir?: string;
  configDir?: string;
  profile?: ProjectProfile;
  gitHeadOverride?: string;
  envPath?: string;
  skipGitDirty?: boolean;
}

/** Read current git HEAD commit SHA directly from `.git/HEAD` without spawning git (< 1ms). */
export function readGitHeadFast(projectRoot: string): string | undefined {
  const dirs = resolveGitDirFast(projectRoot);
  if (!dirs) return undefined;
  try {
    const headRaw = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim();
    if (!headRaw) return undefined;
    if (!headRaw.startsWith("ref:")) {
      return /^[0-9a-f]{7,40}$/i.test(headRaw) ? headRaw : undefined;
    }
    const refName = headRaw.slice(4).trim();
    const looseRef = join(dirs.commonDir, refName);
    if (existsSync(looseRef)) {
      const sha = readFileSync(looseRef, "utf8").trim();
      if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha;
    }
    const packedRefs = join(dirs.commonDir, "packed-refs");
    if (existsSync(packedRefs)) {
      let fd: number | undefined;
      try {
        fd = openSync(packedRefs, "r");
        const buf = Buffer.allocUnsafe(MAX_PACKED_REFS_BYTES);
        const bytes = readSync(fd, buf, 0, MAX_PACKED_REFS_BYTES, 0);
        const lines = buf.subarray(0, bytes).toString("utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const space = line.indexOf(" ");
          if (space > 0 && line.slice(space + 1).trim() === refName) {
            const sha = line.slice(0, space).trim();
            if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha;
          }
        }
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd); } catch {}
        }
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Matches `extensions/shell/codemode-lib.ts` `projectLibDir` formula exactly. */
export function resolveProjectLibDir(targetDir: string, homeDir = homedir()): string {
  const abs = resolve(targetDir);
  const rawSlug = basename(abs).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const slug = rawSlug || "project";
  const hash12 = createHash("sha256").update(abs).digest("hex").slice(0, 12);
  return join(homeDir, ".pi", "navigation", "projects", `${slug}-${hash12}`, "lib");
}

const WS_LIB_SCAN_DIRS = ["lib", "src/lib", "apply", "scripts"] as const;
const WS_LIB_EXTS = new Set([".mjs", ".ts", ".js"]);
const WS_LIB_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const WS_LIB_TEST_FILE_RE = /^(?:test[_.-]|spec[_.-])|\.(?:test|spec)\.[^.]+$/i;
const WS_LIB_CONFIG_FILE_RE =
  /^(?:eslint|prettier|vitest|jest|vite|webpack|rollup|babel|postcss|tailwind|tsconfig|jsconfig|next|nuxt|svelte|astro|playwright|cypress|drizzle|prisma|turbo|commitlint|lint-staged|nodemon|tsup|esbuild|biome)(?:\.config)?\.[^.]+$|\.config\.[^.]+$/i;
const WS_LIB_SECRET_RE = /(?:^|\/)(?:\.env(?:\.|$)|[^/]*(?:secret|credential|token|passwd|password|cookie|private[_.-]?key|id_rsa|id_ed25519)[^/]*)/i;
const WS_LIB_MAX_HEADER_BYTES = 8 * 1024;
const WS_LIB_MAX_FILE_BYTES = 512 * 1024;
const WS_LIB_BUDGET_MS = 8;

function resolveProjectToolsDirsFast(root: string, cwd: string, homeDir: string): string[] {
  const dirs: string[] = [];
  const addToolsDirFor = (keyPath: string, slugName?: string) => {
    const abs = resolve(keyPath);
    const rawSlug = (slugName || basename(abs)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const slug = rawSlug || "project";
    const hash12 = createHash("sha256").update(abs).digest("hex").slice(0, 12);
    const dir = join(homeDir, ".pi", "navigation", "projects", `${slug}-${hash12}`, "tools");
    if (!dirs.includes(dir)) dirs.push(dir);
  };
  // Match `extensions/shell/codemode-ws-libs.ts` git-common-dir hash without spawning git (<0.2ms).
  const gitDirs = resolveGitDirFast(root);
  if (gitDirs?.commonDir) {
    const canonCommon = canonicalProjectPath(gitDirs.commonDir);
    const repoName = basename(dirname(canonCommon)) || basename(root);
    addToolsDirFor(canonCommon, repoName);
  }
  for (const candidate of [canonicalProjectPath(root), resolve(root), canonicalProjectPath(cwd), resolve(cwd)]) {
    addToolsDirFor(candidate);
  }
  return dirs;
}

function extractFastExportedNames(source: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined) => {
    if (!name || !WS_LIB_IDENT_RE.test(name) || seen.has(name)) return;
    seen.add(name);
    names.push(name);
  };
  // Skip files with obvious unguarded CLI top-level side effects (matches ws.* import-safety intent).
  const hasShebang = source.startsWith("#!");
  const hasMainGuard = /\bimport\.meta\.url\b|\brequire\.main\b/.test(source);
  if (hasShebang && !hasMainGuard && /\bprocess\.(?:exit|argv)\b/.test(source)) return [];

  const declRe = /^[ \t]*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  for (const m of source.matchAll(declRe)) add(m[1]);

  const namedRe = /^[ \t]*export\s+(?!type\b)\{([^}]{1,400})\}/gm;
  for (const m of source.matchAll(namedRe)) {
    for (const part of (m[1] ?? "").split(",")) {
      const clean = part.replace(/^\s*type\s+/, "").trim();
      if (!clean || /^type\s+/.test(part.trim())) continue;
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clean);
      const exported = asMatch ? asMatch[2] : clean;
      if (exported && exported !== "default") add(exported);
    }
  }
  return names;
}

function readFastWsLibHeader(absPath: string): string | undefined {
  let fd: number | undefined;
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > WS_LIB_MAX_FILE_BYTES) return undefined;
    fd = openSync(absPath, "r");
    const len = Math.min(st.size, WS_LIB_MAX_HEADER_BYTES);
    const buf = Buffer.allocUnsafe(len);
    const readBytes = readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, readBytes).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/** Fast `<8ms` lightweight export header scan for Turn-1 `Project Map` `ws.*` discovery. */
export function discoverWorkspaceLibsHintFast(
  root: string,
  cwd: string,
  homeDir = homedir(),
  deadline = Date.now() + WS_LIB_BUDGET_MS,
): string | undefined {
  const scanDeadline = Math.min(deadline, Date.now() + WS_LIB_BUDGET_MS);
  const seenStems = new Set<string>();
  const found: Array<{ stem: string; exports: string[] }> = [];
  const maxModules = 6;

  const scanDir = (dirAbs: string, isSavedToolsDir: boolean) => {
    if (Date.now() >= scanDeadline || found.length >= maxModules + 4) return;
    if (!existsSync(dirAbs)) return;
    let entries: Dirent[];
    try { entries = readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let visited = 0;
    for (const ent of entries) {
      if (Date.now() >= scanDeadline || found.length >= maxModules + 4 || ++visited > 40) break;
      if (!ent.isFile() || ent.name.startsWith(".") || ent.name.endsWith(".d.ts")) continue;
      const ext = extname(ent.name).toLowerCase();
      if (!WS_LIB_EXTS.has(ext)) continue;
      if (!isSavedToolsDir && (WS_LIB_TEST_FILE_RE.test(ent.name) || WS_LIB_CONFIG_FILE_RE.test(ent.name))) continue;
      const stem = basename(ent.name, ext);
      if (!WS_LIB_IDENT_RE.test(stem) || seenStems.has(stem)) continue;
      if (WS_LIB_SECRET_RE.test(ent.name)) continue;
      const head = readFastWsLibHeader(join(dirAbs, ent.name));
      if (!head) continue;
      const exports = extractFastExportedNames(head);
      if (exports.length === 0) continue;
      seenStems.add(stem);
      found.push({ stem, exports });
    }
  };

  // Priority 1: saved project tools (`~/.pi/navigation/projects/<slug>-<hash>/tools/`)
  for (const toolsDir of resolveProjectToolsDirsFast(root, cwd, homeDir)) {
    scanDir(toolsDir, true);
  }
  // Priority 2: workspace library directories (`./lib/`, `./src/lib/`, `./apply/`, `./scripts/`)
  for (const relDir of WS_LIB_SCAN_DIRS) {
    scanDir(join(root, relDir), false);
  }

  if (found.length === 0) return undefined;
  const shown = found.slice(0, maxModules).map(item => {
    const expShown = item.exports.slice(0, 3);
    const expTail = item.exports.length > 3 ? ", …" : "";
    return `ws.${item.stem}(${expShown.join(", ")}${expTail})`;
  });
  const more = found.length > maxModules ? `, +${found.length - maxModules} more` : "";
  return `[Workspace libs: ${shown.join(", ")}${more}]`;
}

const MONOREPO_DEP_SUBDIRS = ["frontend", "web", "client", "backend", "server", "api"] as const;
const MONOREPO_CONTAINER_DIRS = ["packages", "apps", "extensions", "services", "libs"] as const;

/**
 * Check whether a git worktree already has installed dependencies either at the repo root
 * or inside monorepo workspace subdirectories (`frontend/node_modules`, `backend/.venv`,
 * `packages/*\/node_modules`, `apps/*\/node_modules`, etc.) to prevent false alarms.
 */
export function hasInstalledWorktreeDepsFast(root: string, workspaces: readonly string[] = []): boolean {
  if (existsSync(join(root, "node_modules"))) return true;
  if (
    existsSync(join(root, ".venv", "bin", "python"))
    || existsSync(join(root, ".venv", "bin", "python3"))
    || existsSync(join(root, "venv", "bin", "python"))
    || existsSync(join(root, "venv", "bin", "python3"))
  ) {
    return true;
  }
  for (const sub of MONOREPO_DEP_SUBDIRS) {
    if (existsSync(join(root, sub, "node_modules")) || existsSync(join(root, sub, ".venv")) || existsSync(join(root, sub, "venv"))) {
      return true;
    }
  }
  for (const ws of workspaces) {
    if (existsSync(join(root, ws, "node_modules")) || existsSync(join(root, ws, ".venv"))) {
      return true;
    }
  }
  for (const container of MONOREPO_CONTAINER_DIRS) {
    const dirAbs = join(root, container);
    if (!existsSync(dirAbs)) continue;
    try {
      const ents = readdirSync(dirAbs, { withFileTypes: true });
      let checked = 0;
      for (const ent of ents) {
        if (++checked > 64) break;
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        if (existsSync(join(dirAbs, ent.name, "node_modules")) || existsSync(join(dirAbs, ent.name, ".venv"))) {
          return true;
        }
      }
    } catch {}
  }
  return false;
}

function listProjectLenses(root: string, cwd: string, homeDir: string, deadline: number): Array<{ name: string; doc: string }> {
  const dirs = [...new Set([
    resolveProjectLibDir(root, homeDir),
    resolveProjectLibDir(canonicalProjectPath(root), homeDir),
    resolveProjectLibDir(cwd, homeDir),
    resolveProjectLibDir(canonicalProjectPath(cwd), homeDir),
  ])];
  const seen = new Map<string, string>();
  for (const dir of dirs) {
    if (Date.now() >= deadline) break;
    if (!existsSync(dir)) continue;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    let visited = 0;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (Date.now() >= deadline || ++visited > MAX_WORKSPACE_DIR_ENTRIES) break;
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const full = join(dir, entry.name);
      try {
        const st = statSync(full);
        if (!st.isFile() || st.size > MAX_LENS_FILE_BYTES) continue;
        const parsed = JSON.parse(readFileSync(full, "utf8"));
        if (parsed && typeof parsed.name === "string" && typeof parsed.source === "string" && !seen.has(parsed.name)) {
          const doc = String(parsed.doc ?? "").replace(/\s+/g, " ").trim().slice(0, 64);
          seen.set(parsed.name, doc);
        }
      } catch {
        // Ignore corrupt lens files.
      }
    }
  }
  return [...seen.entries()].map(([name, doc]) => ({ name, doc })).slice(0, 12);
}

function discoverWorkspaces(root: string, deadline: number): string[] {
  const found = new Set<string>();
  const pkgPath = join(root, "package.json");
  if (Date.now() < deadline && existsSync(pkgPath)) {
    try {
      const pkgStat = statSync(pkgPath);
      if (pkgStat.isFile() && pkgStat.size <= MAX_PKG_JSON_BYTES) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const patterns: string[] = Array.isArray(pkg?.workspaces)
          ? pkg.workspaces
          : Array.isArray(pkg?.workspaces?.packages)
            ? pkg.workspaces.packages
            : [];
        for (const rawPattern of patterns) {
          if (Date.now() >= deadline) break;
          const pat = String(rawPattern ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
          if (!pat || pat.startsWith("!")) continue;
          if (pat.endsWith("/*")) {
            const parentRel = pat.slice(0, -2);
            const parentAbs = join(root, parentRel);
            if (!existsSync(parentAbs)) continue;
            try {
              let visited = 0;
              for (const ent of readdirSync(parentAbs, { withFileTypes: true })) {
                if (Date.now() >= deadline || ++visited > MAX_WORKSPACE_DIR_ENTRIES) break;
                if (!ent.isDirectory() || ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
                const childRel = `${parentRel}/${ent.name}`;
                if (PACKAGE_ROOT_MARKERS.some(m => existsSync(join(root, childRel, m)))) {
                  found.add(childRel);
                }
              }
            } catch {}
          } else if (existsSync(join(root, pat))) {
            found.add(pat);
          }
        }
      }
    } catch {}
  }

  for (const container of WORKSPACE_CONTAINER_DIRS) {
    if (Date.now() >= deadline) break;
    const containerAbs = join(root, container);
    if (!existsSync(containerAbs)) continue;
    try {
      let visited = 0;
      for (const ent of readdirSync(containerAbs, { withFileTypes: true })) {
        if (Date.now() >= deadline || ++visited > MAX_WORKSPACE_DIR_ENTRIES) break;
        if (!ent.isDirectory() || ent.name.startsWith(".") || SKIP_DIRS.has(ent.name)) continue;
        const childRel = `${container}/${ent.name}`;
        if (PACKAGE_ROOT_MARKERS.some(m => existsSync(join(root, childRel, m))) || existsSync(join(root, childRel, "index.ts"))) {
          found.add(childRel);
        }
      }
    } catch {}
  }

  return [...found].sort().slice(0, 12);
}

function readSixWordFrontmatterTag(absPath: string): string | undefined {
  const head = readHeaderSlice(absPath).slice(0, 1024);
  if (!head.startsWith("---")) return undefined;
  const end = head.indexOf("\n---", 3);
  if (end < 0) return undefined;
  const fm = head.slice(3, end);
  const match = /^\s*(?:owns|purpose|description)\s*:\s*["']?([^"'\r\n]+)["']?/mi.exec(fm);
  if (!match?.[1]) return undefined;
  const words = match[1].trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
  if (words.length === 0) return undefined;
  return words.slice(0, 6).join(" ");
}

function discoverGoverningDocs(root: string, deadline: number): { docs: string[]; adrDirs: Array<{ dir: string; count: number }> } {
  const docs: string[] = [];
  const adrDirs: Array<{ dir: string; count: number }> = [];
  const addIfExists = (rel: string, withTag = false) => {
    const norm = rel.replace(/\\/g, "/");
    const abs = join(root, rel);
    if (!existsSync(abs)) return;
    if (docs.some(d => d === norm || d.startsWith(`${norm} (`))) return;
    const tag = withTag ? readSixWordFrontmatterTag(abs) : undefined;
    docs.push(tag ? `${norm} (${tag})` : norm);
  };

  for (const top of ["AGENTS.md", "README.md", "CONTRIBUTING.md", "docs/README.md"]) {
    addIfExists(top, true);
  }

  for (const adrDir of ["docs/decisions", "docs/adr", "docs/adrs"]) {
    if (Date.now() >= deadline) break;
    const abs = join(root, adrDir);
    if (!existsSync(abs)) continue;
    try {
      const files = readdirSync(abs, { withFileTypes: true })
        .slice(0, MAX_WORKSPACE_DIR_ENTRIES)
        .filter(e => e.isFile() && /\.mdx?$/i.test(e.name) && e.name.toLowerCase() !== "readme.md")
        .map(e => `${adrDir}/${e.name}`)
        .sort();
      if (files.length > 0) {
        adrDirs.push({ dir: `${adrDir}/`, count: files.length });
      }
      for (const f of files.slice(0, 4)) {
        if (Date.now() >= deadline) break;
        addIfExists(f, false);
      }
    } catch {}
  }

  const goalsDir = join(root, ".pi", "goals");
  if (Date.now() < deadline && existsSync(goalsDir)) {
    try {
      const entries = readdirSync(goalsDir, { withFileTypes: true })
        .slice(0, MAX_WORKSPACE_DIR_ENTRIES)
        .filter(e => e.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries.slice(0, 4)) {
        if (Date.now() >= deadline) break;
        addIfExists(join(".pi", "goals", ent.name, "goal.md"), false);
      }
    } catch {}
  }
  return { docs: docs.slice(0, 10), adrDirs };
}

function readHeaderSlice(absPath: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(absPath, "r");
    const buf = Buffer.allocUnsafe(HEADER_PROBE_BYTES);
    const bytes = readSync(fd, buf, 0, HEADER_PROBE_BYTES, 0);
    return buf.subarray(0, bytes).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function resolveRelativeTarget(fromRel: string, spec: string, knownFiles: Set<string>): string | undefined {
  const cleaned = spec.split(/[?#]/, 1)[0] ?? "";
  if (!cleaned.startsWith(".")) return undefined;
  const baseDir = dirname(fromRel);
  const rawJoined = join(baseDir, cleaned).replace(/\\/g, "/").replace(/^\.\//, "");
  if (knownFiles.has(rawJoined)) return rawJoined;

  const noExt = rawJoined.replace(/\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i, "");
  const tryExts = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".go"];
  for (const ext of tryExts) {
    if (knownFiles.has(`${noExt}${ext}`)) return `${noExt}${ext}`;
  }
  for (const ext of [".ts", ".tsx", ".js", ".mjs", ".py", ".rs"]) {
    const idx = ext === ".py" ? `${rawJoined}/__init__.py` : ext === ".rs" ? `${rawJoined}/mod.rs` : `${rawJoined}/index${ext}`;
    if (knownFiles.has(idx)) return idx;
  }
  return undefined;
}

function discoverTopHubs(root: string, deadline: number): {
  codeFileCount: number;
  hubs: Array<{ path: string; inDegree: number }>;
  languages: Array<{ name: string; count: number }>;
} {
  const codeFiles: string[] = [];
  const langCounts = new Map<string, number>();
  const queue: string[] = [root];

  // Breadth-first scan keeps top-level / shallower core modules prioritized under tight deadlines.
  while (queue.length > 0 && codeFiles.length < MAX_SCANNED_CODE_FILES) {
    if (Date.now() >= deadline) break;
    const dir = queue.shift()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    let visited = 0;
    for (const entry of entries) {
      if (Date.now() >= deadline || ++visited > MAX_WORKSPACE_DIR_ENTRIES) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") && entry.name !== ".agents") continue;
        if (!SKIP_DIRS.has(entry.name)) queue.push(join(dir, entry.name));
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (CODE_EXTS.has(ext)) {
          const rel = relative(root, join(dir, entry.name)).replace(/\\/g, "/");
          codeFiles.push(rel);
          const langLabel = mapLanguageLabel(ext);
          langCounts.set(langLabel, (langCounts.get(langLabel) ?? 0) + 1);
          if (codeFiles.length >= MAX_SCANNED_CODE_FILES) break;
        }
      }
    }
  }

  const languages = [...langCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([name, count]) => ({ name, count }));

  if (codeFiles.length === 0) return { codeFileCount: 0, hubs: [], languages };
  const knownFiles = new Set(codeFiles);
  const inDegree = new Map<string, number>();
  const jsImportRe = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'](\.[^"'\r\n]+)["']/g;
  const pyImportRe = /^\s*from\s+(\.[A-Za-z0-9_.]*)\s+import\b/gm;

  for (const rel of codeFiles) {
    if (Date.now() >= deadline) break;
    const header = readHeaderSlice(join(root, rel));
    if (!header) continue;
    const ext = extname(rel).toLowerCase();
    const counted = new Set<string>();

    if (JS_TS_EXTS.has(ext)) {
      jsImportRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = jsImportRe.exec(header)) !== null) {
        const spec = m[1];
        if (!spec) continue;
        const target = resolveRelativeTarget(rel, spec, knownFiles);
        if (target && target !== rel && !counted.has(target) && !TEST_FILE_RE.test(target)) {
          counted.add(target);
          inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
        }
      }
    } else if (ext === ".py") {
      pyImportRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pyImportRe.exec(header)) !== null) {
        const raw = m[1];
        if (!raw) continue;
        const dots = raw.match(/^\.+/)?.[0].length ?? 1;
        const rest = raw.slice(dots).replace(/\./g, "/");
        const prefix = dots === 1 ? "./" : "../".repeat(dots - 1);
        const target = resolveRelativeTarget(rel, `${prefix}${rest}`, knownFiles);
        if (target && target !== rel && !counted.has(target) && !TEST_FILE_RE.test(target)) {
          counted.add(target);
          inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
        }
      }
    }
  }

  const hubs = [...inDegree.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([path, deg]) => ({ path, inDegree: deg }));

  return { codeFileCount: codeFiles.length, hubs, languages };
}

function listSmallRepoFilesFast(root: string, deadline: number, maxFiles = 15): string[] | undefined {
  const files: string[] = [];
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }];
  while (stack.length > 0) {
    if (Date.now() > deadline) return undefined;
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || SKIP_DIRS.has(ent.name)) continue;
      const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        stack.push({ abs: join(cur.abs, ent.name), rel });
      } else if (ent.isFile()) {
        files.push(rel);
        if (files.length > maxFiles) return undefined;
      }
    }
  }
  if (files.length === 0) return undefined;
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

function formatBoundedProjectMap(input: {
  rootName: string;
  workspaces: string[];
  languages: Array<{ name: string; count: number }>;
  adrDirs: Array<{ dir: string; count: number }>;
  hubs: Array<{ path: string; inDegree: number }>;
  governingDocs: string[];
  projectLenses: Array<{ name: string; doc: string }>;
  workspaceLibsHint?: string;
  profileName?: string;
  guardrails: string[];
  runtimeSummary?: string;
  smallRepoFiles?: string[];
  maxTokens: number;
}): { text: string; tokenCount: number } {
  let workspaces = [...input.workspaces];
  let languages = [...input.languages];
  let adrDirs = [...input.adrDirs];
  let hubs = [...input.hubs];
  let docs = [...input.governingDocs];
  let lenses = [...input.projectLenses];
  let workspaceLibsHint = input.workspaceLibsHint;
  let guardrails = [...input.guardrails];

  const render = () => {
    const lines: string[] = [
      `## Project Map (frozen Turn-1: ${input.rootName}${input.profileName ? ` | profile: ${input.profileName}` : ""})`,
    ];
    if (input.runtimeSummary) {
      lines.push(`- Runtime: ${input.runtimeSummary}`);
    }
    if (input.smallRepoFiles && input.smallRepoFiles.length > 0) {
      lines.push(`- Files (${input.smallRepoFiles.length}): ${input.smallRepoFiles.join(", ")}`);
    }
    if (languages.length > 0) {
      lines.push(`- Languages: ${languages.map(l => `${l.name}: ${l.count}`).join(", ")}`);
    }
    if (workspaces.length > 0) lines.push(`- Workspaces: ${workspaces.join(", ")}`);
    if (hubs.length > 0) lines.push(`- Top hubs: ${hubs.map(h => `${h.path} (${h.inDegree})`).join(", ")}`);
    if (adrDirs.length > 0) {
      lines.push(`- ADRs: ${adrDirs.map(a => `${a.dir} (${a.count} ADRs) -> docs_search`).join(", ")}`);
    }
    if (docs.length > 0) lines.push(`- Governing docs: ${docs.join(", ")}`);
    if (workspaceLibsHint) lines.push(`- ${workspaceLibsHint}`);
    if (lenses.length > 0) {
      lines.push(`- Project lib.* lenses: ${lenses.map(l => (l.doc ? `${l.name} (${l.doc})` : l.name)).join(", ")}`);
    }
    if (guardrails.length > 0) {
      lines.push(`- Guardrails: ${guardrails.join(" | ")}`);
    }
    return lines.join("\n");
  };

  let text = render();
  let tokens = estimateMapTokens(text);

  // Progressively trim least-critical items if above the strict <= maxTokens ceiling.
  while (tokens > input.maxTokens) {
    if (guardrails.length > 1) { guardrails.pop(); }
    else if (lenses.length > 2) { lenses.pop(); }
    else if (docs.length > 3) { docs.pop(); }
    else if (workspaces.length > 4) { workspaces.pop(); }
    else if (hubs.length > 3) { hubs.pop(); }
    else if (languages.length > 3) { languages.pop(); }
    else if (guardrails.length > 0) { guardrails.pop(); }
    else if (lenses.length > 0) { lenses.pop(); }
    else if (workspaceLibsHint) { workspaceLibsHint = undefined; }
    else break;
    text = render();
    tokens = estimateMapTokens(text);
  }
  if (tokens > input.maxTokens) {
    const maxChars = Math.max(64, Math.floor((input.maxTokens - 4) * 3.5));
    text = `${text.slice(0, maxChars).trimEnd()}…`;
    tokens = estimateMapTokens(text);
  }

  return { text, tokenCount: tokens };
}

/** Build a compact <= 450-token Turn-1 Project Map within `< 80ms`, skipping unsafe or empty dirs. */
export function buildProjectMap(cwd: string, options: BuildProjectMapOptions = {}): FrozenProjectMapSnapshot | undefined {
  const started = performance.now();
  const homeDir = options.homeDir ?? homedir();
  const maxTokens = Math.max(64, Math.min(FROZEN_MAP_MAX_TOKENS, options.maxTokens ?? FROZEN_MAP_MAX_TOKENS));
  const budgetMs = Math.max(10, Math.min(80, options.budgetMs ?? FROZEN_MAP_DEFAULT_BUDGET_MS));
  const deadline = Date.now() + budgetMs;

  if (!cwd || !existsSync(cwd)) return undefined;
  const rootInfo = detectProjectRoot(cwd, homeDir);
  if (isUnsafePreparationRoot(rootInfo.root, homeDir)) return undefined;
  // Require at least a medium/high project marker (.git, package.json, Cargo.toml, pyproject.toml, etc.).
  if (rootInfo.confidence === "low") return undefined;

  const root = rootInfo.root;
  const profile = options.profile ?? resolveProjectProfile(cwd, { configDir: options.configDir, homeDir });
  const workspaces = discoverWorkspaces(root, deadline);
  const { docs: governingDocs, adrDirs } = discoverGoverningDocs(root, deadline);
  const projectLenses = listProjectLenses(root, cwd, homeDir, deadline);
  const workspaceLibsHint = discoverWorkspaceLibsHintFast(root, cwd, homeDir, deadline);
  const { codeFileCount, hubs, languages } = discoverTopHubs(root, deadline);
  const smallRepoFiles = listSmallRepoFilesFast(root, deadline, 15);
  const guardrails = profile.source === "user" ? profile.guardrails : [];

  // Skip empty/stub non-project directories with no real structure, docs, code, lenses, or guardrails.
  if (
    workspaces.length === 0
    && hubs.length === 0
    && governingDocs.length === 0
    && projectLenses.length === 0
    && !workspaceLibsHint
    && guardrails.length === 0
    && codeFileCount === 0
    && (!smallRepoFiles || smallRepoFiles.length === 0)
  ) {
    return undefined;
  }

  const initialHead = options.gitHeadOverride ?? readGitHeadFast(root);
  const gitInfo = readGitBranchFast(root);
  const dirtyCount = gitInfo && !options.skipGitDirty ? countGitDirtyFast(root) : undefined;
  const branchPart = gitInfo
    ? (dirtyCount !== undefined ? `${gitInfo.branch} (${dirtyCount} dirty)` : gitInfo.branch)
    : undefined;
  const pm = detectPackageManagerFast(root);
  const pmDisplay = pm !== "none" ? formatPackageManagerPulseDisplay(pm, options.envPath) : undefined;
  const testScript = compactTestScriptDisplay(root, root);
  const py = detectPythonEnvFast(root);
  const worktreeNodeModulesMissing = Boolean(
    gitInfo?.isWorktree
    && existsSync(join(root, "package.json"))
    && !hasInstalledWorktreeDepsFast(root, workspaces),
  );
  const runtimeParts: string[] = [];
  if (branchPart) runtimeParts.push(branchPart);
  if (pmDisplay) runtimeParts.push(pmDisplay);
  if (testScript && testScript !== "none") runtimeParts.push(`test: ${JSON.stringify(testScript)}`);
  if (py !== "system" || languages.some(l => l.name === "Python") || pm === "uv" || pm === "poetry" || pm === "python" || runtimeParts.length > 0) {
    runtimeParts.push(`py: ${py}`);
  }
  if (worktreeNodeModulesMissing) runtimeParts.push("worktree node_modules: missing");
  const runtimeSummary = runtimeParts.length > 0 ? runtimeParts.join(" · ") : undefined;
  const formatted = formatBoundedProjectMap({
    rootName: basename(root) || root,
    workspaces,
    languages,
    adrDirs,
    hubs,
    governingDocs,
    projectLenses,
    workspaceLibsHint,
    profileName: profile.source === "user" ? profile.name : undefined,
    guardrails,
    runtimeSummary,
    smallRepoFiles,
    maxTokens,
  });

  return {
    sessionId: options.sessionId ?? "default",
    root,
    initialHead,
    mapText: formatted.text,
    tokenCount: formatted.tokenCount,
    computedMs: Math.round((performance.now() - started) * 10) / 10,
    workspaces,
    ...(languages.length > 0 ? { languages } : {}),
    ...(adrDirs.length > 0 ? { adrDirs } : {}),
    hubs,
    governingDocs,
    projectLenses,
    ...(workspaceLibsHint ? { workspaceLibsHint } : {}),
    profileName: profile.source === "user" ? profile.name : undefined,
    guardrails,
    ...(runtimeSummary ? { runtimeSummary } : {}),
    ...(smallRepoFiles ? { smallRepoFiles } : {}),
  };
}

interface FrozenSessionEntry {
  snapshot: FrozenProjectMapSnapshot | null;
  lastReportedHead?: string;
}

/** Per-session epoch cache keeping Turn-1 Project Map 100% byte-identical across turns. */
export class FrozenProjectMapManager {
  private readonly sessions = new Map<string, FrozenSessionEntry>();

  getOrFreeze(
    sessionId: string,
    cwd: string,
    options: Omit<BuildProjectMapOptions, "sessionId"> = {},
  ): { frozenText?: string; headNotice?: string; snapshot?: FrozenProjectMapSnapshot } {
    const key = String(sessionId || "default");
    const existing = this.sessions.get(key);
    if (existing) {
      if (!existing.snapshot) return {};
      const currentHead = options.gitHeadOverride ?? readGitHeadFast(existing.snapshot.root);
      let headNotice: string | undefined;
      if (currentHead && existing.lastReportedHead && currentHead !== existing.lastReportedHead) {
        const prevShort = existing.lastReportedHead.slice(0, 8);
        const currShort = currentHead.slice(0, 8);
        existing.lastReportedHead = currentHead;
        headNotice = `[project-map] git HEAD moved ${prevShort} -> ${currShort}; Turn-1 project map remains frozen for prompt cache stability.`;
      } else if (currentHead && !existing.lastReportedHead) {
        existing.lastReportedHead = currentHead;
      }
      return {
        frozenText: existing.snapshot.mapText,
        ...(headNotice ? { headNotice } : {}),
        snapshot: existing.snapshot,
      };
    }

    const snapshot = buildProjectMap(cwd, { ...options, sessionId: key });
    this.sessions.set(key, {
      snapshot: snapshot ?? null,
      lastReportedHead: snapshot?.initialHead,
    });
    if (!snapshot) return {};
    return { frozenText: snapshot.mapText, snapshot };
  }

  resetSession(sessionId?: string): void {
    if (!sessionId) {
      this.sessions.clear();
      return;
    }
    this.sessions.delete(String(sessionId));
  }

  clearAll(): void {
    this.sessions.clear();
  }
}

export const frozenProjectMapManager = new FrozenProjectMapManager();

// ============================================================================
// Phase-0 `[Repo Pulse]` Card (`<15ms` pure FS, once per session+cwd, neutral facts)
// ============================================================================

export interface RepoPulseInfo {
  root: string;
  branch: string;
  dirtyCount?: number;
  pm: string;
  testScript: string;
  py: string;
  hasAgentsMd: boolean;
  worktreeNodeModulesMissing: boolean;
  text: string;
}

const MAX_PULSE_SESSIONS = 256;
const shownRepoPulseKeys = new Set<string>();
const shownSubtreePulseKeys = new Set<string>();

function readGitBranchFast(projectRoot: string): { branch: string; isWorktree: boolean } | undefined {
  const dirs = resolveGitDirFast(projectRoot);
  if (!dirs) return undefined;
  const isWorktree = resolve(dirs.gitDir) !== resolve(dirs.commonDir);
  try {
    const headRaw = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim();
    if (!headRaw) return { branch: "HEAD", isWorktree };
    if (headRaw.startsWith("ref:")) {
      const refName = headRaw.slice(4).trim();
      const branch = refName.startsWith("refs/heads/") ? refName.slice("refs/heads/".length) : refName;
      return { branch: branch || "HEAD", isWorktree };
    }
    return { branch: `detached@${headRaw.slice(0, 8)}`, isWorktree };
  } catch {
    return { branch: "HEAD", isWorktree };
  }
}

function countGitDirtyFast(projectRoot: string): number | undefined {
  try {
    const stdout = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 40,
      maxBuffer: 256 * 1024,
    });
    if (!stdout.trim()) return 0;
    return stdout.split(/\r?\n/).filter(line => line.length >= 3).length;
  } catch {
    return undefined;
  }
}

function detectPackageManagerFast(root: string): string {
  const hasJsTestScript = (() => {
    const pkgPath = join(root, "package.json");
    if (!existsSync(pkgPath)) return false;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const s = pkg?.scripts ?? {};
      return Boolean(s.test || s["test:run"] || s["test:unit"]);
    } catch {
      return false;
    }
  })();
  const hasPythonProject = existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "backend", "pyproject.toml"));
  const hasUvLock = existsSync(join(root, "uv.lock")) || existsSync(join(root, "backend", "uv.lock"));
  if (!hasJsTestScript && hasPythonProject) {
    if (hasUvLock) return "uv";
    if (existsSync(join(root, "poetry.lock")) || existsSync(join(root, "backend", "poetry.lock"))) return "poetry";
    return "python";
  }
  if (existsSync(join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"))) return "bun";
  if (existsSync(join(root, "yarn.lock"))) return "yarn";
  if (existsSync(join(root, "package-lock.json"))) return "npm";
  if (existsSync(join(root, "uv.lock"))) return "uv";
  if (existsSync(join(root, "poetry.lock"))) return "poetry";
  if (existsSync(join(root, "Cargo.toml"))) return "cargo";
  if (existsSync(join(root, "go.mod"))) return "go";
  if (existsSync(join(root, "package.json"))) return "npm";
  if (existsSync(join(root, "pyproject.toml"))) return "python";
  return "none";
}

const JS_PACKAGE_MANAGERS = new Set(["yarn", "pnpm", "bun", "npm"]);
const CHECKABLE_PACKAGE_MANAGERS = new Set(["yarn", "pnpm", "bun", "npm", "uv", "poetry", "cargo", "go"]);

/** Pure-FS (<0.5ms) PATH lookup checking whether a package-manager binary is executable on PATH. */
export function isBinaryOnPathFast(binaryName: string, envPath: string | undefined = process.env.PATH): boolean {
  if (!binaryName || !envPath) return false;
  const dirs = envPath.split(delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? ["", ".cmd", ".exe", ".bat"] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, `${binaryName}${ext}`);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

function formatPackageManagerPulseDisplay(pm: string, envPath?: string): string {
  if (!CHECKABLE_PACKAGE_MANAGERS.has(pm)) return pm;
  if (isBinaryOnPathFast(pm, envPath)) return pm;
  if (JS_PACKAGE_MANAGERS.has(pm)) {
    return `${pm} (not on PATH -> use ./node_modules/.bin/<runner> or npx)`;
  }
  return `${pm} (not on PATH)`;
}

function detectPythonEnvFast(root: string): string {
  if (existsSync(join(root, ".venv", "bin", "python")) || existsSync(join(root, ".venv", "bin", "python3"))) return ".venv";
  if (existsSync(join(root, "venv", "bin", "python")) || existsSync(join(root, "venv", "bin", "python3"))) return "venv";
  return "system";
}

function compactTestScriptDisplay(root: string, scopeDir: string): string {
  const pkgRoot = existsSync(join(scopeDir, "package.json")) ? scopeDir : root;
  const resolved = resolvePackageTestRunner(pkgRoot, { workspaceRoot: root });
  const raw = resolved.scriptText
    ? resolved.scriptText
    : resolved.source === "ecosystem_fallback" && !existsSync(join(pkgRoot, "package.json")) && resolved.runner === "node:test"
      ? "none"
      : resolved.command;
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean || clean === "none") {
    // Detect stdlib Python `unittest` (`tests/test_*.py` or root `test_*.py`) when `pytest` is absent
    const hasPytestConfig = existsSync(join(root, "pytest.ini"))
      || existsSync(join(root, "conftest.py"))
      || existsSync(join(root, "tests", "conftest.py"))
      || (() => {
        try {
          const p = join(root, "pyproject.toml");
          return existsSync(p) && /\[tool\.pytest\b|pytest/i.test(readFileSync(p, "utf8"));
        } catch {
          return false;
        }
      })();
    if (!hasPytestConfig) {
      try {
        const testsDir = join(root, "tests");
        if (existsSync(testsDir) && statSync(testsDir).isDirectory()) {
          const ents = readdirSync(testsDir);
          if (ents.some(name => /^test_.*\.py$/i.test(name))) {
            return "python3 -m unittest discover -s tests";
          }
        }
        const rootEnts = readdirSync(root);
        if (rootEnts.some(name => /^test_.*\.py$/i.test(name))) {
          return "python3 -m unittest discover";
        }
      } catch {}
    }
    return "none";
  }
  return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
}

const PULSE_SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target", ".next", ".nuxt", "coverage", ".cache", "vendor",
]);
const PULSE_CODE_EXT_LANG: Record<string, string> = {
  ".py": "py", ".ts": "ts", ".tsx": "tsx", ".js": "js", ".jsx": "jsx", ".mjs": "js", ".cjs": "js",
  ".rs": "rs", ".go": "go", ".rb": "rb", ".java": "java", ".kt": "kt", ".swift": "swift", ".c": "c", ".cpp": "cpp",
};

function findNestedAgentsMdFast(root: string): string[] {
  const found: string[] = [];
  const scan = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 2 || found.length >= 3) return;
    let ents: Dirent[];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (found.length >= 3) break;
      if (ent.isDirectory()) {
        if (PULSE_SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        const sub = join(dir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (existsSync(join(sub, "AGENTS.md"))) {
          found.push(`${rel}/AGENTS.md`);
        } else if (existsSync(join(sub, "AGENTS.override.md"))) {
          found.push(`${rel}/AGENTS.override.md`);
        } else if (depth < 2) {
          scan(sub, rel, depth + 1);
        }
      }
    }
  };
  scan(root, "", 0);
  return found;
}

function computeSmallRepoScaleFast(root: string): string | undefined {
  const MAX_SMALL_FILES = 30;
  const files: Array<{ abs: string; lang: string }> = [];
  let exceeded = false;
  const walk = (dir: string, depth: number) => {
    if (exceeded || depth > 5) return;
    let ents: Dirent[];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (exceeded) return;
      if (ent.isDirectory()) {
        if (PULSE_SKIP_DIRS.has(ent.name) || ent.name.startsWith(".")) continue;
        walk(join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const dot = ent.name.lastIndexOf(".");
        if (dot <= 0) continue;
        const ext = ent.name.slice(dot).toLowerCase();
        const lang = PULSE_CODE_EXT_LANG[ext];
        if (!lang) continue;
        files.push({ abs: join(dir, ent.name), lang });
        if (files.length > MAX_SMALL_FILES) { exceeded = true; return; }
      }
    }
  };
  walk(root, 0);
  if (exceeded || files.length === 0) return undefined;
  const byLang = new Map<string, number>();
  let totalLines = 0;
  for (const f of files) {
    byLang.set(f.lang, (byLang.get(f.lang) ?? 0) + 1);
    try {
      const st = statSync(f.abs);
      if (st.size > 200_000) continue;
      const txt = readFileSync(f.abs, "utf8");
      if (txt.length === 0) continue;
      let nl = 0;
      for (let i = 0; i < txt.length; i++) if (txt.charCodeAt(i) === 10) nl++;
      totalLines += txt.charCodeAt(txt.length - 1) === 10 ? nl : nl + 1;
    } catch {}
  }
  const langSummary = [...byLang.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([lang, cnt]) => `${cnt} ${lang}`)
    .join(", ");
  return `${langSummary} · ${totalLines}L`;
}

/** Build a compact <=2-line neutral factual `[Repo Pulse]` header (`<15ms` pure FS). */
export function buildRepoPulseCard(
  cwd: string,
  options: { scopeDir?: string; homeDir?: string; skipGitDirty?: boolean; envPath?: string } = {},
): RepoPulseInfo | undefined {
  if (!cwd || !existsSync(cwd)) return undefined;
  const homeDir = options.homeDir ?? homedir();
  const rootInfo = detectProjectRoot(cwd, homeDir);
  if (isUnsafePreparationRoot(rootInfo.root, homeDir)) return undefined;
  if (rootInfo.confidence === "low") return undefined;

  const root = (() => {
    try { return realpathSync(rootInfo.root); } catch { return resolve(rootInfo.root); }
  })();
  const scopeDir = options.scopeDir && existsSync(options.scopeDir) ? options.scopeDir : root;
  const gitInfo = readGitBranchFast(root);
  const dirtyCount = gitInfo && !options.skipGitDirty ? countGitDirtyFast(root) : undefined;
  const branch = gitInfo ? gitInfo.branch : "no-git";
  const branchPart = gitInfo && dirtyCount !== undefined ? `${branch} (${dirtyCount} dirty)` : branch;
  const pm = detectPackageManagerFast(root);
  const pmDisplay = formatPackageManagerPulseDisplay(pm, options.envPath);
  const testScript = compactTestScriptDisplay(root, scopeDir);
  const py = detectPythonEnvFast(root);
  const hasRootAgentsMd = existsSync(join(root, "AGENTS.md")) || existsSync(join(root, "AGENTS.override.md"));
  const nestedAgentsMd = hasRootAgentsMd ? [] : findNestedAgentsMdFast(root);
  const hasAgentsMd = hasRootAgentsMd || nestedAgentsMd.length > 0;
  const agentsMdDisplay = hasRootAgentsMd
    ? "yes"
    : (nestedAgentsMd.length > 0 ? nestedAgentsMd.slice(0, 2).join(", ") : "no");
  const smallRepoScale = computeSmallRepoScaleFast(root);
  const worktreeNodeModulesMissing = Boolean(
    gitInfo?.isWorktree
    && existsSync(join(root, "package.json"))
    && !hasInstalledWorktreeDepsFast(root),
  );

  const parts = [
    `Repo Pulse`,
    branchPart,
    ...(smallRepoScale ? [smallRepoScale] : []),
    pmDisplay,
    `test: ${JSON.stringify(testScript)}`,
    `py: ${py}`,
    `AGENTS.md: ${agentsMdDisplay}`,
    ...(worktreeNodeModulesMissing ? ["worktree node_modules: missing"] : []),
  ];
  const text = `[${parts.join(" · ")}]`;
  return {
    root,
    branch,
    ...(dirtyCount !== undefined ? { dirtyCount } : {}),
    pm,
    testScript,
    py,
    hasAgentsMd,
    worktreeNodeModulesMissing,
    text,
  };
}

/** Return the `[Repo Pulse]` card at most once per `(sessionId, canonicalRoot)`. */
export function peekRepoPulseForSession(
  sessionId: string,
  cwd: string,
  options: { scopeDir?: string; homeDir?: string } = {},
): { key: string; info: RepoPulseInfo } | undefined {
  if (!cwd || !existsSync(cwd)) return undefined;
  const homeDir = options.homeDir ?? homedir();
  const rootInfo = detectProjectRoot(cwd, homeDir);
  if (isUnsafePreparationRoot(rootInfo.root, homeDir) || rootInfo.confidence === "low") return undefined;
  const canonRoot = (() => {
    try { return realpathSync(rootInfo.root); } catch { return resolve(rootInfo.root); }
  })();
  const key = `${String(sessionId || "default")}\0${canonRoot}`;
  if (shownRepoPulseKeys.has(key)) return undefined;
  const info = buildRepoPulseCard(cwd, options);
  if (!info) return undefined;
  return { key, info };
}

export function markRepoPulseShown(key: string): void {
  if (shownRepoPulseKeys.size >= MAX_PULSE_SESSIONS && !shownRepoPulseKeys.has(key)) {
    const oldest = shownRepoPulseKeys.values().next().value;
    if (oldest !== undefined) shownRepoPulseKeys.delete(oldest);
  }
  shownRepoPulseKeys.add(key);
}

export function resetRepoPulseState(sessionId?: string): void {
  if (!sessionId) {
    shownRepoPulseKeys.clear();
    shownSubtreePulseKeys.clear();
    return;
  }
  const prefix = `${String(sessionId)}\0`;
  for (const key of [...shownRepoPulseKeys]) {
    if (key.startsWith(prefix)) shownRepoPulseKeys.delete(key);
  }
  for (const key of [...shownSubtreePulseKeys]) {
    if (key.startsWith(prefix)) shownSubtreePulseKeys.delete(key);
  }
}

// ============================================================================
// Opus M3: Subtree-Aware Verify Recipes (`[Subtree Pulse · frontend · vitest projects: ...]`)
// ============================================================================

const VITEST_CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vitest.workspace.ts",
  "vitest.workspace.mts",
  "vitest.workspace.js",
  "vitest.workspace.mjs",
  "vitest.workspace.json",
];

export function extractVitestProjectNames(configText: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const addName = (raw: string) => {
    const clean = raw.trim();
    if (clean && clean.length <= 48 && !seen.has(clean)) {
      seen.add(clean);
      names.push(clean);
    }
  };
  // Match `projects: [ ... ]` or `workspace` array in Vitest config (skipping line comments)
  const stripped = configText
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
  const projIdx = stripped.search(/\bprojects\s*:\s*\[/);
  const slice = projIdx >= 0 ? stripped.slice(projIdx) : stripped;
  if (projIdx >= 0) {
    // Walk bracket depth from the opening `[` of `projects: [`
    const openBracket = slice.indexOf("[");
    let depth = 0;
    let endIdx = slice.length;
    for (let i = openBracket; i < slice.length; i++) {
      const ch = slice[i];
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) { endIdx = i + 1; break; }
      }
    }
    const projBlock = slice.slice(openBracket, endIdx);
    const nameRe = /\bname\s*:\s*['"`]([^'"`\n]+)['"`]/g;
    let m: RegExpExecArray | null;
    while ((m = nameRe.exec(projBlock)) !== null) {
      addName(m[1]!);
      if (names.length >= 12) break;
    }
    if (names.length === 0) {
      // String workspace paths like `projects: ['packages/*', 'apps/web']`
      const strRe = /['"`]([A-Za-z0-9_./*-]+)['"`]/g;
      while ((m = strRe.exec(projBlock)) !== null) {
        if (!m[1]!.startsWith("./src/") && !m[1]!.includes(".test.")) addName(m[1]!);
        if (names.length >= 8) break;
      }
    }
  } else if (/^\s*\[/.test(stripped.trim())) {
    // vitest.workspace.json or default-exported array
    const nameRe = /["']name["']\s*:\s*["']([^"'\n]+)["']|\bname\s*:\s*['"`]([^'"`\n]+)['"`]/g;
    let m: RegExpExecArray | null;
    while ((m = nameRe.exec(stripped)) !== null) {
      addName((m[1] ?? m[2])!);
      if (names.length >= 12) break;
    }
  }
  return names;
}

function findNearestSubpackageDir(targetPath: string, canonicalRoot: string): string | undefined {
  let cur: string;
  try {
    const abs = resolve(targetPath);
    const canon = existsSync(abs) ? realpathSync(abs) : abs;
    cur = existsSync(canon) && statSync(canon).isFile() ? dirname(canon) : canon;
  } catch {
    return undefined;
  }
  if (!cur.startsWith(`${canonicalRoot}/`) && cur !== canonicalRoot) return undefined;
  let depth = 0;
  while (cur !== canonicalRoot && cur.startsWith(`${canonicalRoot}/`) && depth < 12) {
    depth++;
    const base = basename(cur);
    if (base === "node_modules" || base === ".git") return undefined;
    const hasVitest = VITEST_CONFIG_NAMES.some(n => existsSync(join(cur, n)));
    const hasSubPkg = existsSync(join(cur, "package.json"))
      || existsSync(join(cur, "pyproject.toml"))
      || existsSync(join(cur, "Cargo.toml"))
      || existsSync(join(cur, "go.mod"));
    if (hasVitest || hasSubPkg) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

export function buildSubtreePulseNote(
  targetPath: string,
  projectRoot: string,
): { subtreeRoot: string; relDir: string; vitestProjects: string[]; testScript?: string; text: string } | undefined {
  if (!targetPath || !projectRoot) return undefined;
  let canonRoot: string;
  try {
    canonRoot = realpathSync(projectRoot);
  } catch {
    canonRoot = resolve(projectRoot);
  }
  const subDir = findNearestSubpackageDir(targetPath, canonRoot);
  if (!subDir) return undefined;
  const relDir = relative(canonRoot, subDir).replace(/\\/g, "/");
  if (!relDir || relDir.startsWith("..") || relDir.includes("node_modules")) return undefined;

  let vitestProjects: string[] = [];
  for (const cfgName of VITEST_CONFIG_NAMES) {
    const cfgPath = join(subDir, cfgName);
    if (!existsSync(cfgPath)) continue;
    try {
      const st = statSync(cfgPath);
      if (!st.isFile() || st.size > 128 * 1024) continue;
      const raw = readFileSync(cfgPath, "utf8");
      const found = extractVitestProjectNames(raw);
      if (found.length > 0) {
        vitestProjects = found;
        break;
      }
    } catch {}
  }

  let testScript: string | undefined;
  const pkgPath = join(subDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const st = statSync(pkgPath);
      if (st.isFile() && st.size <= MAX_PKG_JSON_BYTES) {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const s = pkg?.scripts ?? {};
        const raw = typeof s["test:unit"] === "string"
          ? s["test:unit"]
          : typeof s["test:run"] === "string"
            ? s["test:run"]
            : typeof s.test === "string"
              ? s.test
              : undefined;
        if (raw && raw.trim()) {
          const clean = raw.replace(/\s+/g, " ").trim();
          testScript = clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
        }
      }
    } catch {}
  }

  // Emit only when there is concrete subtree verify signal (Vitest project names or distinct subpackage test script).
  if (vitestProjects.length === 0 && !testScript) return undefined;
  const parts = [`Subtree Pulse`, relDir];
  if (vitestProjects.length > 0) parts.push(`vitest projects: ${vitestProjects.join(", ")}`);
  if (testScript) parts.push(`test: ${JSON.stringify(testScript)}`);
  return {
    subtreeRoot: subDir,
    relDir,
    vitestProjects,
    ...(testScript ? { testScript } : {}),
    text: `[${parts.join(" · ")}]`,
  };
}

/** Return a 1-time `[Subtree Pulse · <subDir> · ...]` note per `(sessionId, subtreeRoot)`. */
export function peekSubtreePulseForSession(
  sessionId: string,
  targetPath: string,
  projectRoot: string,
): { key: string; text: string } | undefined {
  const note = buildSubtreePulseNote(targetPath, projectRoot);
  if (!note) return undefined;
  const key = `${String(sessionId || "default")}\0subtree\0${note.subtreeRoot}`;
  if (shownSubtreePulseKeys.has(key)) return undefined;
  return { key, text: note.text };
}

export function markSubtreePulseShown(key: string): void {
  if (shownSubtreePulseKeys.size >= MAX_PULSE_SESSIONS * 2 && !shownSubtreePulseKeys.has(key)) {
    const oldest = shownSubtreePulseKeys.values().next().value;
    if (oldest !== undefined) shownSubtreePulseKeys.delete(oldest);
  }
  shownSubtreePulseKeys.add(key);
}
