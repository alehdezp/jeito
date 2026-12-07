// Self-contained ephemeral CoW/temp `probe.test(code, { near?, baseDiff?, runner?, timeoutMs? })` runner.
// Used as fallback when codeweave-pi's `world.probeTest` bridge op is not registered,
// keeping standalone `extensions/shell` 100% functional with zero workspace dirt.

import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import type * as TsType from "typescript";
import {
  buildVirtualPrivateSymbolModule,
  createAssetStubSource,
  resolveAliasOrExtensionless,
  resolveExtensionlessFile,
  transpileTsxSource,
} from "./codemode-resilient-loader.ts";
import type { EvidenceStore } from "./codemode-evidence.ts";
import { applyCodemodePatchBody, computeCellHash } from "./codemode-patch.ts";
import type { CodemodeSharedStore } from "./codemode-store.ts";
import { isDotGitInternalPath, isRestrictedReadOnlyContext, isSecretWorkspacePath, isSensitiveSystemPath, redactSecretsText, redactSecretsValue, stripAnsiSgr } from "./secret-redactor.ts";
export type ProbeTestRunner = "auto" | "vitest" | "jest" | "node" | "pytest" | "unittest" | "script" | "custom";

export interface ResolvedPackageTestRunner {
  runner: Exclude<ProbeTestRunner, "auto">;
  binName?: string;
  binPath?: string;
  baseArgs?: string[];
  scriptName?: string;
}

export interface ProbeTestOptions {
  id?: string;
  code?: string;
  path?: string;
  near?: string;
  baseDiff?: boolean;
  runner?: ProbeTestRunner;
  project?: string;
  command?: string;
  timeoutMs?: number;
  cwd?: string;
  restricted?: boolean;
}

export interface ProbeTestRunOutcome {
  ok: boolean;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  output: string;
  stderr?: string;
  infraFault?: string;
  durationMs: number;
}

export interface ProbeTestResult {
  ok: boolean;
  status: "PASS" | "FAIL" | "ERROR" | "infra_fault";
  runner: Exclude<ProbeTestRunner, "auto">;
  probeFile: string;
  worktree: ProbeTestRunOutcome;
  head?: ProbeTestRunOutcome;
  worktreePassed: boolean;
  basePassed?: boolean;
  discriminating?: boolean;
  transition?:
    | "HEAD_FAIL -> WORKTREE_PASS"
    | "HEAD_PASS -> WORKTREE_PASS"
    | "HEAD_FAIL -> WORKTREE_FAIL"
    | "HEAD_PASS -> WORKTREE_FAIL";
  warning?: string;
  graduateHint?: string;
  stdout?: string;
  stderr?: string;
  output: string;
  durationMs: number;
  error?: string;
}

const SKIP_COPY_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  ".turbo",
  ".next",
  "coverage",
  "node_modules",
  ".venv",
  "venv",
  "target",
  "dist",
  ".pytest_cache",
  "__pycache__",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
]);

const NODE_MODULES_WRITABLE_CACHE_DIRS = [".vite-temp", ".vite", ".cache"] as const;
const NODE_MODULES_WRITABLE_CACHE_SET = new Set<string>(NODE_MODULES_WRITABLE_CACHE_DIRS);

const DEFAULT_PROBE_TEST_TIMEOUT_MS = 15_000;
const MAX_PROBE_TEST_TIMEOUT_MS = 180_000;
const RESILIENT_REGISTER_URL = new URL("./codemode-resilient-register.ts", import.meta.url).href;
const JSX_EXT_OR_SYNTAX_RE = /\.(?:tsx|jsx)\b|<[A-Z][A-Za-z0-9]*[\s/>]/;

function repoHasJsxFilesBounded(rootDir: string, maxDepth = 3, maxEntries = 200): boolean {
  let seen = 0;
  const walk = (dir: string, depth: number): boolean => {
    if (depth > maxDepth || seen >= maxEntries) return false;
    let ents: Dirent[];
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const ent of ents) {
      if (++seen > maxEntries) return false;
      if (ent.name.startsWith(".") || SKIP_COPY_DIRS.has(ent.name)) continue;
      if (ent.isFile() && /\.(?:tsx|jsx)$/i.test(ent.name)) return true;
      if (ent.isDirectory() && depth < maxDepth && walk(join(dir, ent.name), depth + 1)) return true;
    }
    return false;
  };
  return walk(rootDir, 0);
}

function shouldAttachResilientNodeLoader(
  code: string,
  near: string | undefined,
  probeRelPkg: string,
  pkgRoot: string,
  worldRoot: string,
): boolean {
  if (/\.(?:tsx|jsx)$/i.test(near ?? "") || /\.(?:tsx|jsx)$/i.test(probeRelPkg)) return true;
  if (JSX_EXT_OR_SYNTAX_RE.test(code)) return true;
  if (existsSync(join(pkgRoot, "tsconfig.json")) || existsSync(join(worldRoot, "tsconfig.json"))) return true;
  return repoHasJsxFilesBounded(pkgRoot);
}

function isPathInside(target: string, root: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return target === root || target.startsWith(prefix);
}

function canonicalDir(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function escapeSbplString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildDarwinProbeSandboxProfile(
  worldReal: string,
  sourceCanon: string,
  extraDenyWritePaths: readonly string[] = [],
  readonlyNodeModulesDirs: readonly string[] = [],
): string {
  const allowPaths = new Set<string>([
    "/private/tmp",
    "/tmp",
    "/private/var/folders",
    "/var/folders",
    "/dev",
  ]);
  const envTmp = process.env.TMPDIR;
  if (envTmp && isAbsolute(envTmp)) {
    allowPaths.add(canonicalDir(envTmp));
  }

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...Array.from(allowPaths).map((p) => `  (subpath "${escapeSbplString(p)}")`),
    ")",
  ];

  const denyPaths = new Set<string>();
  const srcReal = canonicalDir(sourceCanon);
  if (srcReal && srcReal !== worldReal) {
    denyPaths.add(srcReal);
  }
  for (const p of extraDenyWritePaths) {
    if (!p) continue;
    const canon = canonicalDir(p);
    if (canon && canon !== worldReal && !isPathInside(worldReal, canon)) {
      denyPaths.add(canon);
    }
  }
  if (denyPaths.size > 0) {
    lines.push(
      "(deny file-write*",
      ...Array.from(denyPaths).map((p) => `  (subpath "${escapeSbplString(p)}")`),
      ")",
    );
  }

  lines.push("(allow file-write*", `  (subpath "${escapeSbplString(worldReal)}")`, ")");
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

function resolveWorkspaceSymlinkToWorld(
  sourceCanon: string,
  worldReal: string,
  entryPath: string,
): string | undefined {
  try {
    const st = lstatSync(entryPath);
    if (!st.isSymbolicLink()) return undefined;
    const realTarget = realpathSync(entryPath);
    if (!isPathInside(realTarget, sourceCanon)) return undefined;
    const relFromSrc = relative(sourceCanon, realTarget).replace(/\\/g, "/");
    if (!relFromSrc || relFromSrc.startsWith("..")) return undefined;
    if (relFromSrc.split("/").includes("node_modules")) return undefined;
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

function materializeShallowNodeModulesDir(
  sourceCanon: string,
  worldReal: string,
  worldNmPath: string,
  srcNmPath: string,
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
      return canonicalDir(worldNmPath);
    }

    const srcEntries = readdirSync(srcNmPath, { withFileTypes: true });
    const directMapped = new Map<string, string>();
    const scopedMapped = new Map<string, { entries: Dirent[]; mapped: Map<string, string> }>();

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
          scopedMapped.set(ent.name, { entries: scopeEntries, mapped: sMap });
        }
        continue;
      }
      if (ent.isSymbolicLink()) {
        const mapped = resolveWorkspaceSymlinkToWorld(sourceCanon, worldReal, childSrc);
        if (mapped) directMapped.set(ent.name, mapped);
      }
    }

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
    return canonicalDir(worldNmPath);
  } catch {
    return undefined;
  }
}

function copyTreeShallow(
  srcDir: string,
  dstDir: string,
  depth = 0,
  symlinkTargets?: Set<string>,
): void {
  mkdirSync(dstDir, { recursive: true });
  let entries;
  try {
    entries = readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    const srcPath = join(srcDir, name);
    const dstPath = join(dstDir, name);
    if (SKIP_COPY_DIRS.has(name)) {
      // Symlink dependency dirs read-only so node_modules / .pnpm / .venv resolve identically without copying 80K inodes.
      if ((name === "node_modules" || name === ".venv" || name === "venv") && !existsSync(dstPath)) {
        try {
          symlinkTargets?.add(canonicalDir(srcPath));
          symlinkSync(srcPath, dstPath, "dir");
        } catch {}
      }
      continue;
    }
    try {
      const lst = lstatSync(srcPath);
      if (lst.isSymbolicLink()) {
        try {
          const target = realpathSync(srcPath);
          symlinkTargets?.add(target);
          symlinkSync(target, dstPath);
        } catch {}
        continue;
      }
      if (lst.isDirectory()) {
        if (depth < 8) copyTreeShallow(srcPath, dstPath, depth + 1, symlinkTargets);
      } else if (lst.isFile()) {
        cpSync(srcPath, dstPath, { force: true });
      }
    } catch {}
  }
}

function writePythonSiteCustomize(worldDir: string, sourceCanon: string): string {
  const pyboot = join(worldDir, ".jeito-cache", "pyboot");
  mkdirSync(pyboot, { recursive: true });
  const script = [
    "import os, sys",
    `_SRC = os.path.realpath(${JSON.stringify(sourceCanon)})`,
    `_DST = os.path.realpath(${JSON.stringify(worldDir)})`,
    "def _remap(p):",
    "    if not isinstance(p, str): return p",
    "    rp = os.path.realpath(p) if os.path.exists(p) else p",
    "    if rp == _SRC or rp.startswith(_SRC + os.sep):",
    "        return _DST + rp[len(_SRC):]",
    "    return p",
    "sys.path[:] = [_remap(p) for p in sys.path]",
    "for _f in list(sys.meta_path):",
    "    _m = getattr(_f, '_mapping', None)",
    "    if isinstance(_m, dict):",
    "        for _k, _v in list(_m.items()):",
    "            _m[_k] = _remap(_v)",
    "",
  ].join("\n");
  writeFileSync(join(pyboot, "sitecustomize.py"), script, { encoding: "utf8", mode: 0o600 });
  return pyboot;
}

