// `<5ms` Reverse-Graph Affected-Test Oracle + nearest-manifest test runner command synthesis.
// Backed by native `pi-nav` `graph.sqlite` (`op: "affected_tests"`), with honest `"untested_surface"`
// reporting when 0 reverse-reachable tests exist (never fake green!).

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { findSiblingTestFile, isTestLikePath } from "./edges-footer.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { graphQueryWithPiNav, graphSyncWithPiNav } from "./pi-nav-native.ts";
import { detectNearestPackageRoot, detectProjectRoot } from "./project-root.ts";

const execFileP = promisify(execFile);

export interface AffectedTestTarget {
  path: string;
  ranges?: Array<[number, number]>;
}

export interface AffectedTestEntry {
  path: string;
  tier: 1 | 2 | 3;
  hops: number;
  reason: string;
  via?: string;
  symbol?: string;
  inline?: boolean;
}

export interface AffectedTestsResult {
  ok: boolean;
  status: "ok" | "untested_surface" | "error";
  projectRoot: string;
  touchedSymbols: Array<{ path: string; symbol: string; kind: string; startLine: number; endLine: number }>;
  tier1: AffectedTestEntry[];
  tier2: AffectedTestEntry[];
  tier3: AffectedTestEntry[];
  allTests: AffectedTestEntry[];
  command?: string;
  runner?: string;
  elapsedMs: number;
  error?: string;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

const ALLOWED_EXACT_NODE_FLAGS = new Set([
  "--experimental-strip-types",
  "--experimental-transform-types",
  "--experimental-vm-modules",
]);
const SAFE_VALUE_NODE_FLAG_RE = /^--(?:import|loader|conditions)=[A-Za-z0-9_./:@+-]+$/;

function extractNodeTestFlags(pkgJson: Record<string, any>): string[] {
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === "object" ? pkgJson.scripts : {};
  const candidates = [scripts.test, ...Object.values(scripts)].filter((v): v is string => typeof v === "string");
  const flags: string[] = [];
  const seen = new Set<string>();
  for (const script of candidates) {
    if (!/\bnode\b/.test(script) || !/--test\b/.test(script)) continue;
    const tokens = script.split(/\s+/);
    for (const token of tokens) {
      if (!token) continue;
      if (!ALLOWED_EXACT_NODE_FLAGS.has(token) && !SAFE_VALUE_NODE_FLAG_RE.test(token)) continue;
      if (!seen.has(token)) {
        seen.add(token);
        flags.push(token);
      }
    }
    if (flags.length > 0) break;
  }
  return flags;
}

function nearestManifestDir(projectRoot: string, testAbsPath: string, manifestNames: string[]): string {
  let cur = dirname(testAbsPath);
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  while (true) {
    for (const name of manifestNames) {
      if (existsSync(join(cur, name))) return cur;
    }
    if (cur === canonRoot || cur === dirname(cur)) break;
    cur = dirname(cur);
  }
  return canonRoot;
}

export function synthesizeTestRunnerCommand(
  cwd: string,
  projectRoot: string,
  tests: ReadonlyArray<AffectedTestEntry>,
): { command?: string; runner?: string } {
  if (tests.length === 0) return {};
  const canonCwd = (() => { try { return canonicalExistingPath(cwd); } catch { return resolve(cwd); } })();
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();

  // Prefer Tier 1 + Tier 2 if available, otherwise Tier 3 (capped to keep verify fast).
  const prioritized = tests.filter(t => t.tier <= 2);
  const selected = (prioritized.length > 0 ? prioritized : tests).slice(0, 12);

  const relFromCwd = (rootRelPath: string): string => {
    const abs = resolve(canonRoot, rootRelPath);
    const r = relative(canonCwd, abs).replace(/\\/g, "/");
    const chosen = r && !r.startsWith("..") ? r : abs;
    return chosen.startsWith("-") ? `./${chosen}` : chosen;
  };

  const first = selected[0]!;
  const firstAbs = resolve(canonRoot, first.path);
  const ext = extname(first.path).toLowerCase();

  // 1. Rust (`cargo test`)
  if (ext === ".rs") {
    const manifestDir = nearestManifestDir(canonRoot, firstAbs, ["Cargo.toml"]);
    const cargoToml = join(manifestDir, "Cargo.toml");
    const relManifest = relative(canonCwd, cargoToml).replace(/\\/g, "/");
    const manifestFlag = existsSync(cargoToml) && manifestDir !== canonCwd
      ? ` --manifest-path ${shellQuote(relManifest)}`
      : "";
    const inlineRust = selected.some(t => t.inline);
    const integrationTargets = selected
      .filter(t => !t.inline && /(?:^|\/)tests\/[^/]+\.rs$/.test(t.path))
      .map(t => t.path.split("/").pop()!.replace(/\.rs$/, ""));
    if (integrationTargets.length > 0 && !inlineRust) {
      const testFlags = integrationTargets.map(name => `--test ${shellQuote(name)}`).join(" ");
      return { command: `cargo test${manifestFlag} ${testFlags}`, runner: "cargo" };
    }
    return { command: `cargo test${manifestFlag} --lib`, runner: "cargo" };
  }

  // 2. Go (`go test`)
  if (ext === ".go") {
    const pkgs = [...new Set(selected.map(t => {
      const d = dirname(relFromCwd(t.path)).replace(/\\/g, "/");
      return !d || d === "." ? "./" : d.startsWith("./") ? d : `./${d}`;
    }))];
    return { command: `go test ${pkgs.map(shellQuote).join(" ")}`, runner: "go" };
  }

  // 3. Python (`pytest` / `.venv/bin/pytest`)
  if (ext === ".py") {
    const pyTests = selected.filter(t => t.path.endsWith(".py")).map(t => shellQuote(relFromCwd(t.path)));
    const venvPytest = existsSync(join(canonCwd, ".venv", "bin", "pytest"))
      ? ".venv/bin/pytest"
      : existsSync(join(canonRoot, ".venv", "bin", "pytest"))
        ? shellQuote(relative(canonCwd, join(canonRoot, ".venv", "bin", "pytest")).replace(/\\/g, "/"))
        : "pytest";
    return { command: `${venvPytest} ${pyTests.join(" ")}`, runner: "pytest" };
  }

  // 4. JS/TS (`vitest`, `jest`, or `node --test` preserving package.json flags)
  const jsTests = selected.map(t => relFromCwd(t.path));
  const pkgRoot = detectNearestPackageRoot(firstAbs, canonRoot);
  let pkgJson: Record<string, any> | undefined;
  try {
    const pkgPath = join(pkgRoot, "package.json");
    if (existsSync(pkgPath)) pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {}

  const allDeps = {
    ...(pkgJson?.dependencies ?? {}),
    ...(pkgJson?.devDependencies ?? {}),
  };
  const testScript = typeof pkgJson?.scripts?.test === "string" ? pkgJson.scripts.test : "";
  const quotedFiles = jsTests.map(shellQuote).join(" ");

  const hasPnpmWorkspace = existsSync(join(canonRoot, "pnpm-workspace.yaml"));
  const pkgName = typeof pkgJson?.name === "string" ? pkgJson.name.trim() : "";
  const pkgRelTests = jsTests.map(t => {
    const abs = resolve(canonCwd, t);
    const r = relative(pkgRoot, abs).replace(/\\/g, "/");
    return r && !r.startsWith("..") ? r : t;
  });
  const quotedPkgRel = pkgRelTests.map(shellQuote).join(" ");

  if (/\bvitest\b/.test(testScript) || (allDeps.vitest && !/\bnode\s+--test\b/.test(testScript))) {
    if (hasPnpmWorkspace && pkgName && pkgRoot !== canonCwd) {
      return { command: `pnpm --filter ${shellQuote(pkgName)} exec vitest run ${quotedPkgRel}`, runner: "vitest" };
    }
    const localVitest = existsSync(join(pkgRoot, "node_modules", ".bin", "vitest"))
      ? shellQuote(relative(canonCwd, join(pkgRoot, "node_modules", ".bin", "vitest")).replace(/\\/g, "/") || "./node_modules/.bin/vitest")
      : existsSync(join(canonCwd, "node_modules", ".bin", "vitest"))
        ? "vitest"
        : "npx vitest";
    return { command: `${localVitest} run ${quotedFiles}`, runner: "vitest" };
  }
  if (/\bjest\b/.test(testScript) || (allDeps.jest && !/\bnode\s+--test\b/.test(testScript))) {
    if (hasPnpmWorkspace && pkgName && pkgRoot !== canonCwd) {
      return { command: `pnpm --filter ${shellQuote(pkgName)} exec jest --runTestsByPath ${quotedPkgRel}`, runner: "jest" };
    }
    const localJest = existsSync(join(canonCwd, "node_modules", ".bin", "jest")) ? "jest" : "npx jest";
    return { command: `${localJest} --runTestsByPath ${quotedFiles}`, runner: "jest" };
  }
  const nodeFlags = pkgJson ? extractNodeTestFlags(pkgJson) : [];
  const hasTsTest = jsTests.some(p => /\.(?:ts|mts|cts|tsx)$/i.test(p));
  if (hasTsTest && !nodeFlags.some(f => f.includes("strip-types") || f.includes("transform-types"))) {
    nodeFlags.push("--experimental-strip-types");
  }
  const flagStr = nodeFlags.length > 0 ? ` ${nodeFlags.map(shellQuote).join(" ")}` : "";
  return { command: `node${flagStr} --test ${quotedFiles}`, runner: "node:test" };
}

export async function collectUncommittedDiffTargets(cwd: string): Promise<AffectedTestTarget[]> {
  const targets = new Map<string, Array<[number, number]>>();
  try {
    const { stdout } = await execFileP("git", ["diff", "--unified=0", "--no-color"], {
      cwd,
      timeout: 3_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    let currentPath: string | undefined;
    for (const line of String(stdout ?? "").split("\n")) {
      if (line.startsWith("+++ b/")) {
        currentPath = line.slice(6).trim();
        if (currentPath && !targets.has(currentPath)) targets.set(currentPath, []);
        continue;
      }
      if (currentPath && line.startsWith("@@ ")) {
        const m = /\+(\d+)(?:,(\d+))?/.exec(line);
        if (m) {
          const start = Number(m[1]);
          const count = m[2] === undefined ? 1 : Number(m[2]);
          const end = count <= 0 ? start : start + count - 1;
          targets.get(currentPath)!.push([start, end]);
        }
      }
    }
  } catch {}
  try {
    const { stdout } = await execFileP("git", ["status", "--porcelain", "-uall"], {
      cwd,
      timeout: 3_000,
      maxBuffer: 1024 * 1024,
    });
    for (const line of String(stdout ?? "").split("\n")) {
      if (line.length < 4) continue;
      let rel = line.slice(3).trim();
      const arrow = rel.indexOf(" -> ");
      if (arrow >= 0) rel = rel.slice(arrow + 4).trim();
      rel = rel.replace(/^"(.*)"$/, "$1");
      if (rel && existsSync(resolve(cwd, rel)) && !targets.has(rel)) {
        targets.set(rel, []);
      }
    }
  } catch {}
  return [...targets.entries()].map(([path, ranges]) => ({
    path,
    ...(ranges.length > 0 ? { ranges } : {}),
  }));
}

export async function findAffectedTests(params: {
  cwd: string;
  targets?: AffectedTestTarget[];
  paths?: string[];
  overrides?: Record<string, string | null>;
  maxDepth?: number;
  limit?: number;
  syncIfCold?: boolean;
  signal?: AbortSignal;
}): Promise<AffectedTestsResult> {
  const started = performance.now();
  const effectiveCwd = resolve(params.cwd);
  let targetList: AffectedTestTarget[] = [];
  if (Array.isArray(params.targets) && params.targets.length > 0) {
    targetList = params.targets;
  } else if (Array.isArray(params.paths) && params.paths.length > 0) {
    targetList = params.paths.map(p => ({ path: p }));
  } else {
    targetList = await collectUncommittedDiffTargets(effectiveCwd);
  }

  const firstTargetAbs = targetList[0]?.path
    ? (isAbsolute(targetList[0]!.path) ? targetList[0]!.path : resolve(effectiveCwd, targetList[0]!.path))
    : effectiveCwd;
  const projectRoot = detectProjectRoot(firstTargetAbs).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();

  if (targetList.length === 0) {
    return {
      ok: true,
      status: "untested_surface",
      projectRoot: canonRoot,
      touchedSymbols: [],
      tier1: [],
      tier2: [],
      tier3: [],
      allTests: [],
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  const normalizedTargets = targetList.map(t => {
    const abs = isAbsolute(t.path) ? t.path : resolve(effectiveCwd, t.path);
    let canon = abs;
    try { canon = canonicalExistingPath(abs); } catch {}
    const rel = relative(canonRoot, canon).replace(/\\/g, "/");
    return {
      path: rel && !rel.startsWith("..") ? rel : t.path.replace(/\\/g, "/").replace(/^\.\//, ""),
      ...(t.ranges && t.ranges.length > 0 ? { ranges: t.ranges } : {}),
    };
  });

  const runNative = async () => graphQueryWithPiNav<{
    ok?: boolean;
    ready?: boolean;
    status?: string;
    touchedSymbols?: AffectedTestsResult["touchedSymbols"];
    tier1?: AffectedTestEntry[];
    tier2?: AffectedTestEntry[];
    tier3?: AffectedTestEntry[];
    allTests?: AffectedTestEntry[];
    elapsedMs?: number;
  }>({
    root: canonRoot,
    op: "affected_tests",
    extraArgs: {
      targets: normalizedTargets,
      ...(params.overrides && Object.keys(params.overrides).length > 0 ? { overrides: params.overrides } : {}),
      ...(params.maxDepth ? { maxDepth: params.maxDepth } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    },
    timeoutMs: 1_500,
    signal: params.signal,
  });

  let raw = await runNative();
  if ((!raw || raw.ready === false) && params.syncIfCold !== false && !params.signal?.aborted) {
    await graphSyncWithPiNav({ root: canonRoot, timeoutMs: 3_000, signal: params.signal }).catch(() => undefined);
    raw = await runNative();
  }

  if (raw && raw.ready === true && raw.ok !== false) {
    const tier1 = Array.isArray(raw.tier1) ? raw.tier1 : [];
    const tier2 = Array.isArray(raw.tier2) ? raw.tier2 : [];
    const tier3 = Array.isArray(raw.tier3) ? raw.tier3 : [];
    const allTests = Array.isArray(raw.allTests) ? raw.allTests : [...tier1, ...tier2, ...tier3];
    const synth = synthesizeTestRunnerCommand(effectiveCwd, canonRoot, allTests);
    return {
      ok: true,
      status: allTests.length === 0 ? "untested_surface" : "ok",
      projectRoot: canonRoot,
      touchedSymbols: Array.isArray(raw.touchedSymbols) ? raw.touchedSymbols : [],
      tier1,
      tier2,
      tier3,
      allTests,
      ...(synth.command ? { command: synth.command, runner: synth.runner } : {}),
      elapsedMs: Number((performance.now() - started).toFixed(2)),
    };
  }

  // Deterministic zero-index fallback (checks edited test files, Rust #[cfg(test)], and sibling test files).
  const tier1: AffectedTestEntry[] = [];
  const tier2: AffectedTestEntry[] = [];
  const seen = new Set<string>();
  for (const t of normalizedTargets) {
    const abs = resolve(canonRoot, t.path);
    if (isTestLikePath(t.path)) {
      if (!seen.has(t.path)) {
        seen.add(t.path);
        tier1.push({ path: t.path, tier: 1, hops: 0, reason: "edited_test_file" });
      }
      continue;
    }
    if (t.path.endsWith(".rs")) {
      const content = params.overrides?.[t.path] ?? (() => { try { return readFileSync(abs, "utf8"); } catch { return ""; } })();
      if (content && content.includes("#[cfg(test)]") && !seen.has(t.path)) {
        seen.add(t.path);
        tier1.push({ path: t.path, tier: 1, hops: 0, inline: true, reason: "rust_inline_cfg_test" });
      }
    }
    const sibling = findSiblingTestFile(canonRoot, abs, canonRoot);
    if (sibling && !seen.has(sibling)) {
      seen.add(sibling);
      tier2.push({ path: sibling, tier: 2, hops: 1, via: t.path, reason: "sibling_module_test" });
    }
  }
  const allTests = [...tier1, ...tier2];
  const synth = synthesizeTestRunnerCommand(effectiveCwd, canonRoot, allTests);
  return {
    ok: true,
    status: allTests.length === 0 ? "untested_surface" : "ok",
    projectRoot: canonRoot,
    touchedSymbols: [],
    tier1,
    tier2,
    tier3: [],
    allTests,
    ...(synth.command ? { command: synth.command, runner: synth.runner } : {}),
    elapsedMs: Number((performance.now() - started).toFixed(2)),
  };
}

export function detectScopedCheckCommand(
  cwd: string,
  projectRoot: string,
  targets?: ReadonlyArray<AffectedTestTarget>,
  affected?: AffectedTestsResult,
): string | undefined {
  const canonCwd = (() => { try { return canonicalExistingPath(cwd); } catch { return resolve(cwd); } })();
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const rawPaths = (targets?.length ? targets.map(t => t.path) : affected?.allTests?.slice(0, 4).map(t => t.path)) ?? [];
  if (rawPaths.length === 0) return undefined;
  const checkablePaths: string[] = [];
  const seen = new Set<string>();
  for (const rawPath of rawPaths) {
    if (!rawPath) continue;
    const abs = isAbsolute(rawPath) ? rawPath : resolve(canonCwd, rawPath);
    const ext = extname(abs).toLowerCase();
    if (![".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".py"].includes(ext)) continue;
    const rel = relative(canonCwd, abs).replace(/\\/g, "/");
    const display = rel && !rel.startsWith("..") ? rel : rawPath.replace(/\\/g, "/");
    if (seen.has(display)) continue;
    seen.add(display);
    checkablePaths.push(display);
    if (checkablePaths.length >= 4) break;
  }
  if (checkablePaths.length === 0) return undefined;
  // Only emit for projects with a local config/package boundary (preserving existing scope selectivity)
  const firstAbs = isAbsolute(rawPaths[0]!) ? rawPaths[0]! : resolve(canonCwd, rawPaths[0]!);
  const pkgRoot = detectNearestPackageRoot(firstAbs, canonRoot);
  const hasConfigBoundary = existsSync(join(pkgRoot, "package.json"))
    || existsSync(join(pkgRoot, "tsconfig.json"))
    || existsSync(join(canonRoot, "pnpm-workspace.yaml"))
    || existsSync(join(canonRoot, "tsconfig.json"));
  if (!hasConfigBoundary) return undefined;
  return `lsp_validate({ paths: ${JSON.stringify(checkablePaths)} })`;
}

export function formatAffectedTestsHint(
  result: AffectedTestsResult,
  cwd: string,
  targets?: ReadonlyArray<AffectedTestTarget>,
): string | undefined {
  const scopedCheck = detectScopedCheckCommand(cwd, result.projectRoot, targets, result);
  if (result.status !== "ok" || result.tier1.length === 0) {
    return scopedCheck ? `[Scoped check: ${scopedCheck}]` : undefined;
  }
  const canonCwd = (() => { try { return canonicalExistingPath(cwd); } catch { return resolve(cwd); } })();
  const labels = result.tier1.slice(0, 4).map(t => {
    const abs = resolve(result.projectRoot, t.path);
    const rel = relative(canonCwd, abs).replace(/\\/g, "/");
    return rel && !rel.startsWith("..") ? rel : t.path;
  });
  const extra = result.tier1.length > 4 ? ` (+${result.tier1.length - 4} more)` : "";
  const affLine = `[Affected tests: ${labels.join(", ")}${extra} — pass verify:"auto" to run]`;
  return scopedCheck ? `${affLine}\n[Scoped check: ${scopedCheck}]` : affLine;
}
