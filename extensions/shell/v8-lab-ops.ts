// Host-side `@lab` orchestration ops (`patch.lsp`, `lab.compare`, and hunk-level `ddmin` `lab.bisect`).
// Lives outside `lab-workspace.ts` so `extensions/shell/lab-workspace.ts` stays 100% byte-identical
// to `shared/lab-workspace.ts`!
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import {
  buildLabChildEnv,
  findActiveLabForSession,
  getLabDiff,
  getOrCreateLabWorkspace,
  normalizeLabBranch,
  resetLab,
  resolveLabSessionId,
  type LabInstance,
} from "./lab-workspace.ts";
import { isSecretWorkspacePath, redactSecretsText } from "./secret-redactor.ts";
import { computeLineDiffHunks, type LineHunk } from "./v8-patch-object.ts";
import { splitLogicalLines } from "./v8-tool-decorators.ts";
import { applySafeTwinOverlayEntry, runShellWithGroupTimeout } from "./v8-trace-engine.ts";

const nodeRequire = createRequire(import.meta.url);
let cachedTs: typeof import("typescript") | null | undefined;
function getTsSync(): typeof import("typescript") | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = nodeRequire("typescript") as typeof import("typescript");
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const VALID_GIT_REF_RE = /^[A-Za-z0-9._/@^~:-]{1,128}$/;

function assertSafeGitRef(ref: string): string {
  const clean = String(ref || "").trim();
  if (!clean || clean.startsWith("-") || !VALID_GIT_REF_RE.test(clean) || clean.includes("..")) {
    throw new Error(`Invalid git ref: '${ref}'`);
  }
  return clean;
}

function resolveGitRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function readGitFileAtRef(repoRoot: string, ref: string, relPath: string): string | null {
  const safeRef = assertSafeGitRef(ref);
  const normRel = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  try {
    return execFileSync("git", ["show", `${safeRef}:${normRel}`], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

async function runShellCommandAsync(
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ ok: boolean; exitCode: number; durationMs: number; output: string }> {
  const res = await runShellWithGroupTimeout({
    command: cmd,
    cwd,
    env,
    timeoutMs,
    maxOutputBytes: 4 * 1024 * 1024,
  });
  const rawOut = [res.stdout || "", res.stderr || ""].filter(Boolean).join("\n").trim();
  const output = redactSecretsText(rawOut).slice(-2000);
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    durationMs: res.wallMs,
    output,
  };
}

function runTsCompilerDiagnostics(
  cwd: string,
  relPaths: string[],
): { ok: boolean; clean: boolean; checked: number; errors: number; files: Array<{ path: string; status: string; diagnostics?: Array<{ line: number; column: number; severity: string; message: string }> }> } {
  const ts = getTsSync();
  const tsPaths = relPaths.filter((p) => /\.(?:ts|tsx|mts|cts)$/i.test(p));
  if (!ts || tsPaths.length === 0) {
    return {
      ok: true,
      clean: true,
      checked: tsPaths.length,
      errors: 0,
      files: tsPaths.map((p) => ({ path: p, status: "clean" })),
    };
  }

  let compilerOptions: import("typescript").CompilerOptions = {
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    strict: false,
    skipLibCheck: true,
    jsx: ts.JsxEmit.ReactJSX,
  };
  const tsconfigPath = join(cwd, "tsconfig.json");
  if (existsSync(tsconfigPath)) {
    try {
      const cfg = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
      if (cfg.config) {
        const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, cwd);
        compilerOptions = { ...compilerOptions, ...parsed.options, noEmit: true, skipLibCheck: true };
      }
    } catch {}
  }

  const absPaths = tsPaths.map((p) => resolve(cwd, p)).filter((p) => existsSync(p));
  const program = ts.createProgram(absPaths, compilerOptions);
  const filesOut: Array<{ path: string; status: string; diagnostics?: Array<{ line: number; column: number; severity: string; message: string }> }> = [];
  let totalErrors = 0;

  for (let i = 0; i < tsPaths.length; i++) {
    const rel = tsPaths[i]!;
    const abs = resolve(cwd, rel);
    const sf = program.getSourceFile(abs);
    if (!sf) {
      filesOut.push({ path: rel, status: "clean" });
      continue;
    }
    const diags = [
      ...program.getSyntacticDiagnostics(sf),
      ...program.getSemanticDiagnostics(sf),
    ].filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (diags.length === 0) {
      filesOut.push({ path: rel, status: "clean" });
    } else {
      totalErrors += diags.length;
      filesOut.push({
        path: rel,
        status: "error",
        diagnostics: diags.slice(0, 20).map((d) => {
          const pos = typeof d.start === "number" ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
          return {
            line: pos.line + 1,
            column: pos.character + 1,
            severity: "error",
            message: ts.flattenDiagnosticMessageText(d.messageText, " "),
          };
        }),
      });
    }
  }

  return {
    ok: totalErrors === 0,
    clean: totalErrors === 0,
    checked: tsPaths.length,
    errors: totalErrors,
    files: filesOut,
  };
}

async function runLspOnRoot(
  rootDir: string,
  relPaths: string[],
  ctx: any,
  signal?: AbortSignal,
): Promise<{ ok: boolean; clean: boolean; checked: number; errors: number; files: Array<Record<string, unknown>> }> {
  const filtered = relPaths.filter((p) => /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/i.test(p));
  if (filtered.length === 0) {
    return { ok: true, clean: true, checked: 0, errors: 0, files: [] };
  }
  if (typeof ctx?.executeTool === "function") {
    try {
      const outcome = await ctx.executeTool("lsp_validate", { paths: filtered, cwd: rootDir }, { signal });
      const sc = outcome?.result?.structuredContent;
      if (sc && typeof sc === "object" && !Array.isArray(sc) && typeof (sc as any).clean === "boolean") {
        return {
          ok: Boolean((sc as any).clean),
          clean: Boolean((sc as any).clean),
          checked: Number((sc as any).checked ?? filtered.length),
          errors: Number((sc as any).errors ?? 0),
          files: Array.isArray((sc as any).files) ? (sc as any).files : [],
        };
      }
    } catch {}
  }
  return runTsCompilerDiagnostics(rootDir, filtered);
}

function writeOverlayIntoRoot(rootDir: string, files: Record<string, string | null>): string[] {
  const written: string[] = [];
  for (const [relRaw, content] of Object.entries(files)) {
    const rel = String(relRaw || "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (!rel || rel.includes("..") || isSecretWorkspacePath(resolve(rootDir, rel))) {
      throw new Error(`Refused unsafe or secret path in overlay: ${relRaw}`);
    }
    if (!applySafeTwinOverlayEntry(rootDir, rel, content)) {
      throw new Error(`Refused out-of-root path in overlay: ${relRaw}`);
    }
    written.push(rel);
  }
  return written;
}

/**
 * Validate an uncommitted virtual `Patch` overlay (`files: Record<relPath, string | null>`)
 * inside an ephemeral `@lab:pchk-<hex>` twin without mutating the real checkout.
 */
export async function runPatchLspOverlay(opts: {
  baseCwd: string;
  sessionId?: unknown;
  files: Record<string, string | null>;
  paths?: string[];
  ctx?: any;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const sessionId = resolveLabSessionId(opts.sessionId ?? opts.ctx);
  const tmpBranch = `pchk-${randomBytes(3).toString("hex")}`;
  const lab = getOrCreateLabWorkspace(opts.baseCwd, sessionId, tmpBranch);
  try {
    const written = writeOverlayIntoRoot(lab.labRoot, opts.files ?? {});
    const checkPaths = Array.isArray(opts.paths) && opts.paths.length > 0 ? opts.paths : written;
    const res = await runLspOnRoot(lab.labRoot, checkPaths, opts.ctx, opts.signal);
    return {
      ...res,
      virtual: true,
    };
  } finally {
    try {
      const shutdownFn = (globalThis as any)[Symbol.for("pi.jeito.shutdownLspForRoot.v1")];
      if (typeof shutdownFn === "function") await shutdownFn(lab.labRoot);
    } catch {}
    try {
      resetLab({ baseCwd: opts.baseCwd, sessionId, branch: tmpBranch });
    } catch {}
  }
}

export interface LabCompareCandidateResult {
  branch: string;
  changedFiles: string[];
  test?: { ok: boolean; exitCode: number; durationMs: number; output?: string };
  lsp?: { ok: boolean; clean: boolean; checked: number; errors: number; files?: Array<Record<string, unknown>> };
  bench?: { ok: boolean; runs: number; medianMs: number; minMs: number; maxMs: number };
  passed: boolean;
  error?: string;
}

/**
 * Compare named `@lab` branches (or virtual `Patch` overlays via `patches`) across `{ test, lsp, bench }`
 * and return a crisp comparison matrix + `recommended` winner.
 */
export async function runLabCompare(opts: {
  baseCwd: string;
  sessionId?: unknown;
  branches?: string[];
  patches?: Record<string, Record<string, string | null>>;
  test?: string;
  lsp?: boolean | string[];
  bench?: string | { cmd: string; runs?: number };
  timeoutMs?: number;
  ctx?: any;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  candidates: string[];
  matrix: LabCompareCandidateResult[];
  recommended?: string;
  summary: string;
  error?: string;
}> {
  const sessionId = resolveLabSessionId(opts.sessionId ?? opts.ctx);
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(opts.timeoutMs) || 30_000));
  const testCmd = typeof opts.test === "string" && opts.test.trim() ? opts.test.trim() : undefined;
  const benchCfg = typeof opts.bench === "string" && opts.bench.trim()
    ? { cmd: opts.bench.trim(), runs: 3 }
    : (opts.bench && typeof opts.bench === "object" && typeof opts.bench.cmd === "string" && opts.bench.cmd.trim()
        ? { cmd: opts.bench.cmd.trim(), runs: Math.max(1, Math.min(10, Math.floor(Number(opts.bench.runs) || 3))) }
        : undefined);

  const matrix: LabCompareCandidateResult[] = [];
  const tempBranchesToCleanup: string[] = [];

  try {
    const workItems: Array<{ label: string; rootDir: string; env: NodeJS.ProcessEnv; changedFiles: string[] }> = [];

    if (opts.patches && typeof opts.patches === "object" && Object.keys(opts.patches).length > 0) {
      for (const [label, overlay] of Object.entries(opts.patches)) {
        const tmpBranch = `cmp-${randomBytes(3).toString("hex")}`;
        const lab = getOrCreateLabWorkspace(opts.baseCwd, sessionId, tmpBranch);
        tempBranchesToCleanup.push(tmpBranch);
        const changedFiles = writeOverlayIntoRoot(lab.labRoot, overlay ?? {});
        workItems.push({
          label,
          rootDir: lab.labRoot,
          env: buildLabChildEnv(lab),
          changedFiles,
        });
      }
    } else {
      const rawBranches = Array.isArray(opts.branches) ? opts.branches : [];
      if (rawBranches.length === 0) {
        return {
          ok: false,
          candidates: [],
          matrix: [],
          summary: "lab.compare requires non-empty branches[] or patches{}",
          error: "lab.compare requires non-empty branches[] or patches{}",
        };
      }
      for (const raw of rawBranches) {
        const clean = String(raw ?? "").trim();
        if (!clean) continue;
        if (clean === "base" || clean === "current" || clean === "worktree") {
          workItems.push({
            label: clean,
            rootDir: opts.baseCwd,
            env: { ...process.env },
            changedFiles: [],
          });
          continue;
        }
        const branchName = normalizeLabBranch(clean);
        const lab: LabInstance | undefined = findActiveLabForSession(opts.baseCwd, sessionId, branchName);
        if (!lab) {
          matrix.push({
            branch: branchName,
            changedFiles: [],
            passed: false,
            error: `No active @lab:${branchName} workspace found`,
          });
          continue;
        }
        let changedFiles: string[] = [];
        try {
          const diffRes = getLabDiff({ baseCwd: opts.baseCwd, sessionId, branch: branchName });
          changedFiles = (diffRes.files ?? []).map((f) => f.path);
        } catch {}
        workItems.push({
          label: branchName,
          rootDir: lab.labRoot,
          env: buildLabChildEnv(lab),
          changedFiles,
        });
      }
    }

    for (const item of workItems) {
      const entry: LabCompareCandidateResult = {
        branch: item.label,
        changedFiles: item.changedFiles,
        passed: true,
      };
      if (testCmd) {
        const tRes = await runShellCommandAsync(testCmd, item.rootDir, item.env, timeoutMs);
        entry.test = tRes;
        if (!tRes.ok) entry.passed = false;
      }
      if (opts.lsp) {
        const lspPaths = Array.isArray(opts.lsp) ? opts.lsp.map(String) : item.changedFiles;
        const lRes = await runLspOnRoot(item.rootDir, lspPaths, opts.ctx, opts.signal);
        entry.lsp = lRes;
        if (!lRes.clean) entry.passed = false;
      }
      if (benchCfg) {
        const samples: number[] = [];
        let benchOk = true;
        for (let r = 0; r < benchCfg.runs; r++) {
          const bRes = await runShellCommandAsync(benchCfg.cmd, item.rootDir, item.env, timeoutMs);
          if (!bRes.ok) { benchOk = false; break; }
          samples.push(bRes.durationMs);
        }
        samples.sort((a, b) => a - b);
        const mid = samples.length > 0 ? samples[Math.floor(samples.length / 2)]! : 0;
        entry.bench = {
          ok: benchOk && samples.length > 0,
          runs: samples.length,
          medianMs: mid,
          minMs: samples[0] ?? 0,
          maxMs: samples[samples.length - 1] ?? 0,
        };
        if (!entry.bench.ok) entry.passed = false;
      }
      matrix.push(entry);
    }

    const passing = matrix.filter((m) => m.passed && !m.error);
    let recommended: string | undefined;
    if (passing.length > 0) {
      passing.sort((a, b) => {
        const aTime = a.bench?.medianMs ?? a.test?.durationMs ?? 0;
        const bTime = b.bench?.medianMs ?? b.test?.durationMs ?? 0;
        if (aTime !== bTime) return aTime - bTime;
        return a.changedFiles.length - b.changedFiles.length;
      });
      recommended = passing[0]!.branch;
    }

    const summaryRows = matrix.map((m) => {
      const parts = [m.branch];
      if (m.error) parts.push(`ERR(${m.error})`);
      else {
        if (m.test) parts.push(`test:${m.test.ok ? "PASS" : "FAIL"}(${m.test.durationMs}ms)`);
        if (m.lsp) parts.push(`lsp:${m.lsp.clean ? "CLEAN" : `${m.lsp.errors}err`}`);
        if (m.bench) parts.push(`bench:${m.bench.medianMs}ms`);
      }
      return parts.join(" ");
    });
    const summary = `${summaryRows.join(" | ")}${recommended ? ` -> recommended: ${recommended}` : " -> no passing candidate"}`;

    return {
      ok: true,
      candidates: matrix.map((m) => m.branch),
      matrix,
      ...(recommended ? { recommended } : {}),
      summary,
    };
  } finally {
    for (const b of tempBranchesToCleanup) {
      try {
        resetLab({ baseCwd: opts.baseCwd, sessionId, branch: b });
      } catch {}
    }
  }
}

export interface BisectHunkRecord {
  index: number;
  id: string;
  path: string;
  kind: "modify" | "add" | "delete";
  goodStart: number;
  goodCount: number;
  badStart: number;
  badCount: number;
  removedLines: string[];
  addedLines: string[];
  preview: string;
}

interface BisectFileDiff {
  path: string;
  goodContent: string | null;
  badContent: string | null;
  goodTrailingNewline: boolean;
  badTrailingNewline: boolean;
  hunks: Array<{ globalIndex: number; hunk: LineHunk }>;
  wholeFileHunkIndex?: number;
}

function listChangedPathsBetween(
  baseCwd: string,
  repoRoot: string | null,
  good: string,
  bad: string,
  sessionId: string,
  filterPaths?: string[],
): { paths: string[]; readGood: (rel: string) => string | null; readBad: (rel: string) => string | null } {
  const resolveSourceReader = (spec: string): { kind: "git" | "dir"; root: string; ref?: string; branch?: string } => {
    const clean = spec.trim();
    if (clean === "current" || clean === "worktree" || clean === "base") {
      return { kind: "dir", root: baseCwd };
    }
    if (clean.startsWith("@lab")) {
      const branch = normalizeLabBranch(clean);
      const lab = findActiveLabForSession(baseCwd, sessionId, branch);
      if (!lab) throw new Error(`No active @lab:${branch} workspace found for lab.bisect`);
      return { kind: "dir", root: lab.labRoot, branch };
    }
    if (!repoRoot) throw new Error(`lab.bisect ref '${clean}' requires a git repository`);
    return { kind: "git", root: repoRoot, ref: assertSafeGitRef(clean) };
  };

  const goodSrc = resolveSourceReader(good);
  const badSrc = resolveSourceReader(bad);

  const readFrom = (src: { kind: "git" | "dir"; root: string; ref?: string }, rel: string): string | null => {
    if (src.kind === "git") return readGitFileAtRef(src.root, src.ref!, rel);
    const abs = resolve(src.root, rel);
    if (!existsSync(abs)) return null;
    try {
      return readFileSync(abs, "utf8");
    } catch {
      return null;
    }
  };

  const pathSet = new Set<string>();
  if (Array.isArray(filterPaths) && filterPaths.length > 0) {
    for (const p of filterPaths) {
      const clean = String(p ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (clean) pathSet.add(clean);
    }
  } else {
    if (badSrc.branch) {
      const ld = getLabDiff({ baseCwd, sessionId, branch: badSrc.branch });
      for (const f of ld.files ?? []) pathSet.add(f.path);
    }
    if (goodSrc.branch) {
      const ld = getLabDiff({ baseCwd, sessionId, branch: goodSrc.branch });
      for (const f of ld.files ?? []) pathSet.add(f.path);
    }
    if (goodSrc.kind === "git" && badSrc.kind === "dir" && !badSrc.branch && repoRoot) {
      try {
        const diffNames = execFileSync("git", ["diff", "--name-only", goodSrc.ref!], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const l of splitLogicalLines(diffNames)) if (l.trim()) pathSet.add(l.trim());
        const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const l of splitLogicalLines(untracked)) if (l.trim()) pathSet.add(l.trim());
      } catch {}
    } else if (goodSrc.kind === "git" && badSrc.kind === "git" && repoRoot) {
      try {
        const diffNames = execFileSync("git", ["diff", "--name-only", `${goodSrc.ref!}..${badSrc.ref!}`], {
          cwd: repoRoot,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        });
        for (const l of splitLogicalLines(diffNames)) if (l.trim()) pathSet.add(l.trim());
      } catch {}
    }
  }

  const paths = [...pathSet].filter((p) => !isSecretWorkspacePath(resolve(baseCwd, p))).sort();
  return {
    paths,
    readGood: (rel) => readFrom(goodSrc, rel),
    readBad: (rel) => readFrom(badSrc, rel),
  };
}

function reconstructFileWithHunks(file: BisectFileDiff, activeIndices: Set<number>): string | null {
  if (file.wholeFileHunkIndex !== undefined) {
    return activeIndices.has(file.wholeFileHunkIndex) ? file.badContent : file.goodContent;
  }
  const goodLines = splitLogicalLines(file.goodContent ?? "");
  const out: string[] = [];
  let cursor = 1; // 1-based line in goodLines
  let anyApplied = false;

  for (const { globalIndex, hunk } of file.hunks) {
    if (!activeIndices.has(globalIndex)) continue;
    anyApplied = true;
    while (cursor < hunk.oldStart) {
      out.push(goodLines[cursor - 1] ?? "");
      cursor++;
    }
    for (const nl of hunk.newLines) out.push(nl);
    cursor = hunk.oldStart + hunk.oldCount;
  }
  while (cursor <= goodLines.length) {
    out.push(goodLines[cursor - 1] ?? "");
    cursor++;
  }
  if (out.length === 0) return "";
  const trailing = anyApplied ? file.badTrailingNewline : file.goodTrailingNewline;
  return out.join("\n") + (trailing ? "\n" : "");
}

/**
 * Hunk-level delta-debugging (`ddmin`) in an isolated `@lab:bisect-<hex>` twin (`0` real-checkout mutations!).
 * Pinpoints the exact minimal 1–2 hunks between `good` and `bad` causing `check` to fail.
 */
export async function runLabBisect(opts: {
  baseCwd: string;
  sessionId?: unknown;
  good?: string;
  bad?: string;
  check: string;
  paths?: string[];
  timeoutMs?: number;
  maxProbes?: number;
  ctx?: any;
}): Promise<{
  ok: boolean;
  status: "isolated" | "good_already_fails" | "bad_already_passes" | "no_diff" | "error";
  good: string;
  bad: string;
  totalHunks: number;
  probesRun: number;
  maxProbes?: number;
  budgetExhausted?: boolean;
  culpritHunks: BisectHunkRecord[];
  culpritFiles: string[];
  minimalDiff: string;
  failingOutput?: string;
  error?: string;
}> {
  const good = typeof opts.good === "string" && opts.good.trim() ? opts.good.trim() : "HEAD";
  const bad = typeof opts.bad === "string" && opts.bad.trim() ? opts.bad.trim() : "current";
  const checkCmd = String(opts.check ?? "").trim();
  if (!checkCmd) {
    return {
      ok: false,
      status: "error",
      good,
      bad,
      totalHunks: 0,
      probesRun: 0,
      culpritHunks: [],
      culpritFiles: [],
      minimalDiff: "",
      error: "lab.bisect requires a non-empty `check` shell command",
    };
  }

  const sessionId = resolveLabSessionId(opts.sessionId ?? opts.ctx);
  const timeoutMs = Math.max(1000, Math.min(120_000, Number(opts.timeoutMs) || 20_000));
  const maxProbes = Math.max(2, Math.min(256, Math.floor(Number(opts.maxProbes ?? 32) || 32)));
  const repoRoot = resolveGitRoot(opts.baseCwd);

  const { paths, readGood, readBad } = listChangedPathsBetween(
    opts.baseCwd,
    repoRoot,
    good,
    bad,
    sessionId,
    opts.paths,
  );

  const fileDiffs: BisectFileDiff[] = [];
  const allHunks: BisectHunkRecord[] = [];

  for (const relPath of paths) {
    const gContent = readGood(relPath);
    const bContent = readBad(relPath);
    if (gContent === bContent) continue;

    if (gContent === null && bContent !== null) {
      const idx = allHunks.length;
      const added = splitLogicalLines(bContent);
      allHunks.push({
        index: idx,
        id: `H${idx + 1}`,
        path: relPath,
        kind: "add",
        goodStart: 0,
        goodCount: 0,
        badStart: 1,
        badCount: added.length,
        removedLines: [],
        addedLines: added,
        preview: `+ [new file ${relPath}: ${added.length}L]`,
      });
      fileDiffs.push({
        path: relPath,
        goodContent: null,
        badContent: bContent,
        goodTrailingNewline: false,
        badTrailingNewline: bContent.endsWith("\n"),
        hunks: [],
        wholeFileHunkIndex: idx,
      });
      continue;
    }

    if (gContent !== null && bContent === null) {
      const idx = allHunks.length;
      const removed = splitLogicalLines(gContent);
      allHunks.push({
        index: idx,
        id: `H${idx + 1}`,
        path: relPath,
        kind: "delete",
        goodStart: 1,
        goodCount: removed.length,
        badStart: 0,
        badCount: 0,
        removedLines: removed,
        addedLines: [],
        preview: `- [deleted file ${relPath}: ${removed.length}L]`,
      });
      fileDiffs.push({
        path: relPath,
        goodContent: gContent,
        badContent: null,
        goodTrailingNewline: gContent.endsWith("\n"),
        badTrailingNewline: false,
        hunks: [],
        wholeFileHunkIndex: idx,
      });
      continue;
    }

    const lineHunks = computeLineDiffHunks(gContent!, bContent!);
    const mapped: Array<{ globalIndex: number; hunk: LineHunk }> = [];
    for (const lh of lineHunks) {
      const idx = allHunks.length;
      const prevLine = [
        ...lh.oldLines.slice(0, 2).map((l) => `-${l}`),
        ...lh.newLines.slice(0, 2).map((l) => `+${l}`),
      ].join(" | ");
      allHunks.push({
        index: idx,
        id: `H${idx + 1}`,
        path: relPath,
        kind: "modify",
        goodStart: lh.oldStart,
        goodCount: lh.oldCount,
        badStart: lh.newStart,
        badCount: lh.newCount,
        removedLines: lh.oldLines,
        addedLines: lh.newLines,
        preview: `${relPath}:${lh.oldStart} ${prevLine}`.slice(0, 180),
      });
      mapped.push({ globalIndex: idx, hunk: lh });
    }
    if (mapped.length > 0) {
      fileDiffs.push({
        path: relPath,
        goodContent: gContent,
        badContent: bContent,
        goodTrailingNewline: gContent!.endsWith("\n"),
        badTrailingNewline: bContent!.endsWith("\n"),
        hunks: mapped,
      });
    }
  }

  if (allHunks.length === 0) {
    return {
      ok: false,
      status: "no_diff",
      good,
      bad,
      totalHunks: 0,
      probesRun: 0,
      culpritHunks: [],
      culpritFiles: [],
      minimalDiff: "",
      error: `No differing hunks found between '${good}' and '${bad}'`,
    };
  }

  const tmpBranch = `bisect-${randomBytes(3).toString("hex")}`;
  const bisectLab = getOrCreateLabWorkspace(opts.baseCwd, sessionId, tmpBranch);
  const labEnv = buildLabChildEnv(bisectLab);
  const memo = new Map<string, { passed: boolean; output: string }>();
  let probesRun = 0;
  let budgetExhausted = false;
  let lastFailOutput = "";

  const testSubset = async (indices: number[]): Promise<boolean> => {
    const sorted = [...indices].sort((a, b) => a - b);
    const key = sorted.join(",");
    const cached = memo.get(key);
    if (cached) return cached.passed;

    if (probesRun >= maxProbes) {
      budgetExhausted = true;
      return true;
    }

    const activeSet = new Set(sorted);
    for (const fd of fileDiffs) {
      const content = reconstructFileWithHunks(fd, activeSet);
      applySafeTwinOverlayEntry(bisectLab.labRoot, fd.path, content);
    }

    probesRun++;
    const run = await runShellCommandAsync(checkCmd, bisectLab.labRoot, labEnv, timeoutMs);
    if (!run.ok) lastFailOutput = run.output;
    memo.set(key, { passed: run.ok, output: run.output });
    return run.ok;
  };

  try {
    // 1. Verify boundary conditions
    const goodPassed = await testSubset([]);
    if (!goodPassed) {
      return {
        ok: false,
        status: "good_already_fails",
        good,
        bad,
        totalHunks: allHunks.length,
        probesRun,
        culpritHunks: [],
        culpritFiles: [],
        minimalDiff: "",
        failingOutput: lastFailOutput,
        error: `Baseline '${good}' already fails check command`,
      };
    }

    const allIndices = allHunks.map((h) => h.index);
    const badPassed = await testSubset(allIndices);
    if (badPassed) {
      return {
        ok: false,
        status: "bad_already_passes",
        good,
        bad,
        totalHunks: allHunks.length,
        probesRun,
        culpritHunks: [],
        culpritFiles: [],
        minimalDiff: "",
        error: `Target '${bad}' already passes check command`,
      };
    }

    // 2. Zeller's ddmin delta-debugging to isolate the 1-minimal failing hunk subset
    let current = allIndices;
    let n = 2;
    while (current.length >= 2 && !budgetExhausted) {
      const chunkSize = Math.ceil(current.length / n);
      const chunks: number[][] = [];
      for (let i = 0; i < current.length; i += chunkSize) {
        chunks.push(current.slice(i, i + chunkSize));
      }

      let reduced = false;

      // Try subsets (chunks alone)
      for (const chunk of chunks) {
        if (chunk.length === 0 || chunk.length === current.length) continue;
        const passed = await testSubset(chunk);
        if (budgetExhausted) break;
        if (!passed) {
          current = chunk;
          n = 2;
          reduced = true;
          break;
        }
      }
      if (budgetExhausted) break;
      if (reduced) continue;

      // Try complements (current minus one chunk)
      for (let ci = 0; ci < chunks.length; ci++) {
        const omit = new Set(chunks[ci]!);
        const comp = current.filter((idx) => !omit.has(idx));
        if (comp.length === 0 || comp.length === current.length) continue;
        const passed = await testSubset(comp);
        if (budgetExhausted) break;
        if (!passed) {
          current = comp;
          n = Math.max(n - 1, 2);
          reduced = true;
          break;
        }
      }
      if (budgetExhausted) break;
      if (reduced) continue;

      if (n < current.length) {
        n = Math.min(current.length, n * 2);
      } else {
        break;
      }
    }

    const culpritHunks = current.map((idx) => allHunks[idx]!).filter(Boolean);
    const culpritFiles = [...new Set(culpritHunks.map((h) => h.path))];
    const minimalDiff = culpritHunks
      .map((h) => [
        `--- a/${h.path}`,
        `+++ b/${h.path}`,
        `@@ -${h.goodStart},${h.goodCount} +${h.badStart},${h.badCount} @@ (${h.id})`,
        ...h.removedLines.map((l) => `-${l}`),
        ...h.addedLines.map((l) => `+${l}`),
      ].join("\n"))
      .join("\n\n");

    return {
      ok: true,
      status: "isolated",
      good,
      bad,
      totalHunks: allHunks.length,
      probesRun,
      maxProbes,
      ...(budgetExhausted ? { budgetExhausted: true } : {}),
      culpritHunks,
      culpritFiles,
      minimalDiff,
      failingOutput: lastFailOutput,
    };
  } finally {
    try {
      resetLab({ baseCwd: opts.baseCwd, sessionId, branch: tmpBranch });
    } catch {}
  }
}