function detectNearestPackageRoot(startDir: string, worldRoot: string): string {
  let cur = resolve(startDir);
  const root = resolve(worldRoot);
  while (isPathInside(cur, root)) {
    if (existsSync(join(cur, "package.json")) || existsSync(join(cur, "pyproject.toml"))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return root;
}

function tokenizeScriptCommand(script: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < script.length) {
        cur += script[++i]!;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    if (ch === "&" || ch === "|" || ch === ";") {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      break;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function resolveLocalNodeBin(binName: string, pkgRoot: string, worldRoot: string): string | undefined {
  if (!binName || binName.includes("/") || binName.includes("\\") || binName === "." || binName === "..") {
    return undefined;
  }
  const localBin = join(pkgRoot, "node_modules", ".bin", binName);
  if (existsSync(localBin)) return localBin;
  const rootBin = join(worldRoot, "node_modules", ".bin", binName);
  if (existsSync(rootBin)) return rootBin;
  return undefined;
}

function parseScriptRunnerInvocation(
  scriptValue: string,
  pkgRoot: string,
  worldRoot: string,
): { binName: string; binPath?: string; baseArgs: string[] } | undefined {
  const tokens = tokenizeScriptCommand(scriptValue);
  let idx = 0;
  // Skip leading ENV=VAL assignments and cross-env wrapper
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    if (tok === "cross-env" || tok === "env") {
      idx++;
      continue;
    }
    break;
  }
  // Unwrap package-manager exec prefixes (npx, pnpm exec, yarn, bunx)
  if (idx < tokens.length) {
    const head = tokens[idx]!;
    if (head === "npx" || head === "bunx") {
      idx++;
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx++;
    } else if (head === "pnpm" && tokens[idx + 1] === "exec") {
      idx += 2;
    } else if (head === "yarn" && tokens[idx + 1] === "exec") {
      idx += 2;
    }
  }
  const rawBin = tokens[idx];
  if (!rawBin) return undefined;
  const binName = rawBin.replace(/^\.\/node_modules\/\.bin\//, "");
  const rest = tokens.slice(idx + 1);
  const filteredArgs: string[] = [];
  for (const arg of rest) {
    // Strip watch flags and explicit glob/test-file paths so the single probe file runs cleanly
    if (arg === "--watch" || arg === "-w" || arg === "--watchAll" || arg === "--") continue;
    if (/[*?]/.test(arg) || /\.(?:test|spec)\.[A-Za-z0-9]+$/i.test(arg)) continue;
    filteredArgs.push(arg);
  }
  const binPath = resolveLocalNodeBin(binName, pkgRoot, worldRoot);
  return { binName, binPath, baseArgs: filteredArgs };
}

export function resolvePackageTestRunner(
  code: string,
  near: string | undefined,
  pkgRoot: string,
  worldRoot: string,
  requested?: ProbeTestRunner,
): ResolvedPackageTestRunner {
  if (requested && requested !== "auto") {
    return { runner: requested };
  }
  const nearExt = near ? extname(near).toLowerCase() : "";
  const hasPackageJson = existsSync(join(pkgRoot, "package.json"));
  const hasPyproject = existsSync(join(pkgRoot, "pyproject.toml"));
  if (
    nearExt === ".py"
    || /^\s*(?:import\s+(?:pytest|unittest)|from\s+(?:pytest|unittest)\b|def\s+test_|class\s+Test\w*\s*\()/m.test(code)
    || (hasPyproject && !hasPackageJson)
  ) {
    const pyBin = resolvePythonBin(worldRoot);
    const explicitUnittest = /\b(?:import\s+unittest|from\s+unittest\b|unittest\.TestCase)\b/.test(code);
    const explicitPytestCode = /^\s*(?:import\s+pytest|from\s+pytest\b)/m.test(code);
    let pyprojectDeclaresPytest = false;
    if (hasPyproject) {
      try {
        pyprojectDeclaresPytest = /\[tool\.pytest\b/i.test(readFileSync(join(pkgRoot, "pyproject.toml"), "utf8"));
      } catch {}
    }
    if (explicitUnittest && !isPytestInstalled(pyBin)) {
      return { runner: "unittest" };
    }
    if (explicitPytestCode || pyprojectDeclaresPytest) {
      return { runner: "pytest" };
    }
    return { runner: isPytestInstalled(pyBin) ? "pytest" : "unittest" };
  }
  if (/\bfrom\s+["']node:test["']|\brequire\(["']node:test["']\)/.test(code)) {
    if (hasPackageJson) {
      try {
        const pj = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
        const sc = pj?.scripts && typeof pj.scripts === "object" ? pj.scripts : undefined;
        if (sc) {
          for (const sn of ["test:run", "test:unit", "test"] as const) {
            const raw = sc[sn];
            if (typeof raw === "string" && raw.trim()) {
              const p = parseScriptRunnerInvocation(raw, pkgRoot, worldRoot);
              if (p && p.binName === "node") {
                return { runner: "node", baseArgs: p.baseArgs, scriptName: sn };
              }
            }
          }
        }
      } catch {}
    }
    return { runner: "node" };
  }

  let pkgJson: Record<string, any> | undefined;
  if (hasPackageJson) {
    try {
      pkgJson = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
    } catch {}
  }
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === "object" ? pkgJson.scripts : undefined;
  if (scripts) {
    for (const scriptName of ["test:run", "test:unit", "test"] as const) {
      const rawScript = scripts[scriptName];
      if (typeof rawScript !== "string" || !rawScript.trim()) continue;
      const parsed = parseScriptRunnerInvocation(rawScript, pkgRoot, worldRoot);
      if (!parsed) continue;
      if (parsed.binName === "node" && parsed.baseArgs.includes("--test")) {
        return { runner: "node", baseArgs: parsed.baseArgs, scriptName };
      }
      if (parsed.binName === "vitest" && parsed.binPath) {
        return { runner: "vitest", binName: "vitest", binPath: parsed.binPath, scriptName };
      }
      if (parsed.binName === "jest" && parsed.binPath) {
        return { runner: "jest", binName: "jest", binPath: parsed.binPath, scriptName };
      }
      if (parsed.binName === "pytest" || ((parsed.binName === "python" || parsed.binName === "python3" || parsed.binName === "uv") && parsed.baseArgs.includes("pytest"))) {
        return { runner: "pytest", scriptName };
      }
      if (parsed.binPath) {
        return {
          runner: "script",
          binName: parsed.binName,
          binPath: parsed.binPath,
          baseArgs: parsed.baseArgs,
          scriptName,
        };
      }
    }
  }

  const vitestBin = resolveLocalNodeBin("vitest", pkgRoot, worldRoot);
  const hasVitestConfig =
    existsSync(join(pkgRoot, "vitest.config.ts"))
    || existsSync(join(pkgRoot, "vitest.config.mts"))
    || existsSync(join(pkgRoot, "vitest.config.js"))
    || existsSync(join(pkgRoot, "vitest.config.mjs"));
  if (
    vitestBin
    && (hasVitestConfig || /\bfrom\s+["']vitest["']|\bvi\.fn\b|\bexpect\s*\(/.test(code) || nearExt === ".tsx" || nearExt === ".jsx")
  ) {
    return { runner: "vitest", binName: "vitest", binPath: vitestBin };
  }
  const jestBin = resolveLocalNodeBin("jest", pkgRoot, worldRoot);
  if (jestBin && /\bjest\.fn\b|\bdescribe\s*\(/.test(code)) {
    return { runner: "jest", binName: "jest", binPath: jestBin };
  }
  return { runner: "node" };
}

const COMPOUND_TEST_SUFFIX_RE =
  /(\.(?:browser|integration|e2e|unit|component|node|dom|ssr|api|contract|smoke|perf)\.(?:test|spec)\.[cm]?[jt]sx?|\.(?:test|spec)\.[cm]?[jt]sx?)$/i;

export function chooseProbeFilename(runner: Exclude<ProbeTestRunner, "auto">, near?: string): string {
  const tag = randomBytes(3).toString("hex");
  if (runner === "pytest" || runner === "unittest") return `test__jeito_probe_${tag}.py`;
  if (near) {
    const compoundMatch = COMPOUND_TEST_SUFFIX_RE.exec(near);
    if (compoundMatch?.[1]) {
      return `__jeito_probe_${tag}${compoundMatch[1]}`;
    }
  }
  const nearExt = near ? extname(near).toLowerCase() : "";
  if (runner === "vitest" || runner === "jest" || runner === "script" || runner === "custom") {
    const ext = nearExt === ".tsx" || nearExt === ".jsx" || nearExt === ".ts" || nearExt === ".mjs" ? nearExt : ".mjs";
    return `__jeito_probe_${tag}.spec${ext}`;
  }
  const ext = nearExt === ".tsx" || nearExt === ".jsx" || nearExt === ".ts" || nearExt === ".mts"
    ? nearExt
    : ".mjs";
  return `__jeito_probe_${tag}.test${ext}`;
}

function resolvePythonBin(worldRoot: string): string {
  const venvPy = join(worldRoot, ".venv", "bin", "python");
  if (existsSync(venvPy)) return venvPy;
  const venvPy3 = join(worldRoot, ".venv", "bin", "python3");
  if (existsSync(venvPy3)) return venvPy3;
  return "python3";
}

const pytestAvailableCache = new Map<string, boolean>();
export function isPytestInstalled(pythonBin: string): boolean {
  const cached = pytestAvailableCache.get(pythonBin);
  if (cached !== undefined) return cached;
  let available = false;
  try {
    execFileSync(pythonBin, ["-c", "import pytest"], {
      timeout: 2500,
      stdio: ["ignore", "ignore", "ignore"],
    });
    available = true;
  } catch {
    available = false;
  }
  pytestAvailableCache.set(pythonBin, available);
  return available;
}

const REACT_ACT_WARNING_RE = /not wrapped in act\(/i;
const STACK_TRACE_LINE_RE = /^\s+(?:at\s+|in\s+)/;
const MAX_PROBE_STDERR_CHARS = 8192;

export function compactProbeStderr(rawStderr: string): string {
  if (!rawStderr) return "";
  const lines = rawStderr.split(/\r?\n/);
  const out: string[] = [];
  let actSeen = 0;
  let actSuppressed = 0;
  let skippingActStack = false;
  for (const line of lines) {
    if (REACT_ACT_WARNING_RE.test(line)) {
      actSeen++;
      if (actSeen === 1) {
        skippingActStack = false;
        out.push(line);
      } else {
        actSuppressed++;
        skippingActStack = true;
      }
      continue;
    }
    if (skippingActStack) {
      if (STACK_TRACE_LINE_RE.test(line) || line.trim() === "" || /^\s*When testing, code that causes React state updates/i.test(line)) {
        continue;
      }
      skippingActStack = false;
    }
    out.push(line);
  }
  if (actSuppressed > 0) {
    out.push(`...[${actSuppressed} repeated React act() warning(s) suppressed]...`);
  }
  const joined = out.join("\n").trim();
  if (joined.length <= MAX_PROBE_STDERR_CHARS) return joined;
  return `${joined.slice(0, 4096)}\n...[stderr truncated: ${joined.length} chars total]...\n${joined.slice(-3500)}`;
}

function runCommandInDir(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
  signal?: AbortSignal,
  sandboxProfile?: string,
): Promise<ProbeTestRunOutcome> {
  const started = performance.now();
  const useDarwinSandbox =
    Boolean(sandboxProfile) && process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
  const spawnCmd = useDarwinSandbox ? "/usr/bin/sandbox-exec" : cmd;
  const spawnArgs = useDarwinSandbox ? ["-p", sandboxProfile!, cmd, ...args] : args;
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const MAX_BUF = 512 * 1024;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({
        ok: false,
        passed: false,
        exitCode: null,
        timedOut: false,
        stdout: "",
        output: "",
        stderr: redactSecretsText(err instanceof Error ? err.message : String(err)),
        durationMs: Number((performance.now() - started).toFixed(2)),
      });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const append = (cur: string, chunk: Buffer | string) => {
      if (cur.length >= MAX_BUF) return cur;
      const s = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      return cur + (cur.length + s.length > MAX_BUF ? s.slice(0, MAX_BUF - cur.length) : s);
    };

    child.stdout?.on("data", (c) => { stdout = append(stdout, c); });
    child.stderr?.on("data", (c) => { stderr = append(stderr, c); });

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const cleanOut = redactSecretsText(stripAnsiSgr(stdout).trim());
      const cleanErr = compactProbeStderr(redactSecretsText(stripAnsiSgr(stderr).trim()));
      const combinedOutput = cleanOut || cleanErr;
      const distinctStderr = cleanErr && cleanErr !== combinedOutput ? cleanErr : undefined;
      const outcome: ProbeTestRunOutcome = {
        ok: !timedOut && code === 0,
        passed: !timedOut && code === 0,
        exitCode: code,
        timedOut,
        stdout: "",
        output: combinedOutput,
        ...(distinctStderr ? { stderr: distinctStderr } : {}),
        durationMs: Number((performance.now() - started).toFixed(2)),
      };
      // Keep `outcome.stdout` readable in-process without duplicating `output` in JSON serialization.
      Object.defineProperty(outcome, "stdout", {
        value: cleanOut,
        enumerable: false,
        configurable: true,
        writable: true,
      });
      resolvePromise(outcome);
    };

    const onAbort = () => { timedOut = true; killTree(); finish(null); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stderr = stderr || `probe.test timed out after ${timeoutMs}ms`;
      killTree();
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.once("error", (err) => {
      stderr = stderr || err.message;
      finish(null);
    });
    child.once("close", (code) => finish(code));
  });
}

function getModifiedTrackedFiles(sourceCanon: string): string[] {
  try {
    const raw = execFileSync("git", ["diff", "--name-only", "HEAD"], {
      cwd: sourceCanon,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function applyHeadOverlay(worldDir: string, sourceCanon: string, relFiles: string[]): boolean {
  let appliedAny = false;
  for (const rel of relFiles) {
    try {
      const content = execFileSync("git", ["show", `HEAD:${rel}`], {
        cwd: sourceCanon,
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const dst = join(worldDir, rel);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, content);
      appliedAny = true;
    } catch {
      // File may be newly added in working tree (absent at HEAD) — remove from head world.
      try {
        const dst = join(worldDir, rel);
        if (existsSync(dst)) {
          rmSync(dst, { force: true });
          appliedAny = true;
        }
      } catch {}
    }
  }
  return appliedAny;
}

function resolveNearestExistingNearDir(nearAbs: string, worldReal: string): string {
  let cur = existsSync(nearAbs) && statSync(nearAbs).isDirectory() ? nearAbs : dirname(nearAbs);
  while (isPathInside(cur, worldReal)) {
    if (existsSync(cur)) {
      try {
        if (statSync(cur).isDirectory()) return cur;
      } catch {}
    }
    if (cur === worldReal) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return worldReal;
}

async function executeInWorld(
  worldDir: string,
  sourceCanon: string,
  code: string,
  near: string | undefined,
  requestedRunner: ProbeTestRunner | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
  symlinkTargets: ReadonlySet<string> = new Set(),
  explicitCommand?: string,
  existingRelPath?: string,
  vitestProject?: string,
): Promise<{ runner: Exclude<ProbeTestRunner, "auto">; probeRel: string; outcome: ProbeTestRunOutcome }> {
  const worldReal = canonicalDir(worldDir);
  const effectiveNear = existingRelPath ?? near;
  const nearAbs = effectiveNear ? resolve(worldReal, effectiveNear) : worldReal;
  const nearDir = resolveNearestExistingNearDir(nearAbs, worldReal);
  const pkgRoot = detectNearestPackageRoot(nearDir, worldReal);
  const materializedNodeModulesDirs = new Set<string>();
  {
    let cur = pkgRoot;
    while (isPathInside(cur, worldReal)) {
      const rel = relative(worldReal, cur);
      const worldNm = join(cur, "node_modules");
      const srcNm = rel ? join(sourceCanon, rel, "node_modules") : join(sourceCanon, "node_modules");
      const mat = materializeShallowNodeModulesDir(sourceCanon, worldReal, worldNm, srcNm);
      if (mat) materializedNodeModulesDirs.add(mat);
      if (cur === worldReal) break;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const hasExplicitCommand = typeof explicitCommand === "string" && explicitCommand.trim().length > 0;
  const resolvedRunner: ResolvedPackageTestRunner = hasExplicitCommand
    ? { runner: requestedRunner && requestedRunner !== "auto" ? requestedRunner : "custom" }
    : resolvePackageTestRunner(code, effectiveNear, pkgRoot, worldReal, requestedRunner);
  const runner = resolvedRunner.runner;
  let probeAbs: string;
  if (existingRelPath) {
    probeAbs = resolve(worldReal, existingRelPath);
    mkdirSync(dirname(probeAbs), { recursive: true });
    writeFileSync(probeAbs, code, { encoding: "utf8", mode: 0o600 });
  } else {
    const probeName = chooseProbeFilename(runner, near);
    probeAbs = join(nearDir, probeName);
    writeFileSync(probeAbs, code, { encoding: "utf8", mode: 0o600 });
  }
  const probeRelPkg = relative(pkgRoot, probeAbs);
  const probeRelWorld = relative(worldReal, probeAbs);

  const cacheRoot = join(worldDir, ".jeito-cache");
  mkdirSync(join(cacheRoot, "vite"), { recursive: true });
  mkdirSync(join(cacheRoot, "jest"), { recursive: true });
  mkdirSync(join(cacheRoot, "pytest"), { recursive: true });
  mkdirSync(join(cacheRoot, "tmp"), { recursive: true });
  mkdirSync(join(cacheRoot, "xdg"), { recursive: true });
  mkdirSync(join(cacheRoot, "xdg-state"), { recursive: true });
  mkdirSync(join(cacheRoot, "home"), { recursive: true });
  mkdirSync(join(cacheRoot, "uv"), { recursive: true });

  const realHome = process.env.HOME || homedir();
  const sandboxHome = join(cacheRoot, "home");
  let preservedPlaywrightPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!preservedPlaywrightPath && realHome) {
    const darwinPw = join(realHome, "Library", "Caches", "ms-playwright");
    const linuxPw = join(realHome, ".cache", "ms-playwright");
    if (process.platform === "darwin" && existsSync(darwinPw)) {
      preservedPlaywrightPath = darwinPw;
      try {
        const pwParent = join(sandboxHome, "Library", "Caches");
        mkdirSync(pwParent, { recursive: true });
        symlinkSync(darwinPw, join(pwParent, "ms-playwright"));
      } catch {}
    } else if (existsSync(linuxPw)) {
      preservedPlaywrightPath = linuxPw;
    }
  }

  const env: Record<string, string | undefined> = {
    ...process.env,
    NO_COLOR: "1",
    HOME: sandboxHome,
    XDG_STATE_HOME: join(cacheRoot, "xdg-state"),
    PYTHONDONTWRITEBYTECODE: "1",
    ...(preservedPlaywrightPath ? { PLAYWRIGHT_BROWSERS_PATH: preservedPlaywrightPath } : {}),
    VITE_CACHE_DIR: join(cacheRoot, "vite"),
    XDG_CACHE_HOME: join(cacheRoot, "xdg"),
    TMPDIR: join(cacheRoot, "tmp"),
    UV_CACHE_DIR: join(cacheRoot, "uv"),
    UV_NO_SYNC: "1",
    UV_OFFLINE: "1",
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;

  let cmd: string;
  let args: string[];

  if (hasExplicitCommand) {
    const rawTpl = explicitCommand!.trim();
    if (/[\r\n\0]/.test(rawTpl)) {
      throw new Error("probe.test command template must be a single-line string");
    }
    const quoted = `'${probeRelPkg.replace(/'/g, `'\\''`)}'`;
    const rendered = rawTpl.includes("{file}") ? rawTpl.replace(/\{file\}/g, quoted) : `${rawTpl} ${quoted}`;
    const pathPrefix = [join(pkgRoot, "node_modules", ".bin"), join(worldDir, "node_modules", ".bin")]
      .filter((p) => existsSync(p))
      .join(delimiter);
    if (pathPrefix) env.PATH = `${pathPrefix}${env.PATH ? `${delimiter}${env.PATH}` : ""}`;
    cmd = "/bin/sh";
    args = ["-c", rendered];
  } else if (runner === "pytest") {
    const pyboot = writePythonSiteCustomize(worldDir, sourceCanon);
    const pyParts = [pyboot, worldDir, join(worldDir, "src")];
    if (env.PYTHONPATH) pyParts.push(env.PYTHONPATH);
    env.PYTHONPATH = pyParts.join(delimiter);
    cmd = resolvePythonBin(worldDir);
    args = [
      "-m",
      "pytest",
      "-q",
      "--tb=short",
      "-o",
      `cache_dir=${join(cacheRoot, "pytest")}`,
      probeRelPkg,
    ];
  } else if (runner === "unittest") {
    const pyboot = writePythonSiteCustomize(worldDir, sourceCanon);
    const pyParts = [pyboot, worldDir, join(worldDir, "src")];
    if (env.PYTHONPATH) pyParts.push(env.PYTHONPATH);
    env.PYTHONPATH = pyParts.join(delimiter);
    cmd = resolvePythonBin(worldDir);
    args = ["-B", "-m", "unittest", "-v", probeRelPkg];
  } else if (runner === "script" && resolvedRunner.binPath) {
    const pathPrefix = [join(pkgRoot, "node_modules", ".bin"), join(worldDir, "node_modules", ".bin")]
      .filter((p) => existsSync(p))
      .join(delimiter);
    if (pathPrefix) env.PATH = `${pathPrefix}${env.PATH ? `${delimiter}${env.PATH}` : ""}`;
    cmd = resolvedRunner.binPath;
    args = [...(resolvedRunner.baseArgs ?? []), probeRelPkg];
  } else if (runner === "vitest") {
    const localBin = join(pkgRoot, "node_modules", ".bin", "vitest");
    const rootBin = join(worldDir, "node_modules", ".bin", "vitest");
    cmd = existsSync(localBin) ? localBin : rootBin;
    args = [
      "run",
      probeRelPkg,
      "--no-file-parallelism",
      "--pool=forks",
      "--bail=1",
      "--reporter=verbose",
      ...(vitestProject ? [`--project=${vitestProject}`] : []),
    ];
  } else if (runner === "jest") {
    const localBin = join(pkgRoot, "node_modules", ".bin", "jest");
    const rootBin = join(worldDir, "node_modules", ".bin", "jest");
    cmd = existsSync(localBin) ? localBin : rootBin;
    args = ["--runInBand", `--cacheDirectory=${join(cacheRoot, "jest")}`, "--runTestsByPath", probeRelPkg];
  } else {
    cmd = process.execPath;
    const useLoader = shouldAttachResilientNodeLoader(code, near, probeRelPkg, pkgRoot, worldReal);
    const pkgBaseArgs = resolvedRunner.baseArgs ?? [];
    const defaultTsFlag = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types")
      ? "--experimental-transform-types"
      : "--experimental-strip-types";
    const tsFlag = pkgBaseArgs.includes("--experimental-strip-types")
      ? "--experimental-strip-types"
      : defaultTsFlag;
    args = [
      "--no-warnings",
      tsFlag,
      ...(useLoader ? ["--import", RESILIENT_REGISTER_URL] : []),
      "--test",
      probeRelPkg,
    ];
  }

  const sandboxProfile =
    process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")
      ? buildDarwinProbeSandboxProfile(
          worldReal,
          sourceCanon,
          Array.from(symlinkTargets),
          Array.from(materializedNodeModulesDirs),
        )
      : undefined;
  const outcome = await runCommandInDir(cmd, args, pkgRoot, env, timeoutMs, signal, sandboxProfile);
  return { runner, probeRel: probeRelWorld, outcome };
}

export async function runProbeTest(
  opts: ProbeTestOptions,
  signal?: AbortSignal,
): Promise<ProbeTestResult> {
  const started = performance.now();
  const sourceCanon = canonicalDir(opts.cwd || process.cwd());
  const restricted = isRestrictedReadOnlyContext(opts);
  let existingRelPath: string | undefined;
  let code = String(opts?.code ?? "");
  if (typeof opts?.path === "string" && opts.path.trim()) {
    const rawTestPath = opts.path.trim();
    if (isSecretWorkspacePath(rawTestPath) || isDotGitInternalPath(rawTestPath) || isSensitiveSystemPath(rawTestPath)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `Refused secret/credential path for probe.test path: ${rawTestPath}`,
      };
    }
    const testAbs = isAbsolute(rawTestPath) ? resolve(rawTestPath) : resolve(sourceCanon, rawTestPath);
    if (isSecretWorkspacePath(testAbs) || isDotGitInternalPath(testAbs) || isSensitiveSystemPath(testAbs)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `Refused secret/credential path for probe.test path: ${rawTestPath}`,
      };
    }
    if (restricted && !isPathInside(testAbs, sourceCanon)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `probe.test() path escapes workspace root: ${rawTestPath}`,
      };
    }
    if (!existsSync(testAbs) || !statSync(testAbs).isFile()) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `probe.test() path not found: ${rawTestPath}`,
      };
    }
    const testReal = canonicalDir(testAbs);
    if (isSecretWorkspacePath(testReal) || isDotGitInternalPath(testReal) || isSensitiveSystemPath(testReal)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `Refused secret/credential path for probe.test path: ${rawTestPath}`,
      };
    }
    existingRelPath = isPathInside(testReal, sourceCanon) ? relative(sourceCanon, testReal) : undefined;
    if (!code.trim()) {
      code = readFileSync(testReal, "utf8");
    }
  }
  if (!code.trim()) {
    return {
      ok: false,
      status: "ERROR",
      runner: "node",
      probeFile: "",
      worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
      worktreePassed: false,
      output: "",
      durationMs: 0,
      error: "probe.test() requires non-empty test code",
    };
  }

  let normalizedNear: string | undefined = existingRelPath;
  if (typeof opts.near === "string" && opts.near.trim()) {
    const rawNear = opts.near.trim();
    if (isSecretWorkspacePath(rawNear) || isDotGitInternalPath(rawNear) || isSensitiveSystemPath(rawNear)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `Refused secret/credential path for near: ${rawNear}`,
      };
    }
    const nearAbs = isAbsolute(rawNear) ? resolve(rawNear) : resolve(sourceCanon, rawNear);
    if (isSecretWorkspacePath(nearAbs) || isDotGitInternalPath(nearAbs) || isSensitiveSystemPath(nearAbs)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `Refused secret/credential path for near: ${rawNear}`,
      };
    }
    if (restricted && !isPathInside(nearAbs, sourceCanon)) {
      return {
        ok: false,
        status: "ERROR",
        runner: "node",
        probeFile: "",
        worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
        worktreePassed: false,
        output: "",
        durationMs: Number((performance.now() - started).toFixed(2)),
        error: `probe.test() near path escapes workspace root: ${rawNear}`,
      };
    }
    normalizedNear = isPathInside(nearAbs, sourceCanon) ? relative(sourceCanon, nearAbs) : undefined;
  }

  const timeoutMs = Math.max(
    500,
    Math.min(MAX_PROBE_TEST_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || DEFAULT_PROBE_TEST_TIMEOUT_MS)),
  );

  const modifiedFiles = opts.baseDiff !== false ? getModifiedTrackedFiles(sourceCanon) : [];
  const shouldRunBaseDiff =
    opts.baseDiff === true
    || (opts.baseDiff === undefined && normalizedNear !== undefined && modifiedFiles.includes(normalizedNear));

  const worktreeWorld = canonicalDir(mkdtempSync(join(tmpdir(), "jeito-probe-wt-")));
  let headWorld: string | undefined;

  try {
    const wtSymlinks = new Set<string>();
    copyTreeShallow(sourceCanon, worktreeWorld, 0, wtSymlinks);

    let headPromise: Promise<{ runner: Exclude<ProbeTestRunner, "auto">; probeRel: string; outcome: ProbeTestRunOutcome }> | undefined;
    if (shouldRunBaseDiff && modifiedFiles.length > 0) {
      headWorld = canonicalDir(mkdtempSync(join(tmpdir(), "jeito-probe-head-")));
      const headSymlinks = new Set<string>();
      copyTreeShallow(sourceCanon, headWorld, 0, headSymlinks);
      const overlaid = applyHeadOverlay(headWorld, sourceCanon, modifiedFiles);
      if (overlaid) {
        headPromise = executeInWorld(headWorld, sourceCanon, code, normalizedNear, opts.runner, timeoutMs, signal, headSymlinks, opts.command, existingRelPath, opts.project);
      }
    }

    const worktreePromise = executeInWorld(worktreeWorld, sourceCanon, code, normalizedNear, opts.runner, timeoutMs, signal, wtSymlinks, opts.command, existingRelPath, opts.project);
    const [wtRes, headRes] = await Promise.all([worktreePromise, headPromise ?? Promise.resolve(undefined)]);

    const detectSandboxInfraFault = (outcome: ProbeTestRunOutcome): string | undefined => {
      if (outcome.ok) return undefined;
      const combined = `${outcome.stdout}\n${outcome.stderr ?? ""}\n${outcome.output}`;
      const m = /(?:Error:\s*EPERM:\s*operation not permitted[^\n]*|EPERM:\s*operation not permitted[^\n]*|PermissionError:\s*\[Errno\s+1\]\s*Operation not permitted[^\n]*|\[Errno\s+1\]\s*Operation not permitted[^\n]*|sandbox-exec:[^\n]*|[^\n]*:\s*Operation not permitted)/i.exec(combined);
      return m ? m[0].trim() : undefined;
    };
    const wtInfraFault = detectSandboxInfraFault(wtRes.outcome);
    const headInfraFault = headRes ? detectSandboxInfraFault(headRes.outcome) : undefined;
    if (wtInfraFault) wtRes.outcome.infraFault = wtInfraFault;
    if (headRes && headInfraFault) headRes.outcome.infraFault = headInfraFault;

    let discriminating: boolean | undefined;
    let transition: ProbeTestResult["transition"];
    let warning: string | undefined;

    if (wtInfraFault) {
      warning = `[INFRA_FAULT] Sandbox EPERM hit during probe execution (${wtInfraFault}) — not a test failure`;
    } else if (headRes) {
      const hPass = headRes.outcome.ok;
      const wPass = wtRes.outcome.ok;
      if (headInfraFault && wPass) {
        warning = `[INFRA_FAULT ON HEAD] Sandbox EPERM hit on HEAD (${headInfraFault}) — discrimination unverified`;
      } else if (!hPass && wPass) {
        discriminating = true;
        transition = "HEAD_FAIL -> WORKTREE_PASS";
      } else if (hPass && wPass) {
        discriminating = false;
        transition = "HEAD_PASS -> WORKTREE_PASS";
        warning = "[NON-DISCRIMINATING PROBE] passed on unpatched HEAD too — check mock/assertion";
      } else if (!hPass && !wPass) {
        discriminating = false;
        transition = "HEAD_FAIL -> WORKTREE_FAIL";
      } else {
        discriminating = true;
        transition = "HEAD_PASS -> WORKTREE_FAIL";
      }
    }

    const resultObj: ProbeTestResult = {
      ok: wtRes.outcome.ok,
      status: wtRes.outcome.ok ? "PASS" : (wtInfraFault ? "infra_fault" : "FAIL"),
      runner: wtRes.runner,
      probeFile: wtRes.probeRel,
      worktree: wtRes.outcome,
      ...(headRes ? { head: headRes.outcome } : {}),
      worktreePassed: wtRes.outcome.ok,
      ...(headRes ? { basePassed: headRes.outcome.ok } : {}),
      ...(discriminating !== undefined ? { discriminating } : {}),
      ...(transition ? { transition } : {}),
      ...(warning ? { warning } : {}),
      ...(!existingRelPath ? { graduateHint: formatProbeGraduateHint(opts?.id) } : {}),
      output: "",
      ...(wtRes.outcome.ok
        ? {
            text: [
              `[probe.test PASS · ${wtRes.runner}${transition ? ` · ${transition}` : ""}]`,
              ...(!existingRelPath ? [`-> ${formatProbeGraduateHint(opts?.id)}`] : []),
            ].filter(Boolean).join("\n"),
          }
        : {}),
      ...(wtInfraFault ? { error: wtInfraFault } : {}),
      durationMs: Number((performance.now() - started).toFixed(2)),
    };
    // Avoid duplicating worktree.output at top-level JSON while keeping in-process `res.output` accessible.
    Object.defineProperty(resultObj, "output", {
      value: wtRes.outcome.output,
      enumerable: !wtRes.outcome.output,
      configurable: true,
      writable: true,
    });
    return resultObj;
  } catch (err) {
    return {
      ok: false,
      status: "ERROR",
      runner: "node",
      probeFile: "",
      worktree: { ok: false, passed: false, exitCode: null, timedOut: false, stdout: "", output: "", durationMs: 0 },
      worktreePassed: false,
      output: "",
      durationMs: Number((performance.now() - started).toFixed(2)),
      error: redactSecretsText(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    try { rmSync(worktreeWorld, { recursive: true, force: true }); } catch {}
    if (headWorld) {
      try { rmSync(headWorld, { recursive: true, force: true }); } catch {}
    }
  }
}

// ============================================================================
// Wave G2: `probe.matrix(target, factors, opts?)` — 2-Way Off-Diagonal State Grid
// ============================================================================

export type ProbeMatrixAnomalyKind =
  | "THROW_OUTLIER"
  | "THREW"
  | "REPEATED_TOKEN"
  | "NEG_ZERO"
  | "NAN_OUTPUT"
  | "STRINGIFIED_NULLISH"
  | "CHECK_FAILED"
  | "BASE_DIFF";

export type ProbeMatrixDeltaKind =
  | "VALUE_CHANGED"
  | "SIGN_ZERO_CHANGED"
  | "NEW_THROW"
  | "FIXED_THROW"
  | "ERROR_CHANGED";

export interface ProbeMatrixOptions {
  mapArgs?: string | ((cell: Record<string, unknown>) => unknown[]);
  baseDiff?: boolean;
  baseRef?: string;
  beforeSource?: string;
  check?: string | ((cell: Record<string, unknown>, out: unknown, meta?: { threw: boolean; error?: string }) => boolean | string);
  maxCells?: number;
  timeoutMs?: number;
  cwd?: string;
  spread?: boolean;
  restricted?: boolean;
}

export interface ProbeMatrixAnomaly {
  cellIndex: number;
  kind: ProbeMatrixAnomalyKind;
  detail: string;
  inputs: Record<string, unknown>;
}

export interface ProbeMatrixCell {
  index: number;
  inputs: Record<string, unknown>;
  args: unknown[];
  output: unknown;
  outputDisplay: string;
  threw: boolean;
  error?: string;
  errorName?: string;
  isNegZero?: boolean;
  headOutput?: unknown;
  headOutputDisplay?: string;
  headThrew?: boolean;
  headError?: string;
  delta?: ProbeMatrixDeltaKind;
  anomaly?: string;
  anomalies?: ProbeMatrixAnomalyKind[];
}

export interface ProbeMatrixResult {
  ok: boolean;
  target: string;
  mode: "cartesian" | "pairwise";
  fullCombinations: number;
  totalCells: number;
  pairCoverage: { covered: number; total: number; complete: boolean };
  axes: string[];
  cells: ProbeMatrixCell[];
  anomalies: ProbeMatrixAnomaly[];
  diffCount?: number;
  durationMs: number;
  text: string;
  error?: string;
}

const MATRIX_VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MATRIX_REPEATED_TOKEN_RE = /\b([a-f0-9]{4,}|[A-Za-z0-9_-]{3,})\.\.\1\b/;
const MATRIX_STRINGIFIED_NULLISH_RE = /(?:^|[\s:/=,(\[{-])(?:undefined|null)(?:$|[\s:/=,)\]}.,!?;])/;
const MATRIX_CARTESIAN_THRESHOLD = 16;
const MATRIX_DEFAULT_MAX_CELLS = 24;
const MATRIX_HARD_MAX_CELLS = 64;
const MATRIX_DEFAULT_TIMEOUT_MS = 5_000;
const MATRIX_MAX_TIMEOUT_MS = 15_000;
const MATRIX_WORKER_RPC_SAB_BYTES = 2 * 1024 * 1024;

function formatMatrixValue(value: unknown, depth = 0, isNegZeroHint = false): string {
  if (typeof value === "number") {
    if (isNegZeroHint || Object.is(value, -0)) return "-0";
    if (Number.isNaN(value)) return "NaN";
    if (value === Infinity) return "Infinity";
    if (value === -Infinity) return "-Infinity";
    return String(value);
  }
  if (typeof value === "string") {
    const clean = redactSecretsText(value);
    return JSON.stringify(clean.length > 96 ? `${clean.slice(0, 93)}...` : clean);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "bigint") return `${value}n`;
  if (depth >= 2) return Array.isArray(value) ? "[...]" : "{...}";
  if (Array.isArray(value)) {
    const items = value.slice(0, 6).map((x) => formatMatrixValue(x, depth + 1));
    if (value.length > 6) items.push(`...+${value.length - 6}`);
    return `[${items.join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 5);
    const body = entries.map(([k, v]) => `${k}: ${formatMatrixValue(v, depth + 1)}`);
    if (Object.keys(value as Record<string, unknown>).length > 5) body.push("...");
    return `{${body.join(", ")}}`;
  }
  return redactSecretsText(String(value));
}

function escapeMarkdownCell(text: string): string {
  return redactSecretsText(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function countCoveredPairs(rows: number[][], numAxes: number): number {
  const seen = new Set<string>();
  for (const row of rows) {
    for (let i = 0; i < numAxes; i++) {
      const vi = row[i];
      if (vi === undefined) continue;
      for (let j = i + 1; j < numAxes; j++) {
        const vj = row[j];
        if (vj === undefined) continue;
        seen.add(`${i}:${vi}|${j}:${vj}`);
      }
    }
  }
  return seen.size;
}

export function generateMatrixCells(
  factors: Record<string, unknown[]>,
  maxCellsInput?: number,
): {
  axes: string[];
  mode: "cartesian" | "pairwise";
  fullCombinations: number;
  cells: Array<Record<string, unknown>>;
  pairCoverage: { covered: number; total: number; complete: boolean };
} {
  if (!factors || typeof factors !== "object" || Array.isArray(factors)) {
    throw new Error("probe.matrix() requires a factors object mapping axisName -> non-empty array");
  }
  const axes = Object.keys(factors);
  if (axes.length === 0) {
    throw new Error("probe.matrix() requires at least one factor axis");
  }
  const domains: unknown[][] = [];
  for (const axis of axes) {
    const vals = factors[axis];
    if (!Array.isArray(vals) || vals.length === 0) {
      throw new Error(`probe.matrix() factor axis '${axis}' must be a non-empty array`);
    }
    domains.push(vals);
  }

  const maxCells = Math.max(
    1,
    Math.min(MATRIX_HARD_MAX_CELLS, Math.floor(Number(maxCellsInput) || MATRIX_DEFAULT_MAX_CELLS)),
  );

  let fullCombinations = 1;
  for (const d of domains) fullCombinations *= d.length;

  let totalPairs = 0;
  for (let i = 0; i < domains.length; i++) {
    for (let j = i + 1; j < domains.length; j++) {
      totalPairs += domains[i]!.length * domains[j]!.length;
    }
  }

  const materialize = (indexRows: number[][]): Array<Record<string, unknown>> =>
    indexRows.map((row) => {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < axes.length; i++) {
        obj[axes[i]!] = domains[i]![row[i]!]!;
      }
      return obj;
    });

  // Single axis
  if (axes.length === 1) {
    const take = Math.min(domains[0]!.length, maxCells);
    const rows = Array.from({ length: take }, (_, i) => [i]);
    return {
      axes,
      mode: fullCombinations <= MATRIX_CARTESIAN_THRESHOLD ? "cartesian" : "pairwise",
      fullCombinations,
      cells: materialize(rows),
      pairCoverage: { covered: 0, total: 0, complete: true },
    };
  }

  // Small Cartesian product (<= 16 combinations): run full Cartesian product deterministically
  if (fullCombinations <= MATRIX_CARTESIAN_THRESHOLD) {
    let rows: number[][] = [[]];
    for (const d of domains) {
      const next: number[][] = [];
      for (const r of rows) {
        for (let vi = 0; vi < d.length; vi++) next.push([...r, vi]);
      }
      rows = next;
    }
    const capped = rows.slice(0, maxCells);
    const covered = countCoveredPairs(capped, axes.length);
    return {
      axes,
      mode: "cartesian",
      fullCombinations,
      cells: materialize(capped),
      pairCoverage: { covered, total: totalPairs, complete: covered === totalPairs },
    };
  }

  // Deterministic IPOG 2-way pairwise covering array
  const order = axes
    .map((_, idx) => idx)
    .sort((a, b) => domains[b]!.length - domains[a]!.length || a - b);
  const ordSizes = order.map((idx) => domains[idx]!.length);

  // Start with full Cartesian product of the 2 largest axes
  const rows: Array<Array<number | undefined>> = [];
  for (let a = 0; a < ordSizes[0]!; a++) {
    for (let b = 0; b < ordSizes[1]!; b++) {
      rows.push([a, b]);
    }
  }

  const pairKey = (a: number, va: number, b: number, vb: number): string => `${a}:${va}|${b}:${vb}`;

  for (let k = 2; k < order.length; k++) {
    const sizeK = ordSizes[k]!;
    const uncovered = new Set<string>();
    for (let j = 0; j < k; j++) {
      for (let vj = 0; vj < ordSizes[j]!; vj++) {
        for (let vk = 0; vk < sizeK; vk++) {
          uncovered.add(pairKey(j, vj, k, vk));
        }
      }
    }

    // Horizontal growth: extend each existing row with the value covering the most uncovered pairs
    for (const row of rows) {
      let bestV = 0;
      let bestGain = -1;
      for (let vk = 0; vk < sizeK; vk++) {
        let gain = 0;
        for (let j = 0; j < k; j++) {
          const vj = row[j];
          if (vj !== undefined && uncovered.has(pairKey(j, vj, k, vk))) gain++;
        }
        if (gain > bestGain) {
          bestGain = gain;
          bestV = vk;
        }
      }
      row.push(bestV);
      for (let j = 0; j < k; j++) {
        const vj = row[j];
        if (vj !== undefined) uncovered.delete(pairKey(j, vj, k, bestV));
      }
    }

    // Vertical growth: cover all remaining uncovered pairs with minimal new partial rows
    const newRows: Array<Array<number | undefined>> = [];
    for (let j = 0; j < k; j++) {
      for (let vj = 0; vj < ordSizes[j]!; vj++) {
        for (let vk = 0; vk < sizeK; vk++) {
          const pk = pairKey(j, vj, k, vk);
          if (!uncovered.has(pk)) continue;

          let chosenRow: Array<number | undefined> | undefined;
          let bestExtra = -1;
          for (const nr of newRows) {
            if (nr[k] !== vk) continue;
            if (nr[j] !== undefined && nr[j] !== vj) continue;
            let extra = 0;
            if (nr[j] === undefined) {
              if (uncovered.has(pk)) extra++;
            }
            if (extra > bestExtra) {
              bestExtra = extra;
              chosenRow = nr;
            }
          }

          if (!chosenRow) {
            chosenRow = new Array<number | undefined>(k + 1).fill(undefined);
            chosenRow[k] = vk;
            newRows.push(chosenRow);
          }
          chosenRow[j] = vj;
          uncovered.delete(pk);
        }
      }
    }

    // Fill don't-care slots in newRows deterministically (maximizing any remaining pair coverage, fallback 0)
    for (const nr of newRows) {
      const vk = nr[k]!;
      for (let j = 0; j < k; j++) {
        if (nr[j] !== undefined) continue;
        let bestVal = 0;
        let bestScore = -1;
        for (let vj = 0; vj < ordSizes[j]!; vj++) {
          const score = uncovered.has(pairKey(j, vj, k, vk)) ? 1 : 0;
          if (score > bestScore) {
            bestScore = score;
            bestVal = vj;
          }
        }
        nr[j] = bestVal;
        uncovered.delete(pairKey(j, bestVal, k, vk));
      }
      rows.push(nr);
    }
  }

  // Un-permute back to original axis declaration order
  let finalRows: number[][] = rows.map((r) => {
    const orig = new Array<number>(axes.length);
    for (let pos = 0; pos < order.length; pos++) {
      orig[order[pos]!] = r[pos] ?? 0;
    }
    return orig;
  });

  // If exceeding maxCells, greedily keep the maxCells rows that maximize total 2-way pair coverage
  if (finalRows.length > maxCells) {
    const covered = new Set<string>();
    const remaining = [...finalRows];
    const picked: number[][] = [];
    while (picked.length < maxCells && remaining.length > 0) {
      let bestIdx = 0;
      let bestGain = -1;
      for (let rIdx = 0; rIdx < remaining.length; rIdx++) {
        const r = remaining[rIdx]!;
        let gain = 0;
        for (let i = 0; i < axes.length; i++) {
          for (let j = i + 1; j < axes.length; j++) {
            if (!covered.has(`${i}:${r[i]}|${j}:${r[j]}`)) gain++;
          }
        }
        if (gain > bestGain) {
          bestGain = gain;
          bestIdx = rIdx;
        }
      }
      const chosen = remaining.splice(bestIdx, 1)[0]!;
      picked.push(chosen);
      for (let i = 0; i < axes.length; i++) {
        for (let j = i + 1; j < axes.length; j++) {
          covered.add(`${i}:${chosen[i]}|${j}:${chosen[j]}`);
        }
      }
    }
    finalRows = picked;
  }

  const coveredCount = countCoveredPairs(finalRows, axes.length);
  return {
    axes,
    mode: "pairwise",
    fullCombinations,
    cells: materialize(finalRows),
    pairCoverage: { covered: coveredCount, total: totalPairs, complete: coveredCount === totalPairs },
  };
}

function isPythonExpressionSource(src: string): boolean {
  const t = src.trim();
  return /^lambda\b/.test(t) || /^def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(t);
}

function parseMatrixTarget(
  target: string,
  cwd: string,
  restricted = false,
):
  | { kind: "inline"; code: string; label: string }
  | { kind: "js_file"; absPath: string; relPath: string; symbol: string; label: string }
  | { kind: "py_file"; absPath: string; relPath: string; symbol: string; label: string } {
  const trimmed = target.trim();
  if (!trimmed) throw new Error("probe.matrix() requires a non-empty target ('path::fn' or inline function)");

  const sepIdx = trimmed.indexOf("::");
  const looksInline =
    sepIdx < 0
    || /^\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/.test(trimmed)
    || trimmed.includes("\n");

  if (looksInline) {
    return { kind: "inline", code: trimmed, label: "inline" };
  }

  const rawPath = trimmed.slice(0, sepIdx).trim();
  const symbol = trimmed.slice(sepIdx + 2).trim();
  if (!rawPath || !symbol) {
    throw new Error(`Invalid probe.matrix target '${target}' (expected 'path/to/mod.ts::fnName')`);
  }
  if (!MATRIX_VALID_IDENT_RE.test(symbol)) {
    throw new Error(`Invalid probe.matrix symbol name: ${symbol}`);
  }
  if (isSecretWorkspacePath(rawPath) || isDotGitInternalPath(rawPath) || isSensitiveSystemPath(rawPath)) {
    throw new Error(`Refused secret/credential path in probe.matrix: ${rawPath}`);
  }

  const cwdCanon = canonicalDir(cwd);
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwdCanon, rawPath);
  if (isSecretWorkspacePath(candidate) || isDotGitInternalPath(candidate) || isSensitiveSystemPath(candidate)) {
    throw new Error(`Refused secret/credential path in probe.matrix: ${rawPath}`);
  }
  const resolvedFile = existsSync(candidate) ? candidate : (resolveExtensionlessFile(candidate) ?? candidate);
  if (!existsSync(resolvedFile)) {
    throw new Error(`probe.matrix target file not found: ${rawPath}`);
  }
  const absPath = canonicalDir(resolvedFile);
  if (isSecretWorkspacePath(absPath) || isDotGitInternalPath(absPath) || isSensitiveSystemPath(absPath)) {
    throw new Error(`Refused secret/credential path in probe.matrix: ${rawPath}`);
  }
  if (restricted && !isPathInside(absPath, cwdCanon)) {
    throw new Error(`probe.matrix target escapes workspace root: ${rawPath}`);
  }
  const relPath = relative(cwdCanon, absPath).replace(/\\/g, "/");
  const ext = extname(absPath).toLowerCase();
  if (ext === ".py") {
    return { kind: "py_file", absPath, relPath, symbol, label: `${relPath}::${symbol}` };
  }
  return { kind: "js_file", absPath, relPath, symbol, label: `${relPath}::${symbol}` };
}

function readGitSourceForMatrix(cwd: string, relPath: string, baseRef: string): string {
  try {
    return execFileSync("git", ["show", `${baseRef}:${relPath}`], {
      cwd,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: any) {
    const msg = err?.stderr ? String(err.stderr).trim() : (err instanceof Error ? err.message : String(err));
    throw new Error(`git show ${baseRef}:${relPath} failed: ${msg}`);
  }
}

function prepareJsModuleSourceForMatrix(source: string, absPath: string, symbol: string): string {
  return buildVirtualPrivateSymbolModule(source, absPath, symbol);
}

const MATRIX_JS_WORKER_SCRIPT = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { registerHooks } = require("node:module");
const { readFileSync } = require("node:fs");
const { dirname, extname } = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");

const {
  sab,
  mode,
  afterCode,
  beforeCode,
  absPath,
  symbol,
  axes,
  cells,
  mapArgsCode,
  checkCode,
  spread,
} = workerData;

const rpcCtrl = new Int32Array(sab, 0, 2);
const rpcBuf = new Uint8Array(sab, 8);
const dec = new TextDecoder();

function hostRpc(op, payload) {
  Atomics.store(rpcCtrl, 0, 0);
  parentPort.postMessage({ __rpc: true, op, ...payload });
  Atomics.wait(rpcCtrl, 0, 0);
  const status = Atomics.load(rpcCtrl, 0);
  const byteLen = Atomics.load(rpcCtrl, 1);
  const parsed = JSON.parse(dec.decode(rpcBuf.subarray(0, byteLen)));
  if (status === 2) throw new Error(parsed.error || ("host rpc failed: " + op));
  return parsed.value;
}

const AFTER_URL = "jeito-matrix://after/" + encodeURIComponent(absPath || "inline.mjs");
const BEFORE_URL = "jeito-matrix://before/" + encodeURIComponent(absPath || "inline.mjs");
const STYLE_EXTS = new Set([".css", ".scss", ".sass", ".less", ".styl"]);
const BINARY_EXTS = new Set([".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".avif", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp4", ".webm", ".mp3", ".wav", ".pdf", ".wasm"]);

if (typeof registerHooks === "function") {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === AFTER_URL || specifier === BEFORE_URL) {
        return { url: specifier, shortCircuit: true };
      }
      if ((context.parentURL === AFTER_URL || context.parentURL === BEFORE_URL) && absPath) {
        const realParent = pathToFileURL(absPath).href;
        try {
          return nextResolve(specifier, { ...context, parentURL: realParent });
        } catch (err) {
          const resolved = hostRpc("resolveAlias", { specifier, parentDir: dirname(absPath) });
          if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
          throw err;
        }
      }
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (context.parentURL && context.parentURL.startsWith("file:")) {
          const resolved = hostRpc("resolveAlias", { specifier, parentDir: dirname(fileURLToPath(context.parentURL)) });
          if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
        }
        throw err;
      }
    },
    load(url, context, nextLoad) {
      if (url === AFTER_URL) return { format: "module", source: afterCode, shortCircuit: true };
      if (url === BEFORE_URL) return { format: "module", source: beforeCode, shortCircuit: true };
      if (url.startsWith("file:")) {
        const fp = fileURLToPath(url.split(/[?#]/)[0]);
        const ext = extname(fp).toLowerCase();
        if (STYLE_EXTS.has(ext) || BINARY_EXTS.has(ext)) {
          return { format: "module", source: hostRpc("assetStub", { filePath: fp }), shortCircuit: true };
        }
        if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".jsx") {
          const raw = readFileSync(fp, "utf8");
          const out = hostRpc("transpile", { source: raw, filePath: fp });
          return { format: "module", source: out, shortCircuit: true };
        }
      }
      return nextLoad(url, context);
    },
  });
}

function compileFnExpr(code, label) {
  if (!code || typeof code !== "string") return null;
  const trimmed = code.trim();
  try {
    const fn = new Function("return (" + trimmed + ");")();
    if (typeof fn === "function") return fn;
  } catch {}
  try {
    const fn = new Function(trimmed + "\nreturn undefined;")();
    if (typeof fn === "function") return fn;
  } catch {}
  throw new Error("probe.matrix " + label + " must evaluate to a function");
}

function cloneSafe(v, depth = 0) {
  if (v === null || v === undefined || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return v.toString() + "n";
  if (depth >= 4) return String(v);
  if (Array.isArray(v)) return v.slice(0, 64).map((x) => cloneSafe(x, depth + 1));
  if (typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v).slice(0, 32)) out[k] = cloneSafe(val, depth + 1);
    return out;
  }
  return String(v);
}

function expectsDestructuredObjectArg(fn) {
  try {
    const src = Function.prototype.toString.call(fn);
    return /^(?:async\s+)?(?:function\b[^(]*)?\(\s*\{/.test(src.trim());
  } catch {
    return false;
  }
}

function resolveTargetFn(mod, sym, isInline) {
  if (isInline) {
    if (typeof mod.default === "function") return mod.default;
    for (const v of Object.values(mod)) if (typeof v === "function") return v;
    return null;
  }
  if (typeof mod.__jeito_probe_target__ === "function") return mod.__jeito_probe_target__;
  if (sym && typeof mod[sym] === "function") return mod[sym];
  if (typeof mod.default === "function") return mod.default;
  return null;
}

async function evalOne(fn, args) {
  try {
    const res = await fn(...args);
    return {
      threw: false,
      value: cloneSafe(res),
      isNegZero: typeof res === "number" && Object.is(res, -0),
      isNaNVal: typeof res === "number" && Number.isNaN(res),
    };
  } catch (err) {
    const name = err && typeof err === "object" && typeof err.name === "string" ? err.name : "Error";
    const msg = err && typeof err === "object" && typeof err.message === "string" ? err.message : String(err);
    return { threw: true, errorName: name, errorMessage: msg };
  }
}

(async () => {
  try {
    if (mode === "js_helpers_only") {
      const mapFn = mapArgsCode ? compileFnExpr(mapArgsCode, "mapArgs") : null;
      const checkFn = checkCode ? compileFnExpr(checkCode, "check") : null;
      if (mapFn) {
        const mapped = [];
        for (const cell of cells) {
          const a = await mapFn(cell);
          mapped.push(Array.isArray(a) ? a : [a]);
        }
        parentPort.postMessage({ __done: true, ok: true, mappedArgs: mapped });
        return;
      }
      if (checkFn) {
        const checks = [];
        for (const item of cells) {
          try {
            const res = await checkFn(item.inputs, item.output, { threw: item.threw, error: item.error });
            if (res === false) checks.push("check failed");
            else if (typeof res === "string" && res.trim()) checks.push(res.trim());
            else checks.push(null);
          } catch (e) {
            checks.push("check threw: " + (e && e.message ? e.message : String(e)));
          }
        }
        parentPort.postMessage({ __done: true, ok: true, checks });
        return;
      }
      parentPort.postMessage({ __done: true, ok: true });
      return;
    }

    const isInline = mode === "inline";
    const afterMod = await import(AFTER_URL);
    const fnAfter = resolveTargetFn(afterMod, symbol, isInline);
    if (typeof fnAfter !== "function") {
      throw new Error("Target '" + (symbol || "inline") + "' is not a callable function");
    }
    let fnBefore = null;
    if (beforeCode) {
      const beforeMod = await import(BEFORE_URL);
      fnBefore = resolveTargetFn(beforeMod, symbol, false);
      if (typeof fnBefore !== "function") {
        throw new Error("HEAD target '" + symbol + "' is not a callable function");
      }
    }
    const mapFn = mapArgsCode ? compileFnExpr(mapArgsCode, "mapArgs") : null;
    const checkFn = checkCode ? compileFnExpr(checkCode, "check") : null;
    const useObjectArg = spread === false || (!mapFn && expectsDestructuredObjectArg(fnAfter));

    const results = [];
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      let args;
      if (mapFn) {
        const raw = await mapFn({ ...cell });
        args = Array.isArray(raw) ? raw : [raw];
      } else if (useObjectArg) {
        args = [{ ...cell }];
      } else {
        args = axes.map((k) => cell[k]);
      }
      const afterOut = await evalOne(fnAfter, args);
      const beforeOut = fnBefore ? await evalOne(fnBefore, args) : undefined;
      let checkFailure = null;
      if (checkFn) {
        try {
          const cr = await checkFn({ ...cell }, afterOut.value, {
            threw: afterOut.threw,
            error: afterOut.threw ? (afterOut.errorName + ": " + afterOut.errorMessage) : undefined,
          });
          if (cr === false) checkFailure = "check failed";
          else if (typeof cr === "string" && cr.trim()) checkFailure = cr.trim();
        } catch (ce) {
          checkFailure = "check threw: " + (ce && ce.message ? ce.message : String(ce));
        }
      }
      results.push({ args: cloneSafe(args), afterOut, ...(beforeOut ? { beforeOut } : {}), ...(checkFailure ? { checkFailure } : {}) });
    }
    parentPort.postMessage({ __done: true, ok: true, results });
  } catch (err) {
    parentPort.postMessage({ __done: true, ok: false, error: err && err.message ? err.message : String(err) });
  }
})();
`;

interface RawMatrixEvalOutput {
  threw: boolean;
  value?: unknown;
  errorName?: string;
  errorMessage?: string;
  isNegZero?: boolean;
  isNaNVal?: boolean;
}

interface RawMatrixRowResult {
  args: unknown[];
  afterOut: RawMatrixEvalOutput;
  beforeOut?: RawMatrixEvalOutput;
  checkFailure?: string | null;
}

function runMatrixJsWorker(
  cwd: string,
  workerPayload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<any> {
  const sab = new SharedArrayBuffer(MATRIX_WORKER_RPC_SAB_BYTES);
  const rpcCtrl = new Int32Array(sab, 0, 2);
  const rpcBuf = new Uint8Array(sab, 8);
  const enc = new TextEncoder();

  const cwdReal = canonicalDir(cwd);
  const nodeExecDir = canonicalDir(dirname(process.execPath));
  const readAllowDirs = new Set<string>([cwdReal, nodeExecDir]);
  let curDir = cwdReal;
  for (let up = 0; up < 6; up++) {
    const nm = join(curDir, "node_modules");
    if (existsSync(nm)) readAllowDirs.add(canonicalDir(nm));
    const parent = dirname(curDir);
    if (!parent || parent === curDir) break;
    curDir = parent;
  }
  const stripFlags = process.execArgv.filter(
    (f) => f === "--experimental-strip-types" || f === "--no-experimental-strip-types",
  );
  const workerExecArgv: string[] = ["--no-warnings", ...stripFlags, "--permission"];
  for (const dir of readAllowDirs) {
    workerExecArgv.push(`--allow-fs-read=${dir}`, `--allow-fs-read=${join(dir, "*")}`);
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    const worker = new Worker(MATRIX_JS_WORKER_SCRIPT, {
      eval: true,
      env: {
        NODE_ENV: "test",
        PATH: process.env.PATH ?? "",
        HOME: tmpdir(),
      },
      execArgv: workerExecArgv,
      workerData: { ...workerPayload, sab },
    });

    const finish = (res: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      worker.terminate().catch(() => {});
      resolvePromise(res);
    };

    const onAbort = () => finish({ ok: false, error: "probe.matrix aborted" });
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish({ ok: false, error: `probe.matrix timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    worker.on("message", (msg: any) => {
      if (msg && msg.__rpc) {
        let status = 1;
        let body: string;
        try {
          if (msg.op === "resolveAlias") {
            const resolved = resolveAliasOrExtensionless(String(msg.specifier ?? ""), String(msg.parentDir ?? cwdReal));
            body = JSON.stringify({ value: resolved });
          } else if (msg.op === "transpile") {
            const out = transpileTsxSource(String(msg.source ?? ""), String(msg.filePath ?? "mod.ts"));
            body = JSON.stringify({ value: out });
          } else if (msg.op === "assetStub") {
            const stub = createAssetStubSource(String(msg.filePath ?? "asset.css"));
            body = JSON.stringify({ value: stub });
          } else {
            status = 2;
            body = JSON.stringify({ error: `Unknown rpc op: ${msg.op}` });
          }
        } catch (err) {
          status = 2;
          body = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
        }
        const encoded = enc.encode(body);
        if (encoded.byteLength > rpcBuf.byteLength) {
          status = 2;
          const errEnc = enc.encode(JSON.stringify({ error: "RPC response exceeded buffer" }));
          rpcBuf.set(errEnc, 0);
          Atomics.store(rpcCtrl, 1, errEnc.byteLength);
        } else {
          rpcBuf.set(encoded, 0);
          Atomics.store(rpcCtrl, 1, encoded.byteLength);
        }
        Atomics.store(rpcCtrl, 0, status);
        Atomics.notify(rpcCtrl, 0, 1);
        return;
      }
      if (msg && msg.__done) {
        finish(msg);
      }
    });

    worker.once("error", (err) => finish({ ok: false, error: err.message }));
    worker.once("exit", (code) => {
      if (!settled) finish({ ok: false, error: `probe.matrix worker exited unexpectedly (code ${code})` });
    });
  });
}

const MATRIX_PYTHON_RUNNER_SCRIPT = [
  "import importlib.util, inspect, json, math, os, sys, types",
  "payload = json.loads(sys.stdin.read())",
  "cwd = payload['cwd']",
  "abs_path = payload['absPath']",
  "symbol = payload['symbol']",
  "axes = payload['axes']",
  "cells = payload['cells']",
  "pre_args = payload.get('preArgs')",
  "map_py = payload.get('mapPy')",
  "check_py = payload.get('checkPy')",
  "before_src = payload.get('beforeSource')",
  "sys.path.insert(0, cwd)",
  "mod_dir = os.path.dirname(abs_path)",
  "if mod_dir not in sys.path: sys.path.insert(1, mod_dir)",
  "def load_file_mod(path, name):",
  "    spec = importlib.util.spec_from_file_location(name, path)",
  "    mod = importlib.util.module_from_spec(spec)",
  "    spec.loader.exec_module(mod)",
  "    return mod",
  "def load_src_mod(src, path, name):",
  "    mod = types.ModuleType(name)",
  "    mod.__file__ = path",
  "    exec(compile(src, path + ' (HEAD)', 'exec'), mod.__dict__)",
  "    return mod",
  "def compile_py_fn(code):",
  "    if not code: return None",
  "    t = code.strip()",
  "    if t.startswith('lambda'): return eval(t, {'__builtins__': __builtins__})",
  "    ns = {}",
  "    exec(t, {'__builtins__': __builtins__}, ns)",
  "    for v in ns.values():",
  "        if callable(v): return v",
  "    raise ValueError('Python helper did not define a callable')",
  "def to_json_safe(v, depth=0):",
  "    if v is None or isinstance(v, (bool, str, int)): return v",
  "    if isinstance(v, float):",
  "        if math.isnan(v): return {'__jeito_num__': 'NaN'}",
  "        if math.isinf(v): return {'__jeito_num__': 'Infinity' if v > 0 else '-Infinity'}",
  "        if v == 0.0 and math.copysign(1.0, v) < 0: return {'__jeito_num__': '-0'}",
  "        return v",
  "    if depth >= 4: return repr(v)",
  "    if isinstance(v, (list, tuple)): return [to_json_safe(x, depth+1) for x in v[:64]]",
  "    if isinstance(v, dict): return {str(k): to_json_safe(val, depth+1) for k, val in list(v.items())[:32]}",
  "    return repr(v)",
  "def eval_one(fn, args):",
  "    try:",
  "        val = fn(*args)",
  "        is_nz = isinstance(val, float) and val == 0.0 and math.copysign(1.0, val) < 0",
  "        is_nan = isinstance(val, float) and math.isnan(val)",
  "        return {'threw': False, 'value': to_json_safe(val), 'isNegZero': is_nz, 'isNaNVal': is_nan}",
  "    except Exception as e:",
  "        return {'threw': True, 'errorName': type(e).__name__, 'errorMessage': str(e)}",
  "try:",
  "    after_mod = load_file_mod(abs_path, '_jeito_matrix_after')",
  "    fn_after = getattr(after_mod, symbol, None)",
  "    if not callable(fn_after): raise AttributeError(f\"Target '{symbol}' is not callable\")",
  "    fn_before = None",
  "    if before_src is not None:",
  "        before_mod = load_src_mod(before_src, abs_path, '_jeito_matrix_before')",
  "        fn_before = getattr(before_mod, symbol, None)",
  "        if not callable(fn_before): raise AttributeError(f\"HEAD target '{symbol}' is not callable\")",
  "    map_fn = compile_py_fn(map_py) if map_py else None",
  "    check_fn = compile_py_fn(check_py) if check_py else None",
  "    results = []",
  "    for idx, cell in enumerate(cells):",
  "        if pre_args is not None:",
  "            args = pre_args[idx]",
  "        elif map_fn is not None:",
  "            raw = map_fn(dict(cell))",
  "            args = list(raw) if isinstance(raw, (list, tuple)) else [raw]",
  "        else:",
  "            args = [cell[k] for k in axes]",
  "        after_out = eval_one(fn_after, args)",
  "        before_out = eval_one(fn_before, args) if fn_before is not None else None",
  "        check_fail = None",
  "        if check_fn is not None:",
  "            try:",
  "                cr = check_fn(dict(cell), after_out.get('value'))",
  "                if cr is False: check_fail = 'check failed'",
  "                elif isinstance(cr, str) and cr.strip(): check_fail = cr.strip()",
  "            except Exception as ce:",
  "                check_fail = 'check threw: ' + str(ce)",
  "        row = {'args': to_json_safe(args), 'afterOut': after_out}",
  "        if before_out is not None: row['beforeOut'] = before_out",
  "        if check_fail is not None: row['checkFailure'] = check_fail",
  "        results.append(row)",
  "    print(json.dumps({'ok': True, 'results': results}))",
  "except Exception as err:",
  "    print(json.dumps({'ok': False, 'error': type(err).__name__ + ': ' + str(err)}))",
].join("\n");

function decodePythonSpecialNumbers(v: unknown): unknown {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const rec = v as Record<string, unknown>;
    if (typeof rec.__jeito_num__ === "string" && Object.keys(rec).length === 1) {
      if (rec.__jeito_num__ === "NaN") return NaN;
      if (rec.__jeito_num__ === "Infinity") return Infinity;
      if (rec.__jeito_num__ === "-Infinity") return -Infinity;
      if (rec.__jeito_num__ === "-0") return -0;
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(rec)) out[k] = decodePythonSpecialNumbers(val);
    return out;
  }
  if (Array.isArray(v)) return v.map(decodePythonSpecialNumbers);
  return v;
}

function buildDarwinReadOnlySandboxProfile(cwdCanon: string): string {
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write* (literal \"/dev/null\"))",
    `(deny file-write* (subpath "${escapeSbplString(cwdCanon)}"))`,
  ].join("\n");
}

function runMatrixPythonSubprocess(
  cwd: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<any> {
  const cwdCanon = canonicalDir(cwd);
  const pyBin = resolvePythonBin(cwdCanon);
  const args = ["-B", "-c", MATRIX_PYTHON_RUNNER_SCRIPT];
  const useDarwinSandbox = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
  const spawnCmd = useDarwinSandbox ? "/usr/bin/sandbox-exec" : pyBin;
  const spawnArgs = useDarwinSandbox
    ? ["-p", buildDarwinReadOnlySandboxProfile(cwdCanon), pyBin, ...args]
    : args;

  return new Promise((resolvePromise) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd: cwdCanon,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", NO_COLOR: "1" },
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      resolvePromise({ ok: false, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const finish = (res: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(res);
    };

    const onAbort = () => { killTree(); finish({ ok: false, error: "probe.matrix python aborted" }); };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killTree();
      finish({ ok: false, error: `probe.matrix python timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (c: Buffer | string) => {
      if (stdout.length < 1024 * 1024) stdout += typeof c === "string" ? c : c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer | string) => {
      if (stderr.length < 256 * 1024) stderr += typeof c === "string" ? c : c.toString("utf8");
    });
    child.once("error", (err) => finish({ ok: false, error: err.message }));
    child.once("close", (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      const lastLine = lines[lines.length - 1] ?? "";
      try {
        const parsed = JSON.parse(lastLine);
        if (Array.isArray(parsed.results)) {
          for (const row of parsed.results) {
            if (row.afterOut && "value" in row.afterOut) {
              row.afterOut.value = decodePythonSpecialNumbers(row.afterOut.value);
            }
            if (row.beforeOut && "value" in row.beforeOut) {
              row.beforeOut.value = decodePythonSpecialNumbers(row.beforeOut.value);
            }
          }
        }
        finish(parsed);
      } catch {
        finish({
          ok: false,
          error: redactSecretsText(stderr.trim() || stdout.trim() || `python exited with code ${code}`),
        });
      }
    });

    try {
      child.stdin?.end(JSON.stringify(payload), "utf8");
    } catch {}
  });
}

function scanOutputValueAnomalies(
  val: unknown,
  isNegZeroHint = false,
  isNaNHint = false,
  depth = 0,
): Array<{ kind: ProbeMatrixAnomalyKind; detail: string }> {
  const found: Array<{ kind: ProbeMatrixAnomalyKind; detail: string }> = [];
  if (typeof val === "number") {
    if (isNegZeroHint || Object.is(val, -0)) found.push({ kind: "NEG_ZERO", detail: "returned -0" });
    if (isNaNHint || Number.isNaN(val)) found.push({ kind: "NAN_OUTPUT", detail: "returned NaN" });
    return found;
  }
  if (typeof val === "string") {
    const rep = MATRIX_REPEATED_TOKEN_RE.exec(val);
    if (rep) {
      found.push({ kind: "REPEATED_TOKEN", detail: `repeated token '${rep[0]}'` });
    }
    if (MATRIX_STRINGIFIED_NULLISH_RE.test(val)) {
      found.push({ kind: "STRINGIFIED_NULLISH", detail: `stringified nullish token in ${JSON.stringify(val.slice(0, 60))}` });
    }
    return found;
  }
  if (!val || typeof val !== "object" || depth >= 3) return found;
  if (Array.isArray(val)) {
    for (const item of val.slice(0, 16)) {
      found.push(...scanOutputValueAnomalies(item, false, false, depth + 1));
    }
    return found;
  }
  for (const v of Object.values(val as Record<string, unknown>).slice(0, 16)) {
    found.push(...scanOutputValueAnomalies(v, false, false, depth + 1));
  }
  return found;
}

function normalizeZeroForDiff(v: unknown, depth = 0): unknown {
  if (typeof v === "number") return v === 0 ? 0 : v;
  if (!v || typeof v !== "object" || depth >= 4) return v;
  if (Array.isArray(v)) return v.map((x) => normalizeZeroForDiff(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = normalizeZeroForDiff(val, depth + 1);
  }
  return out;
}

function classifyBaseDiffDelta(
  head: RawMatrixEvalOutput,
  wt: RawMatrixEvalOutput,
): ProbeMatrixDeltaKind | undefined {
  if (head.threw && !wt.threw) return "FIXED_THROW";
  if (!head.threw && wt.threw) return "NEW_THROW";
  if (head.threw && wt.threw) {
    if ((head.errorName ?? "") !== (wt.errorName ?? "") || (head.errorMessage ?? "") !== (wt.errorMessage ?? "")) {
      return "ERROR_CHANGED";
    }
    return undefined;
  }
  const hNz = Boolean(head.isNegZero || (typeof head.value === "number" && Object.is(head.value, -0)));
  const wNz = Boolean(wt.isNegZero || (typeof wt.value === "number" && Object.is(wt.value, -0)));
  if (hNz !== wNz && head.value === 0 && wt.value === 0) return "SIGN_ZERO_CHANGED";
  if (isDeepStrictEqual(head.value, wt.value)) return undefined;
  if (isDeepStrictEqual(normalizeZeroForDiff(head.value), normalizeZeroForDiff(wt.value))) {
    return "SIGN_ZERO_CHANGED";
  }
  return "VALUE_CHANGED";
}

export function formatProbeMatrixMarkdown(res: Omit<ProbeMatrixResult, "text">): string {
  const covText = res.pairCoverage.total > 0
    ? ` · 2-way ${res.pairCoverage.covered}/${res.pairCoverage.total}`
    : "";
  const anomText = res.anomalies.length > 0
    ? ` · ${res.anomalies.length} anomal${res.anomalies.length === 1 ? "y" : "ies"}`
    : " · clean";
  const diffText = typeof res.diffCount === "number" ? ` · ${res.diffCount} HEAD diffs` : "";
  const header = `### probe.matrix: \`${escapeMarkdownCell(res.target)}\` (${res.totalCells}/${res.fullCombinations} ${res.mode}${covText}${anomText}${diffText} · ${res.durationMs}ms)`;
  const hasHead = res.cells.some((c) => c.headOutputDisplay !== undefined);

  const cols = ["#", ...res.axes, ...(hasHead ? ["HEAD", "Worktree"] : ["Output"]), "Flag"];
  const lines: string[] = [
    header,
    "",
    `| ${cols.map(escapeMarkdownCell).join(" | ")} |`,
    `| ${cols.map(() => "---").join(" | ")} |`,
  ];

  for (const cell of res.cells) {
    const axisVals = res.axes.map((ax) => escapeMarkdownCell(formatMatrixValue(cell.inputs[ax])));
    const wtDisp = escapeMarkdownCell(cell.outputDisplay);
    const flag = cell.anomaly ? escapeMarkdownCell(cell.anomaly) : "";
    if (hasHead) {
      const hdDisp = escapeMarkdownCell(cell.headOutputDisplay ?? "");
      lines.push(`| ${cell.index + 1} | ${axisVals.join(" | ")} | ${hdDisp} | ${wtDisp} | ${flag} |`);
    } else {
      lines.push(`| ${cell.index + 1} | ${axisVals.join(" | ")} | ${wtDisp} | ${flag} |`);
    }
  }

  if (res.anomalies.length > 0) {
    lines.push("", "Anomalies:");
    for (const a of res.anomalies.slice(0, 12)) {
      const inp = Object.entries(a.inputs).map(([k, v]) => `${k}=${formatMatrixValue(v)}`).join(", ");
      lines.push(`- #${a.cellIndex + 1} (${inp}): [${a.kind}] ${redactSecretsText(a.detail)}`);
    }
    if (res.anomalies.length > 12) {
      lines.push(`- ... +${res.anomalies.length - 12} more`);
    }
  }

  return redactSecretsText(lines.join("\n"));
}

export async function runProbeMatrix(
  targetInput: string | ((...args: any[]) => unknown),
  factors: Record<string, unknown[]>,
  opts: ProbeMatrixOptions = {},
  signal?: AbortSignal,
): Promise<ProbeMatrixResult> {
  const started = performance.now();
  const targetStr = typeof targetInput === "function" ? targetInput.toString() : String(targetInput ?? "");
  const cwd = canonicalDir(opts.cwd || process.cwd());
  const timeoutMs = Math.max(
    250,
    Math.min(MATRIX_MAX_TIMEOUT_MS, Math.floor(Number(opts.timeoutMs) || MATRIX_DEFAULT_TIMEOUT_MS)),
  );
  const mapArgsStr = typeof opts.mapArgs === "function"
    ? opts.mapArgs.toString()
    : (typeof opts.mapArgs === "string" && opts.mapArgs.trim() ? opts.mapArgs.trim() : undefined);
  const checkStr = typeof opts.check === "function"
    ? opts.check.toString()
    : (typeof opts.check === "string" && opts.check.trim() ? opts.check.trim() : undefined);

  try {
    const grid = generateMatrixCells(factors, opts.maxCells);
    const parsedTarget = parseMatrixTarget(targetStr, cwd, isRestrictedReadOnlyContext(opts));
    const baseRef = typeof opts.baseRef === "string" && opts.baseRef.trim() ? opts.baseRef.trim() : "HEAD";

    let rawRows: RawMatrixRowResult[];

    if (parsedTarget.kind === "py_file") {
      let beforeSource: string | undefined;
      if (opts.baseDiff) {
        beforeSource = typeof opts.beforeSource === "string"
          ? opts.beforeSource
          : readGitSourceForMatrix(cwd, parsedTarget.relPath, baseRef);
      }
      let preArgs: unknown[][] | undefined;
      let mapPy: string | undefined;
      if (mapArgsStr) {
        if (isPythonExpressionSource(mapArgsStr)) {
          mapPy = mapArgsStr;
        } else {
          const helperRes = await runMatrixJsWorker(cwd, {
            mode: "js_helpers_only",
            cells: grid.cells,
            mapArgsCode: mapArgsStr,
          }, timeoutMs, signal);
          if (!helperRes.ok) throw new Error(helperRes.error || "mapArgs evaluation failed");
          preArgs = helperRes.mappedArgs;
        }
      }
      const checkIsPy = Boolean(checkStr && isPythonExpressionSource(checkStr));
      const pyRes = await runMatrixPythonSubprocess(
        cwd,
        {
          cwd,
          absPath: parsedTarget.absPath,
          symbol: parsedTarget.symbol,
          axes: grid.axes,
          cells: grid.cells,
          ...(preArgs ? { preArgs } : {}),
          ...(mapPy ? { mapPy } : {}),
          ...(checkIsPy ? { checkPy: checkStr } : {}),
          ...(beforeSource !== undefined ? { beforeSource } : {}),
        },
        timeoutMs,
        signal,
      );
      if (!pyRes?.ok || !Array.isArray(pyRes.results)) {
        throw new Error(pyRes?.error || "probe.matrix python execution failed");
      }
      rawRows = pyRes.results;

      if (checkStr && !checkIsPy) {
        const checkInputs = rawRows.map((row, idx) => ({
          inputs: grid.cells[idx]!,
          output: row.afterOut.value,
          threw: row.afterOut.threw,
          error: row.afterOut.threw
            ? `${row.afterOut.errorName || "Error"}: ${row.afterOut.errorMessage || ""}`
            : undefined,
        }));
        const checkRes = await runMatrixJsWorker(cwd, {
          mode: "js_helpers_only",
          cells: checkInputs,
          checkCode: checkStr,
        }, timeoutMs, signal);
        if (!checkRes.ok) throw new Error(checkRes.error || "check evaluation failed");
        const checks: Array<string | null> = checkRes.checks ?? [];
        for (let i = 0; i < rawRows.length; i++) {
          if (checks[i]) rawRows[i]!.checkFailure = checks[i];
        }
      }
    } else if (parsedTarget.kind === "inline") {
      const transpiledInline = transpileTsxSource(`export default (${parsedTarget.code});`, join(cwd, "__jeito_matrix_inline__.ts"));
      const wRes = await runMatrixJsWorker(cwd, {
        mode: "inline",
        afterCode: transpiledInline,
        absPath: join(cwd, "__jeito_matrix_inline__.ts"),
        axes: grid.axes,
        cells: grid.cells,
        mapArgsCode: mapArgsStr,
        checkCode: checkStr,
        spread: opts.spread,
      }, timeoutMs, signal);
      if (!wRes?.ok || !Array.isArray(wRes.results)) {
        throw new Error(wRes?.error || "probe.matrix inline execution failed");
      }
      rawRows = wRes.results;
    } else {
      const afterSrc = readFileSync(parsedTarget.absPath, "utf8");
      const afterCode = prepareJsModuleSourceForMatrix(afterSrc, parsedTarget.absPath, parsedTarget.symbol);
      let beforeCode: string | undefined;
      if (opts.baseDiff) {
        const headSrc = typeof opts.beforeSource === "string"
          ? opts.beforeSource
          : readGitSourceForMatrix(cwd, parsedTarget.relPath, baseRef);
        beforeCode = prepareJsModuleSourceForMatrix(headSrc, parsedTarget.absPath, parsedTarget.symbol);
      }
      const wRes = await runMatrixJsWorker(cwd, {
        mode: "file",
        afterCode,
        beforeCode,
        absPath: parsedTarget.absPath,
        symbol: parsedTarget.symbol,
        axes: grid.axes,
        cells: grid.cells,
        mapArgsCode: mapArgsStr,
        checkCode: checkStr,
        spread: opts.spread,
      }, timeoutMs, signal);
      if (!wRes?.ok || !Array.isArray(wRes.results)) {
        throw new Error(wRes?.error || "probe.matrix execution failed");
      }
      rawRows = wRes.results;
    }

    const anyReturned = rawRows.some((r) => !r.afterOut.threw);
    const anomalies: ProbeMatrixAnomaly[] = [];
    const cells: ProbeMatrixCell[] = [];
    let diffCount = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const row = rawRows[i]!;
      const inputs = redactSecretsValue(grid.cells[i]!);
      const safeArgs = redactSecretsValue(row.args);
      const afterOut = row.afterOut;
      const safeValue = afterOut.threw ? undefined : redactSecretsValue(afterOut.value);
      const safeErrMsg = afterOut.threw
        ? redactSecretsText(`${afterOut.errorName || "Error"}: ${afterOut.errorMessage || ""}`.trim())
        : undefined;
      const outputDisplay = afterOut.threw
        ? `THROWS ${safeErrMsg}`
        : formatMatrixValue(safeValue, 0, Boolean(afterOut.isNegZero));

      const cellAnomKinds: ProbeMatrixAnomalyKind[] = [];
      const cellAnomNotes: string[] = [];
      const addAnom = (kind: ProbeMatrixAnomalyKind, detail: string) => {
        if (!cellAnomKinds.includes(kind)) cellAnomKinds.push(kind);
        const cleanDetail = redactSecretsText(detail);
        cellAnomNotes.push(`${kind}: ${cleanDetail}`);
        anomalies.push({ cellIndex: i, kind, detail: cleanDetail, inputs });
      };

      if (afterOut.threw) {
        addAnom(
          anyReturned ? "THROW_OUTLIER" : "THREW",
          anyReturned ? `${safeErrMsg} (sibling cells return values)` : `${safeErrMsg}`,
        );
      } else {
        const valAnoms = scanOutputValueAnomalies(safeValue, Boolean(afterOut.isNegZero), Boolean(afterOut.isNaNVal));
        for (const va of valAnoms) addAnom(va.kind, va.detail);
      }

      if (row.checkFailure) {
        addAnom("CHECK_FAILED", row.checkFailure);
      }

      let headOutput: unknown;
      let headOutputDisplay: string | undefined;
      let headThrew: boolean | undefined;
      let headError: string | undefined;
      let delta: ProbeMatrixDeltaKind | undefined;

      if (row.beforeOut) {
        headThrew = row.beforeOut.threw;
        headOutput = row.beforeOut.threw ? undefined : redactSecretsValue(row.beforeOut.value);
        headError = row.beforeOut.threw
          ? redactSecretsText(`${row.beforeOut.errorName || "Error"}: ${row.beforeOut.errorMessage || ""}`.trim())
          : undefined;
        headOutputDisplay = row.beforeOut.threw
          ? `THROWS ${headError}`
          : formatMatrixValue(headOutput, 0, Boolean(row.beforeOut.isNegZero));
        delta = classifyBaseDiffDelta(row.beforeOut, afterOut);
        if (delta) {
          diffCount++;
          addAnom("BASE_DIFF", `${delta}: HEAD=${headOutputDisplay} vs WORKTREE=${outputDisplay}`);
        }
      }

      cells.push({
        index: i,
        inputs,
        args: safeArgs,
        output: safeValue,
        outputDisplay,
        threw: afterOut.threw,
        ...(safeErrMsg ? { error: safeErrMsg } : {}),
        ...(afterOut.errorName ? { errorName: redactSecretsText(afterOut.errorName) } : {}),
        ...(afterOut.isNegZero ? { isNegZero: true } : {}),
        ...(row.beforeOut ? {
          headOutput,
          headOutputDisplay,
          headThrew,
          ...(headError ? { headError } : {}),
          ...(delta ? { delta } : {}),
        } : {}),
        ...(cellAnomNotes.length > 0 ? { anomaly: cellAnomNotes.join("; "), anomalies: cellAnomKinds } : {}),
      });
    }

    const durationMs = Number((performance.now() - started).toFixed(2));
    const baseResult: Omit<ProbeMatrixResult, "text"> = {
      ok: true,
      target: parsedTarget.label,
      mode: grid.mode,
      fullCombinations: grid.fullCombinations,
      totalCells: cells.length,
      pairCoverage: grid.pairCoverage,
      axes: grid.axes,
      cells,
      anomalies,
      ...(opts.baseDiff ? { diffCount } : {}),
      durationMs,
    };
    return {
      ...baseResult,
      text: formatProbeMatrixMarkdown(baseResult),
    };
  } catch (err) {
    const durationMs = Number((performance.now() - started).toFixed(2));
    const message = redactSecretsText(err instanceof Error ? err.message : String(err));
    return {
      ok: false,
      target: redactSecretsText(targetStr.slice(0, 120)),
      mode: "cartesian",
      fullCombinations: 0,
      totalCells: 0,
      pairCoverage: { covered: 0, total: 0, complete: false },
      axes: [],
      cells: [],
      anomalies: [],
      durationMs,
      text: `### probe.matrix ERROR: ${message}`,
      error: message,
    };
  }
}

// Re-export Wave I1 unified TS/JS/ESM & Python execution + differential `probe.xray`
export {
  computeTraceDivergence,
  instrumentFunctionForXray,
  isExecutionTraceXrayCall,
  normalizeXrayCallArgs,
  runExecutionXray,
  runProbeXray,
  type ProbeExecutionXrayOptions,
  type ProbeExecutionXrayResult,
  type ProbeXrayOptions,
  type ProbeXrayResult,
  type XrayBranchEvent,
  type XrayCaseTrace,
  type XrayDivergence,
  type XrayEarlyExit,
  type XrayFsRead,
  type XraySkippedCall,
  type XrayTraceStep,
} from "./codemode-xray.ts";

export {
  getLazyDecimal,
  getLazyFastCheck,
  runProbeFuzz,
  runVerifyPerturb,
  type ProbeFuzzOptions,
  type ProbeFuzzResult,
  type VerifyPerturbOptions,
  type VerifyPerturbResult,
} from "./v8-fuzz-and-perturb.ts";

// ---------------------------------------------------------------------------
// Stateful Probe Lifecycle: probe.test({ id }) -> probe.edit(id, patch) -> probe.promote(id, destPath)
// ---------------------------------------------------------------------------

export const PROBE_DRAFTS_STORE_KEY = "__jeito_probe_drafts__";
const PROBE_DRAFT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface ProbeDraftRecord {
  id: string;
  code: string;
  near?: string;
  baseDiff?: boolean;
  runner?: ProbeTestRunner;
  command?: string;
  cwd?: string;
  graduateHint?: string;
  updatedAt: number;
}

export function normalizeProbeDraftId(rawId?: unknown): string {
  const stripped = typeof rawId === "string" ? rawId.trim().replace(/^@?probe:/, "") : "";
  const candidate = stripped || "last";
  if (!PROBE_DRAFT_ID_RE.test(candidate)) {
    throw new Error(`Invalid probe draft id '${candidate}' (use alphanumeric, '.', '_', or '-')`);
  }
  return candidate;
}

export function formatProbeGraduateHint(rawId?: unknown): string {
  const id = normalizeProbeDraftId(rawId);
  return `Graduate: probe.promote(${JSON.stringify(id)}, "<new-spec>") or probe.promote(${JSON.stringify(id)}, "<existing-spec>", { append: true })`;
}

function readDraftMap(sharedStore: CodemodeSharedStore): Record<string, ProbeDraftRecord> {
  const raw = sharedStore.get(PROBE_DRAFTS_STORE_KEY);
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, ProbeDraftRecord>) }
    : {};
}

export function saveProbeDraft(
  sharedStore: CodemodeSharedStore,
  evidenceStore: EvidenceStore | undefined,
  draft: Omit<ProbeDraftRecord, "updatedAt">,
): ProbeDraftRecord {
  const id = normalizeProbeDraftId(draft.id);
  const record: ProbeDraftRecord = {
    id,
    code: String(draft.code ?? ""),
    ...(draft.near ? { near: draft.near } : {}),
    ...(draft.baseDiff !== undefined ? { baseDiff: draft.baseDiff } : {}),
    ...(draft.runner ? { runner: draft.runner } : {}),
    ...(draft.command ? { command: draft.command } : {}),
    ...(draft.cwd ? { cwd: draft.cwd } : {}),
    updatedAt: Date.now(),
  };
  const map = readDraftMap(sharedStore);
  map[id] = record;
  map.last = record;
  sharedStore.set(PROBE_DRAFTS_STORE_KEY, map);
  try {
    evidenceStore?.record({
      kind: "tool",
      tool: "probe",
      explicitId: `probe:${id}`,
      aliases: ["probe:last"],
      trust: "tool",
      payload: record.code,
      label: draft.near ? `probe:${id} (${draft.near})` : `probe:${id}`,
    });
  } catch {}
  return record;
}

export function getProbeDraft(
  sharedStore: CodemodeSharedStore,
  evidenceStore: EvidenceStore | undefined,
  rawId?: unknown,
): ProbeDraftRecord | undefined {
  const id = normalizeProbeDraftId(rawId);
  const map = readDraftMap(sharedStore);
  const direct = map[id];
  if (direct && typeof direct.code === "string") return direct;
  if (evidenceStore) {
    try {
      const resolved = evidenceStore.resolveRawText(`probe:${id}`);
      return { id, code: resolved.text, updatedAt: Date.now() };
    } catch {}
  }
  return undefined;
}

export function editProbeDraft(
  sharedStore: CodemodeSharedStore,
  evidenceStore: EvidenceStore | undefined,
  rawId: unknown,
  patch: string | { replaceAll?: Array<[string, string]>; allowMissing?: boolean },
): ProbeDraftRecord {
  const id = normalizeProbeDraftId(rawId);
  const existing = getProbeDraft(sharedStore, evidenceStore, id);
  if (!existing) {
    throw new Error(`Unknown probe draft '${id}'. Run probe.test(code, { id: ${JSON.stringify(id)} }) first.`);
  }
  let nextCode: string;
  if (typeof patch === "string") {
    nextCode = applyCodemodePatchBody(`probe:${id}`, existing.code, patch);
  } else if (patch && typeof patch === "object" && Array.isArray(patch.replaceAll)) {
    nextCode = existing.code;
    for (const pair of patch.replaceAll) {
      if (!Array.isArray(pair) || pair.length < 2) {
        throw new Error("probe.edit replaceAll entries must be [oldText, newText] pairs");
      }
      const [oldStr, newStr] = [String(pair[0]), String(pair[1])];
      if (!oldStr) throw new Error("probe.edit replaceAll target string must be non-empty");
      if (!nextCode.includes(oldStr) && patch.allowMissing !== true) {
        throw new Error(`probe.edit replaceAll target not found in probe:${id}: ${JSON.stringify(oldStr.slice(0, 80))}`);
      }
      nextCode = nextCode.replaceAll(oldStr, newStr);
    }
  } else {
    throw new Error("probe.edit requires a patch string (REPLACE MATCH: / REPLACE N..M:) or { replaceAll: [[old, new], ...] }");
  }
  const saved = saveProbeDraft(sharedStore, evidenceStore, {
    ...existing,
    id: existing.id,
    code: nextCode,
  });
  return { ...saved, graduateHint: formatProbeGraduateHint(saved.id) };
}

export function assertSafeWorkspaceWritePath(
  destPath: string,
  baseCwd: string,
  opts?: { restricted?: boolean; readOnly?: boolean; ctx?: any },
): { absPath: string; relPath: string } {
  const trimmed = String(destPath ?? "").trim();
  if (!trimmed) throw new Error("Destination path must be non-empty");
  if (isSecretWorkspacePath(trimmed) || isDotGitInternalPath(trimmed) || isSensitiveSystemPath(trimmed)) {
    throw new Error(`Refused secret/credential destination path: ${trimmed}`);
  }
  const restricted = typeof opts?.restricted === "boolean"
    ? opts.restricted
    : (typeof opts?.readOnly === "boolean"
      ? opts.readOnly
      : isRestrictedReadOnlyContext(opts?.ctx ?? opts));
  const baseResolved = resolve(baseCwd || process.cwd());
  const baseReal = canonicalDir(baseResolved);
  const basePrefix = baseReal.endsWith(sep) ? baseReal : `${baseReal}${sep}`;
  const baseResPrefix = baseResolved.endsWith(sep) ? baseResolved : `${baseResolved}${sep}`;
  let destAbs: string;
  if (isAbsolute(trimmed)) {
    const resolvedTrimmed = resolve(trimmed);
    if (baseResolved !== baseReal && resolvedTrimmed.startsWith(baseResPrefix)) {
      destAbs = join(baseReal, relative(baseResolved, resolvedTrimmed));
    } else {
      destAbs = resolvedTrimmed;
    }
  } else {
    destAbs = resolve(baseReal, trimmed);
  }
  if (isSecretWorkspacePath(destAbs) || isDotGitInternalPath(destAbs) || isSensitiveSystemPath(destAbs)) {
    throw new Error(`Refused secret/credential destination path: ${trimmed}`);
  }
  const insideWorkspace = destAbs.startsWith(basePrefix);
  if (restricted && !insideWorkspace) {
    throw new Error(`Destination path escapes workspace root: ${trimmed}`);
  }
  // (a) Unconditionally lstat every path segment inside cwd up to & including destAbs
  // (never gated behind existsSync, which misses dangling symlinks!).
  if (insideWorkspace) {
    const rawRel = relative(baseReal, destAbs);
    const segments = rawRel.split(/[\\/]+/).filter(Boolean);
    let cur = baseReal;
    for (const seg of segments) {
      cur = join(cur, seg);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) {
          throw new Error(`Refused symlink destination path: ${trimmed}`);
        }
      } catch (err: any) {
        if (err?.code === "ENOENT") break;
        throw err;
      }
    }
  }
  try {
    const st = lstatSync(destAbs);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink destination path: ${trimmed}`);
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  // (b) Canonicalize nearest existing ancestor, verify canonDest stays strictly inside baseReal + sep,
  // and check isSecretWorkspacePath on BOTH rawDest and relative(baseReal, canonDest).
  let anc = dirname(destAbs);
  while (anc && anc !== baseReal) {
    try {
      lstatSync(anc);
      break;
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
      const parent = dirname(anc);
      if (parent === anc) break;
      anc = parent;
    }
  }
  const ancReal = canonicalDir(anc);
  if (restricted && ancReal !== baseReal && !ancReal.startsWith(basePrefix)) {
    throw new Error(`Destination path traverses symlink outside workspace root: ${trimmed}`);
  }
  const canonDest = join(ancReal, relative(anc, destAbs));
  if (restricted && !canonDest.startsWith(basePrefix)) {
    throw new Error(`Destination path escapes workspace root: ${trimmed}`);
  }
  const canonInside = canonDest.startsWith(basePrefix);
  const canonRel = canonInside ? relative(baseReal, canonDest) : canonDest;
  if (isSecretWorkspacePath(canonRel) || isSecretWorkspacePath(canonDest) || isDotGitInternalPath(canonDest) || isSensitiveSystemPath(canonDest)) {
    throw new Error(`Refused secret/credential destination path: ${trimmed}`);
  }
  return { absPath: canonDest, relPath: canonRel };
}

interface ParsedJsImportBlock {
  startLine: number;
  endLine: number; // exclusive
  raw: string;
  norm: string;
  isTypeOnly: boolean;
  specifier?: string;
  defaultLocal?: string;
  namespaceLocal?: string;
  named: Array<{ raw: string; local: string }>;
  sideEffectOnly: boolean;
  stmtStart?: number;
  stmtEnd?: number;
  attributesRaw?: string;
  attributesNorm?: string;
  namedOpenBracePos?: number;
  namedCloseBracePos?: number;
  lastNamedElementStart?: number;
  lastNamedElementEnd?: number;
  defaultInsertPos?: number;
}

function parseJsImportBlocks(lines: string[]): { blocks: ParsedJsImportBlock[]; bodyStartLine: number } {
  const blocks: ParsedJsImportBlock[] = [];
  let i = 0;
  let lastImportEnd = 0;
  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (
      trimmed === ""
      || trimmed.startsWith("//")
      || trimmed.startsWith("#!")
      || trimmed === '"use strict";'
      || trimmed === "'use strict';"
    ) {
      i++;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      while (i < lines.length && !lines[i]!.includes("*/")) i++;
      i++;
      continue;
    }
    if (/^import(?:\s|$|\{|\"|\'|\*)/.test(trimmed) && !/^import\s*\(/.test(trimmed) && !/^import\s*\./.test(trimmed)) {
      const startLine = i;
      let acc = lines[i]!;
      let braceDepth = 0;
      const countBraces = (s: string) => {
        for (const ch of s) {
          if (ch === "{") braceDepth++;
          else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
        }
      };
      countBraces(acc);
      const isCompleteImport = (text: string) =>
        braceDepth === 0
        && (/\bfrom\s+["'][^"']+["'](?:\s+(?:with|assert)\s*\{[\s\S]*?\})?\s*;?\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)?$/.test(text.trim())
          || /^import\s+["'][^"']+["'](?:\s+(?:with|assert)\s*\{[\s\S]*?\})?\s*;?\s*(?:\/\/.*|\/\*[\s\S]*?\*\/)?$/.test(text.trim()));
      while (!isCompleteImport(acc) && i + 1 < lines.length) {
        i++;
        acc += `\n${lines[i]!}`;
        countBraces(lines[i]!);
      }
      i++;
      lastImportEnd = i;
      const raw = acc;
      const norm = raw.replace(/\s+/g, " ").trim().replace(/;$/, "");
      const sideEffectM = /^import\s+["']([^"']+)["']/.exec(norm);
      if (sideEffectM) {
        blocks.push({
          startLine,
          endLine: i,
          raw,
          norm,
          isTypeOnly: false,
          specifier: sideEffectM[1]!,
          named: [],
          sideEffectOnly: true,
        });
        continue;
      }
      const fromM = /^import\s+(type\s+)?([\s\S]+?)\s+from\s+["']([^"']+)["']/.exec(norm);
      if (!fromM) {
        blocks.push({ startLine, endLine: i, raw, norm, isTypeOnly: false, named: [], sideEffectOnly: false });
        continue;
      }
      const isTypeOnly = Boolean(fromM[1]);
      const clause = fromM[2]!.trim();
      const specifier = fromM[3]!;
      let defaultLocal: string | undefined;
      let namespaceLocal: string | undefined;
      const named: Array<{ raw: string; local: string }> = [];
      const braceIdx = clause.indexOf("{");
      const beforeBrace = (braceIdx >= 0 ? clause.slice(0, braceIdx) : clause).replace(/,\s*$/, "").trim();
      if (beforeBrace) {
        const nsM = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(beforeBrace);
        if (nsM?.[1]) namespaceLocal = nsM[1];
        else if (/^[A-Za-z_$][\w$]*$/.test(beforeBrace)) defaultLocal = beforeBrace;
        else {
          const parts = beforeBrace.split(",").map((s) => s.trim()).filter(Boolean);
          for (const p of parts) {
            const pNs = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(p);
            if (pNs?.[1]) namespaceLocal = pNs[1];
            else if (/^[A-Za-z_$][\w$]*$/.test(p)) defaultLocal = p;
          }
        }
      }
      if (braceIdx >= 0) {
        const closeIdx = clause.lastIndexOf("}");
        const inner = closeIdx > braceIdx ? clause.slice(braceIdx + 1, closeIdx) : "";
        for (const item of inner.split(",").map((s) => s.trim()).filter(Boolean)) {
          const noType = item.replace(/^type\s+/, "").trim();
          const asM = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(noType);
          const local = asM?.[2] ?? (/^[A-Za-z_$][\w$]*$/.test(noType) ? noType : "");
          if (local) named.push({ raw: item, local });
        }
      }
      blocks.push({
        startLine,
        endLine: i,
        raw,
        norm,
        isTypeOnly,
        specifier,
        ...(defaultLocal ? { defaultLocal } : {}),
        ...(namespaceLocal ? { namespaceLocal } : {}),
        named,
        sideEffectOnly: false,
      });
      continue;
    }
    break;
  }
  return { blocks, bodyStartLine: lastImportEnd };
}

function mergeProbeCodeIntoExistingTestFile(existingCode: string, probeCode: string, destPath: string): string {
  const eol = existingCode.includes("\r\n") ? "\r\n" : "\n";
  const isPy = /\.py$/i.test(destPath);
  const existingLines = existingCode.replace(/\r\n/g, "\n").split("\n");
  const probeLines = probeCode.replace(/\r\n/g, "\n").split("\n");

  if (isPy) {
    const parsePyImports = (lines: string[]): { imports: Array<{ start: number; end: number; raw: string; norm: string }>; bodyStart: number } => {
      const imports: Array<{ start: number; end: number; raw: string; norm: string }> = [];
      let i = 0;
      let lastEnd = 0;
      while (i < lines.length) {
        const t = lines[i]!.trim();
        if (t === "" || t.startsWith("#")) {
          i++;
          continue;
        }
        if (/^(?:from\s+\S+\s+import\b|import\s+\S+)/.test(t)) {
          const start = i;
          let acc = lines[i]!;
          let parenDepth = (acc.match(/\(/g)?.length ?? 0) - (acc.match(/\)/g)?.length ?? 0);
          while (parenDepth > 0 && i + 1 < lines.length) {
            i++;
            acc += `\n${lines[i]!}`;
            parenDepth += (lines[i]!.match(/\(/g)?.length ?? 0) - (lines[i]!.match(/\)/g)?.length ?? 0);
          }
          i++;
          lastEnd = i;
          imports.push({ start, end: i, raw: acc, norm: acc.replace(/\s+/g, " ").trim() });
          continue;
        }
        break;
      }
      return { imports, bodyStart: lastEnd };
    };
    const ex = parsePyImports(existingLines);
    const pr = parsePyImports(probeLines);
    const seen = new Set(ex.imports.map((im) => im.norm));
    const newImports = pr.imports.filter((im) => !seen.has(im.norm)).map((im) => im.raw);
    const probeBody = probeLines.slice(pr.bodyStart).join("\n").trim();
    const insertAt = ex.bodyStart;
    const mergedLines = [
      ...existingLines.slice(0, insertAt),
      ...newImports,
      ...existingLines.slice(insertAt),
    ];
    const baseText = mergedLines.join("\n").trimEnd();
    const finalText = probeBody ? `${baseText}\n\n${probeBody}\n` : `${baseText}\n`;
    return eol === "\r\n" ? finalText.replace(/\n/g, "\r\n") : finalText;
  }

  const ex = parseJsImportBlocks(existingLines);
  const pr = parseJsImportBlocks(probeLines);
  // Also extract any top-level `import` declarations appearing after non-import statements (e.g. `vi.mock(...)`)
  // via TypeScript's real AST when available so zero duplicate top-level `import` statements can land at EOF.
  let probeStrippedBodyFromAst: string | null = null;
  let existingAstParsed = false;
  const existingNormSrc = existingLines.join("\n");
  const probeNormSrc = probeLines.join("\n");
  try {
    const req = createRequire(import.meta.url);
    const tsMod = req("typescript");
    const ts: typeof TsType = (tsMod as any).default ?? tsMod;
    const scriptKind = /\.tsx$/i.test(destPath)
      ? ts.ScriptKind.TSX
      : /\.jsx$/i.test(destPath)
        ? ts.ScriptKind.JSX
        : /\.[cm]?js$/i.test(destPath)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
    const parseAstImports = (src: string) => {
      const sf = ts.createSourceFile(destPath || "spec.ts", src, ts.ScriptTarget.ESNext, true, scriptKind);
      const parsedBlocks: ParsedJsImportBlock[] = [];
      const spans: Array<{ start: number; end: number }> = [];
      for (const stmt of sf.statements) {
        if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
        const startPos = stmt.getStart(sf);
        const endPos = stmt.getEnd();
        const startLine = sf.getLineAndCharacterOfPosition(startPos).line;
        const endLine = sf.getLineAndCharacterOfPosition(endPos).line + 1;
        const raw = src.slice(startPos, endPos);
        const norm = raw.replace(/\s+/g, " ").trim().replace(/;$/, "");
        const specifier = stmt.moduleSpecifier.text;
        const ic = stmt.importClause;
        const sideEffectOnly = !ic;
        const isTypeOnly = Boolean(ic?.isTypeOnly);
        const defaultLocal = ic?.name?.text;
        const attrsNode = (stmt as any).attributes ?? (stmt as any).assertClause;
        const attributesRaw = attrsNode ? src.slice(attrsNode.getStart(sf), attrsNode.getEnd()).trim() : "";
        const attributesNorm = attributesRaw.replace(/\s+/g, " ").trim();
        let namespaceLocal: string | undefined;
        const named: Array<{ raw: string; local: string }> = [];
        let namedOpenBracePos: number | undefined;
        let namedCloseBracePos: number | undefined;
        let lastNamedElementStart: number | undefined;
        let lastNamedElementEnd: number | undefined;
        let defaultInsertPos: number | undefined;
        const nb = ic?.namedBindings;
        if (nb) {
          if (ts.isNamespaceImport(nb)) {
            namespaceLocal = nb.name.text;
          } else if (ts.isNamedImports(nb)) {
            namedOpenBracePos = nb.getStart(sf);
            namedCloseBracePos = nb.getEnd() - 1;
            if (!ic?.name) defaultInsertPos = namedOpenBracePos;
            for (const el of nb.elements) {
              const itemRaw = src.slice(el.getStart(sf), el.getEnd()).trim();
              named.push({ raw: itemRaw, local: el.name.text });
            }
            if (nb.elements.length > 0) {
              const lastEl = nb.elements[nb.elements.length - 1]!;
              lastNamedElementStart = lastEl.getStart(sf);
              lastNamedElementEnd = lastEl.getEnd();
            }
          }
        }
        parsedBlocks.push({
          startLine,
          endLine,
          raw,
          norm,
          isTypeOnly,
          specifier,
          ...(defaultLocal ? { defaultLocal } : {}),
          ...(namespaceLocal ? { namespaceLocal } : {}),
          named,
          sideEffectOnly,
          stmtStart: startPos,
          stmtEnd: endPos,
          ...(attributesRaw ? { attributesRaw, attributesNorm } : {}),
          ...(namedOpenBracePos !== undefined ? { namedOpenBracePos } : {}),
          ...(namedCloseBracePos !== undefined ? { namedCloseBracePos } : {}),
          ...(lastNamedElementStart !== undefined ? { lastNamedElementStart } : {}),
          ...(lastNamedElementEnd !== undefined ? { lastNamedElementEnd } : {}),
          ...(defaultInsertPos !== undefined ? { defaultInsertPos } : {}),
        });
        spans.push({ start: startPos, end: endPos });
      }
      return { parsedBlocks, spans };
    };
    const exAst = parseAstImports(existingNormSrc);
    const prAst = parseAstImports(probeNormSrc);
    existingAstParsed = true;
    if (exAst.parsedBlocks.length > 0) {
      ex.blocks.splice(0, ex.blocks.length, ...exAst.parsedBlocks);
    }
    if (prAst.parsedBlocks.length > 0) {
      pr.blocks.splice(0, pr.blocks.length, ...prAst.parsedBlocks);
      // Remove every top-level import span from probe source so body has zero top-level imports even if interleaved with `vi.mock(...)`
      let cursorPos = 0;
      let bodyOut = "";
      for (const sp of prAst.spans) {
        bodyOut += probeNormSrc.slice(cursorPos, sp.start);
        cursorPos = sp.end;
        while (cursorPos < probeNormSrc.length && (probeNormSrc[cursorPos] === " " || probeNormSrc[cursorPos] === "\t")) cursorPos++;
        if (probeNormSrc[cursorPos] === "\n") cursorPos++;
      }
      bodyOut += probeNormSrc.slice(cursorPos);
      probeStrippedBodyFromAst = bodyOut.trim();
    }
  } catch {}
  const seenNorms = new Set(ex.blocks.map((b) => b.norm));
  const boundLocals = new Set<string>();
  const seenSideEffects = new Set<string>();
  for (const b of ex.blocks) {
    if (b.sideEffectOnly && b.specifier) seenSideEffects.add(b.specifier);
    if (b.defaultLocal) boundLocals.add(b.defaultLocal);
    if (b.namespaceLocal) boundLocals.add(b.namespaceLocal);
    for (const n of b.named) boundLocals.add(n.local);
  }

  // Track per-existing-block named additions so we can cleanly merge `import { a } from "m"` + `import { a, b } from "m"` -> `import { a, b } from "m"`
  const mergedNamedByBlockIdx = new Map<number, string[]>();
  const mergedDefaultByBlockIdx = new Map<number, string>();
  const extraImportLines: string[] = [];

  for (const pb of pr.blocks) {
    if (seenNorms.has(pb.norm)) continue;
    if (pb.sideEffectOnly) {
      if (pb.specifier && seenSideEffects.has(pb.specifier)) continue;
      if (pb.specifier) seenSideEffects.add(pb.specifier);
      extraImportLines.push(pb.raw);
      seenNorms.add(pb.norm);
      continue;
    }
    const freshDefault = pb.defaultLocal && !boundLocals.has(pb.defaultLocal) ? pb.defaultLocal : undefined;
    const freshNs = pb.namespaceLocal && !boundLocals.has(pb.namespaceLocal) ? pb.namespaceLocal : undefined;
    const freshNamed = pb.named.filter((n) => !boundLocals.has(n.local));

    if (!pb.specifier) {
      extraImportLines.push(pb.raw);
      seenNorms.add(pb.norm);
      continue;
    }
    if (!freshDefault && !freshNs && freshNamed.length === 0) {
      continue;
    }
    // Merge fresh default and/or named specifiers into an existing matching module import when compatible!
    if (!freshNs && (freshNamed.length > 0 || freshDefault)) {
      const existingIdx = ex.blocks.findIndex(
        (eb) =>
          !eb.sideEffectOnly
          && eb.specifier === pb.specifier
          && eb.isTypeOnly === pb.isTypeOnly
          && (eb.attributesNorm ?? "") === (pb.attributesNorm ?? "")
          && !eb.namespaceLocal
          && (freshNamed.length === 0 || eb.named.length > 0)
          && !(eb.isTypeOnly && freshDefault && eb.named.length > 0)
          && (!freshDefault || (!eb.defaultLocal && !mergedDefaultByBlockIdx.has(ex.blocks.indexOf(eb)))),
      );
      if (existingIdx >= 0) {
        if (freshDefault) {
          mergedDefaultByBlockIdx.set(existingIdx, freshDefault);
          boundLocals.add(freshDefault);
        }
        if (freshNamed.length > 0) {
          const bucket = mergedNamedByBlockIdx.get(existingIdx) ?? [];
          for (const n of freshNamed) {
            bucket.push(n.raw);
            boundLocals.add(n.local);
          }
          mergedNamedByBlockIdx.set(existingIdx, bucket);
        }
        continue;
      }
    }
    if (freshDefault) boundLocals.add(freshDefault);
    if (freshNs) boundLocals.add(freshNs);
    for (const n of freshNamed) boundLocals.add(n.local);

    const allSpecifiersFresh =
      freshDefault === pb.defaultLocal
      && freshNs === pb.namespaceLocal
      && freshNamed.length === pb.named.length;
    if (allSpecifiersFresh && pb.raw) {
      extraImportLines.push(pb.raw);
      seenNorms.add(pb.norm);
      continue;
    }
    const typePrefix = pb.isTypeOnly ? "type " : "";
    const clauseParts: string[] = [];
    if (freshDefault) clauseParts.push(freshDefault);
    if (freshNs) clauseParts.push(`* as ${freshNs}`);
    if (freshNamed.length > 0) clauseParts.push(`{ ${freshNamed.map((n) => n.raw).join(", ")} }`);
    if (clauseParts.length > 0) {
      const attrSuffix = pb.attributesRaw ? ` ${pb.attributesRaw}` : "";
      const stmt = `import ${typePrefix}${clauseParts.join(", ")} from ${JSON.stringify(pb.specifier)}${attrSuffix};`;
      extraImportLines.push(stmt);
      seenNorms.add(stmt.replace(/;$/, ""));
    }
  }

  // Rebuild existing source using AST-exact character-offset edits whenever TS AST parsing succeeded
  // (immune to `// { ok: true }` comments, standalone comment lines inside `{ ... }`, `with { type: "json" }`,
  // and multiple imports on the same line!).
  let baseText: string;
  const canAstSplice =
    existingAstParsed
    && ex.blocks.length > 0
    && ex.blocks.every((b) => typeof b.stmtStart === "number" && typeof b.stmtEnd === "number");
  if (canAstSplice) {
    const charEdits: Array<{ pos: number; order: number; text: string }> = [];
    let editOrder = 0;
    const hasTrailingCommaBeforeClose = (afterElPos: number, closeBracePos: number): boolean => {
      let p = afterElPos;
      while (p < closeBracePos) {
        const ch = existingNormSrc[p]!;
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
          p++;
          continue;
        }
        if (ch === "/" && existingNormSrc[p + 1] === "/") {
          const nl = existingNormSrc.indexOf("\n", p + 2);
          p = nl >= 0 && nl < closeBracePos ? nl + 1 : closeBracePos;
          continue;
        }
        if (ch === "/" && existingNormSrc[p + 1] === "*") {
          const endC = existingNormSrc.indexOf("*/", p + 2);
          p = endC >= 0 && endC + 2 <= closeBracePos ? endC + 2 : closeBracePos;
          continue;
        }
        return ch === ",";
      }
      return false;
    };
    for (let bIdx = 0; bIdx < ex.blocks.length; bIdx++) {
      const eb = ex.blocks[bIdx]!;
      const addedDefault = mergedDefaultByBlockIdx.get(bIdx);
      if (addedDefault && typeof eb.defaultInsertPos === "number") {
        charEdits.push({ pos: eb.defaultInsertPos, order: editOrder++, text: `${addedDefault}, ` });
      }
      const additions = mergedNamedByBlockIdx.get(bIdx);
      if (
        additions
        && additions.length > 0
        && typeof eb.lastNamedElementEnd === "number"
        && typeof eb.namedOpenBracePos === "number"
        && typeof eb.namedCloseBracePos === "number"
      ) {
        const namedSpan = existingNormSrc.slice(eb.namedOpenBracePos, eb.namedCloseBracePos);
        const isMultiline = namedSpan.includes("\n");
        if (isMultiline) {
          const elLineStart = existingNormSrc.lastIndexOf("\n", eb.lastNamedElementStart ?? eb.lastNamedElementEnd) + 1;
          const elLineEndRaw = existingNormSrc.indexOf("\n", eb.lastNamedElementEnd);
          const elLineEnd = elLineEndRaw >= 0 ? elLineEndRaw : existingNormSrc.length;
          if (elLineEnd < eb.namedCloseBracePos) {
            const linePrefix = existingNormSrc.slice(elLineStart, eb.lastNamedElementStart ?? eb.lastNamedElementEnd);
            const indentMatch = /^([ \t]+)/.exec(linePrefix);
            const indent = indentMatch?.[1] ?? "  ";
            if (!hasTrailingCommaBeforeClose(eb.lastNamedElementEnd, eb.namedCloseBracePos)) {
              charEdits.push({ pos: eb.lastNamedElementEnd, order: editOrder++, text: "," });
            }
            const insertedLines = additions.map((a) => `${indent}${a},`).join("\n");
            charEdits.push({ pos: elLineEnd, order: editOrder++, text: `\n${insertedLines}` });
          } else {
            // Last named specifier shares the closing `}` line (e.g. `import { a,\n  b } from "./m";`)
            charEdits.push({ pos: eb.lastNamedElementEnd, order: editOrder++, text: `, ${additions.join(", ")}` });
          }
        } else {
          // Single-line named import: insert directly at `lastNamedElementEnd` (never confused by trailing `// { ... }`,
          // `with { type: "json" }`, or multiple imports on the same line!)
          charEdits.push({ pos: eb.lastNamedElementEnd, order: editOrder++, text: `, ${additions.join(", ")}` });
        }
      }
    }
    if (extraImportLines.length > 0) {
      const lastImport = ex.blocks[ex.blocks.length - 1]!;
      const afterStmt = lastImport.stmtEnd!;
      const lineEndRaw = existingNormSrc.indexOf("\n", afterStmt);
      const lineEnd = lineEndRaw >= 0 ? lineEndRaw : existingNormSrc.length;
      const restOfLine = existingNormSrc.slice(afterStmt, lineEnd).trim();
      // If only whitespace or a trailing comment follows the last import on its line, insert after that line;
      // if another statement follows on the same line, split cleanly right at `stmtEnd`.
      const onlyCommentOrEmpty =
        restOfLine === ""
        || restOfLine.startsWith("//")
        || (/^\/\*[\s\S]*\*\/$/.test(restOfLine));
      if (onlyCommentOrEmpty) {
        charEdits.push({ pos: lineEnd, order: editOrder++, text: `\n${extraImportLines.join("\n")}` });
      } else {
        charEdits.push({ pos: afterStmt, order: editOrder++, text: `\n${extraImportLines.join("\n")}\n` });
      }
    }
    // Apply descending by position (and descending by order at equal pos) so earlier offsets never shift.
    charEdits.sort((a, b) => (b.pos - a.pos) || (b.order - a.order));
    let spliced = existingNormSrc;
    for (const ed of charEdits) {
      spliced = spliced.slice(0, ed.pos) + ed.text + spliced.slice(ed.pos);
    }
    baseText = spliced.trimEnd();
  } else {
    const rebuiltExisting: string[] = [];
    let cursor = 0;
    if (ex.blocks.length === 0 && extraImportLines.length > 0) {
      while (cursor < existingLines.length) {
        const t = existingLines[cursor]!.trim();
        if (t.startsWith("#!") || t === '"use strict";' || t === "'use strict';" || t.startsWith("//")) {
          rebuiltExisting.push(existingLines[cursor++]!);
          continue;
        }
        break;
      }
    }
    for (let bIdx = 0; bIdx < ex.blocks.length; bIdx++) {
      const eb = ex.blocks[bIdx]!;
      while (cursor < eb.startLine) {
        rebuiltExisting.push(existingLines[cursor++]!);
      }
      const additions = mergedNamedByBlockIdx.get(bIdx);
      const addedDefault = mergedDefaultByBlockIdx.get(bIdx);
      let rawBlock = existingLines.slice(eb.startLine, eb.endLine).join("\n");
      if (addedDefault) {
        rawBlock = rawBlock.replace(
          /^(\s*import\s+(?:type\s+)?)\{/,
          `$1${addedDefault}, {`,
        );
      }
      if (additions && additions.length > 0) {
        const closeBrace = rawBlock.lastIndexOf("}");
        if (closeBrace >= 0) {
          const beforeClose = rawBlock.slice(0, closeBrace);
          const afterClose = rawBlock.slice(closeBrace);
          const trimmedBefore = beforeClose.trimEnd();
          const needsComma = !trimmedBefore.endsWith(",") && !trimmedBefore.endsWith("{");
          rawBlock = `${trimmedBefore}${needsComma ? "," : ""} ${additions.join(", ")} ${afterClose}`;
        }
      }
      rebuiltExisting.push(...rawBlock.split("\n"));
      cursor = eb.endLine;
    }
    const insertExtraAt = rebuiltExisting.length;
    if (extraImportLines.length > 0) {
      rebuiltExisting.splice(insertExtraAt, 0, ...extraImportLines);
    }
    while (cursor < existingLines.length) {
      rebuiltExisting.push(existingLines[cursor++]!);
    }
    baseText = rebuiltExisting.join("\n").trimEnd();
  }

  const probeBody = probeStrippedBodyFromAst !== null
    ? probeStrippedBodyFromAst
    : probeLines.slice(pr.bodyStartLine).join("\n").trim();
  const finalText = probeBody ? `${baseText}\n\n${probeBody}\n` : `${baseText}\n`;
  return eol === "\r\n" ? finalText.replace(/\n/g, "\r\n") : finalText;
}

export async function promoteProbeDraft(
  sharedStore: CodemodeSharedStore,
  evidenceStore: EvidenceStore | undefined,
  rawId: unknown,
  destPath?: string | { overwrite?: boolean; append?: boolean; cwd?: string; ctx?: any; signal?: AbortSignal; restricted?: boolean },
  opts: { overwrite?: boolean; append?: boolean; cwd?: string; ctx?: any; signal?: AbortSignal; restricted?: boolean } = {},
): Promise<{ ok: true; probeId: string; path: string; hash: string; lines: number; bytes: number; mode?: "created" | "overwritten" | "appended" }> {
  let effectiveRawId = rawId;
  let effectiveDestPath = typeof destPath === "string" ? destPath : "";
  let effectiveOpts = opts;
  if (typeof rawId === "string" && (destPath === undefined || (destPath && typeof destPath === "object"))) {
    effectiveRawId = "last";
    effectiveDestPath = rawId;
    if (destPath && typeof destPath === "object") {
      effectiveOpts = { ...destPath, ...opts };
    }
  }
  const id = normalizeProbeDraftId(effectiveRawId);
  const draft = getProbeDraft(sharedStore, evidenceStore, id);
  if (!draft) {
    throw new Error(`Unknown probe draft '${id}'. Run probe.test(code, { id: ${JSON.stringify(id)} }) first.`);
  }
  const baseCwd = effectiveOpts.cwd || effectiveOpts.ctx?.cwd || process.cwd();
  const { absPath, relPath } = assertSafeWorkspaceWritePath(effectiveDestPath, baseCwd, {
    restricted: effectiveOpts.restricted,
    ctx: effectiveOpts.ctx,
  });
  const existed = existsSync(absPath);
  const append = effectiveOpts.append === true;
  const overwrite = effectiveOpts.overwrite === true;
  if (existed && !overwrite && !append) {
    throw new Error(
      `Destination already exists: ${relPath} (pass { append: true } to merge imports & append to this test file, or { overwrite: true } to replace it)`,
    );
  }
  const finalContent = existed && append
    ? mergeProbeCodeIntoExistingTestFile(readFileSync(absPath, "utf8"), draft.code, relPath)
    : draft.code;
  const mode: "created" | "overwritten" | "appended" = !existed ? "created" : (append ? "appended" : "overwritten");
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, finalContent, { encoding: "utf8" });
    renameSync(tmpPath, absPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
  const withoutBom = finalContent.charCodeAt(0) === 0xfeff ? finalContent.slice(1) : finalContent;
  const normalizedForHash = withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[ \t\r]+(?=\n|$)/g, "");
  let hash = createHash("sha256").update(normalizedForHash).digest("hex").slice(0, 8).toUpperCase();
  const snapBridge = (globalThis as Record<symbol, any>)[Symbol.for("pi.agent.jeito.snapshotAuthority.v1")];
  if (snapBridge && typeof snapBridge.recordSnapshotAuthority === "function") {
    try {
      const realDest = realpathSync(absPath);
      const lineCount = finalContent === "" ? 0 : finalContent.split(/\r?\n/).length;
      const seenLines = Array.from({ length: lineCount }, (_, idx) => idx + 1);
      const rec = snapBridge.recordSnapshotAuthority(realDest, finalContent, seenLines);
      if (typeof rec?.tag === "string" && rec.tag) hash = rec.tag.toUpperCase();
    } catch {}
  }
  if (typeof effectiveOpts.ctx?.executeTool === "function") {
    try {
      const readRes = await effectiveOpts.ctx.executeTool(
        "read",
        { path: `${relPath}:1..5` },
        { signal: effectiveOpts.signal, insideCodemode: true },
      );
      const inner = readRes && typeof readRes === "object" && "result" in readRes ? readRes.result : readRes;
      const scHash = inner?.structuredContent?.hash ?? inner?.details?.hash;
      if (typeof scHash === "string" && /^[0-9A-Fa-f]{6,16}$/.test(scHash)) {
        hash = scHash.toUpperCase();
      } else if (Array.isArray(inner?.content)) {
        const txt = inner.content.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n");
        const m = /^\[[^\n#\]]+#([0-9A-Fa-f]{6,16})\]/m.exec(txt);
        if (m?.[1]) hash = m[1].toUpperCase();
      }
    } catch {}
  }
  return {
    ok: true,
    probeId: draft.id,
    path: relPath,
    hash,
    lines: finalContent.split(/\r?\n/).length,
    bytes: Buffer.byteLength(finalContent, "utf8"),
    mode,
  };
}
