// Counterfactual CoW Hunk Ablation (`tx.trim({ test })` / `world.trim` bridge op).
// Splits uncommitted `git diff HEAD` on prod code files into independent hunks, filters to
// syntax-valid single-hunk reversions, and runs up to <=8 parallel CoW leave-one-out checks
// classifying each hunk as CAUSALLY_ESSENTIAL vs UNCOVERED_OR_REDUNDANT.
// Never auto-deletes unless `apply: true` is explicitly passed.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { promisify } from "node:util";
import { findAffectedTests } from "./affected-tests.ts";
import { CODE_EDGE_EXTS, isTestLikePath } from "./edges-footer.ts";
import { detectProjectRoot } from "./project-root.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";
import { cleanupWorld, forkWorld, runInWorld } from "./world-sandbox.ts";

const execFileP = promisify(execFile);

const DEFAULT_MAX_HUNKS = 8;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_BASELINE_MS = 5_000;

export interface ProdDiffHunk {
  id: string;
  file: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  newEnd: number;
  removedLines: string[];
  addedLines: string[];
  preview: string;
}

export interface EvaluatedTrimHunk extends ProdDiffHunk {
  classification: "CAUSALLY_ESSENTIAL" | "UNCOVERED_OR_REDUNDANT" | "SYNTAX_DEPENDENT" | "SKIPPED";
  elapsedMs: number;
  exitCode?: number | null;
  message: string;
}

export interface TrimDiffOptions {
  cwd: string;
  test?: string;
  testCmd?: string;
  maxHunks?: number;
  maxBaselineMs?: number;
  concurrency?: number;
  apply?: boolean;
  sessionId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface TrimDiffResult {
  ok: boolean;
  status: "complete" | "no_prod_hunks" | "no_affected_tests" | "baseline_failing" | "skipped_slow_baseline" | "error";
  testCmd?: string;
  baselineMs?: number;
  totalProdHunks: number;
  essentialHunks: EvaluatedTrimHunk[];
  redundantHunks: EvaluatedTrimHunk[];
  syntaxDependentHunks: EvaluatedTrimHunk[];
  skippedHunks: EvaluatedTrimHunk[];
  applied: boolean;
  appliedFiles?: string[];
  text: string;
  error?: string;
}

function normRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Parse uncommitted `git diff HEAD --unified=0` on prod code files into independent hunks. */
export async function collectProdDiffHunks(cwd: string, signal?: AbortSignal): Promise<{ root: string; hunks: ProdDiffHunk[] }> {
  let root = detectProjectRoot(cwd).root;
  try {
    root = realpathSync(root);
  } catch {
    root = resolve(root);
  }
  const { stdout } = await execFileP(
    "git",
    ["-c", "core.quotePath=false", "diff", "HEAD", "--unified=0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"],
    { cwd: root, maxBuffer: 8 * 1024 * 1024, timeout: 5_000, signal },
  );
  const hunks: ProdDiffHunk[] = [];
  let curFile: string | undefined;
  let isNewOrDeleted = false;
  let curHunk: ProdDiffHunk | undefined;

  const flushHunk = () => {
    if (!curHunk) return;
    const sample = (curHunk.addedLines.find(l => l.trim()) ?? curHunk.removedLines.find(l => l.trim()) ?? "").trim().slice(0, 72);
    curHunk.preview = sample;
    hunks.push(curHunk);
    curHunk = undefined;
  };

  for (const rawLine of normalizeToLF(stdout).split("\n")) {
    if (rawLine.startsWith("diff --git ")) {
      flushHunk();
      curFile = undefined;
      isNewOrDeleted = false;
      continue;
    }
    if (rawLine.startsWith("new file mode ") || rawLine.startsWith("deleted file mode ") || rawLine.startsWith("Binary files ")) {
      isNewOrDeleted = true;
      continue;
    }
    if (rawLine.startsWith("+++ b/")) {
      const rel = normRel(rawLine.slice(6));
      if (!isNewOrDeleted && CODE_EDGE_EXTS.has(extname(rel).toLowerCase()) && !isTestLikePath(rel)) {
        curFile = rel;
      } else {
        curFile = undefined;
      }
      continue;
    }
    if (rawLine.startsWith("+++ /dev/null") || rawLine.startsWith("--- /dev/null")) {
      isNewOrDeleted = true;
      curFile = undefined;
      continue;
    }
    if (!curFile) continue;

    if (rawLine.startsWith("@@ ")) {
      flushHunk();
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
      if (!m) continue;
      const oldStart = Number(m[1]);
      const oldCount = m[2] !== undefined ? Number(m[2]) : 1;
      const newStart = Number(m[3]);
      const newCount = m[4] !== undefined ? Number(m[4]) : 1;
      const newEnd = newCount > 0 ? newStart + newCount - 1 : newStart;
      curHunk = {
        id: `${curFile}:${newStart}..${newEnd}`,
        file: curFile,
        oldStart,
        oldCount,
        newStart,
        newCount,
        newEnd,
        removedLines: [],
        addedLines: [],
        preview: "",
      };
      continue;
    }
    if (!curHunk) continue;
    if (rawLine.startsWith("+")) curHunk.addedLines.push(rawLine.slice(1));
    else if (rawLine.startsWith("-")) curHunk.removedLines.push(rawLine.slice(1));
  }
  flushHunk();
  return { root, hunks };
}

function revertSingleHunk(currentText: string, hunk: ProdDiffHunk): string | undefined {
  const { text: stripped, bom } = stripBom(currentText);
  const hadTrailingNewline = stripped.endsWith("\n");
  const normalized = normalizeToLF(stripped);
  const lines = hadTrailingNewline ? normalized.slice(0, -1).split("\n") : (normalized.length ? normalized.split("\n") : []);

  if (hunk.newCount === 0) {
    // Pure deletion in worktree: re-insert removedLines after `newStart` (0 means start of file).
    const insertAt = Math.max(0, Math.min(lines.length, hunk.newStart));
    const next = [...lines.slice(0, insertAt), ...hunk.removedLines, ...lines.slice(insertAt)];
    const out = next.join("\n") + (hadTrailingNewline || next.length > 0 ? "\n" : "");
    return bom ? `\uFEFF${out}` : out;
  }

  const startIdx = hunk.newStart - 1;
  if (startIdx < 0 || startIdx + hunk.newCount > lines.length) return undefined;
  for (let i = 0; i < hunk.addedLines.length; i++) {
    if (lines[startIdx + i] !== hunk.addedLines[i]) return undefined;
  }
  const next = [...lines.slice(0, startIdx), ...hunk.removedLines, ...lines.slice(startIdx + hunk.newCount)];
  const out = next.join("\n") + (hadTrailingNewline && next.length > 0 ? "\n" : "");
  return bom ? `\uFEFF${out}` : out;
}

function revertMultipleHunks(currentText: string, fileHunks: ProdDiffHunk[]): string | undefined {
  // Apply from bottom to top so earlier line numbers stay exact.
  const ordered = [...fileHunks].sort((a, b) => b.newStart - a.newStart);
  let text = currentText;
  for (const h of ordered) {
    const next = revertSingleHunk(text, h);
    if (next === undefined) return undefined;
    text = next;
  }
  return text;
}

/** Run counterfactual leave-one-out CoW hunk ablation over uncommitted prod diff hunks. */
export async function runTrimDiff(options: TrimDiffOptions): Promise<TrimDiffResult> {
  const cwd = options.cwd;
  const maxHunks = Math.max(1, Math.min(8, Math.trunc(options.maxHunks ?? DEFAULT_MAX_HUNKS)));
  const maxBaselineMs = Math.max(500, Math.trunc(options.maxBaselineMs ?? DEFAULT_MAX_BASELINE_MS));
  const concurrency = Math.max(1, Math.min(4, Math.trunc(options.concurrency ?? DEFAULT_CONCURRENCY)));
  const sessionId = options.sessionId ?? "tx-trim";

  let root: string;
  let allHunks: ProdDiffHunk[];
  try {
    const parsed = await collectProdDiffHunks(cwd, options.signal);
    root = parsed.root;
    allHunks = parsed.hunks;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: "error",
      totalProdHunks: 0,
      essentialHunks: [],
      redundantHunks: [],
      syntaxDependentHunks: [],
      skippedHunks: [],
      applied: false,
      text: `[tx.trim] Error reading git diff HEAD: ${error}`,
      error,
    };
  }

  if (allHunks.length === 0) {
    return {
      ok: true,
      status: "no_prod_hunks",
      totalProdHunks: 0,
      essentialHunks: [],
      redundantHunks: [],
      syntaxDependentHunks: [],
      skippedHunks: [],
      applied: false,
      text: "[tx.trim] No uncommitted prod code diff hunks found.",
    };
  }

  let testCmd = (options.test ?? options.testCmd ?? "").trim();
  if (!testCmd) {
    try {
      const affected = await findAffectedTests({ cwd: root, signal: options.signal });
      if (affected.ok && affected.command) testCmd = affected.command;
    } catch {}
  }
  if (!testCmd) {
    return {
      ok: true,
      status: "no_affected_tests",
      totalProdHunks: allHunks.length,
      essentialHunks: [],
      redundantHunks: [],
      syntaxDependentHunks: [],
      skippedHunks: allHunks.map(h => ({ ...h, classification: "SKIPPED", elapsedMs: 0, message: "no affected test command" })),
      applied: false,
      text: `[tx.trim] Skipped (${allHunks.length} prod hunk(s)): no affected test command found — pass { test: "..." }.`,
    };
  }

  // 1. Pre-compute reverted text + syntax validity for every hunk
  const fileTextCache = new Map<string, string>();
  const syntaxValidCandidates: Array<{ hunk: ProdDiffHunk; revertedText: string }> = [];
  const syntaxDependentHunks: EvaluatedTrimHunk[] = [];

  for (const hunk of allHunks) {
    const absPath = resolve(root, hunk.file);
    if (!existsSync(absPath)) continue;
    let cur = fileTextCache.get(hunk.file);
    if (cur === undefined) {
      cur = readFileSync(absPath, "utf8");
      fileTextCache.set(hunk.file, cur);
    }
    const revertedText = revertSingleHunk(cur, hunk);
    if (revertedText === undefined || revertedText === cur) {
      syntaxDependentHunks.push({
        ...hunk,
        classification: "SYNTAX_DEPENDENT",
        elapsedMs: 0,
        message: `hunk ${hunk.id} could not be isolated cleanly`,
      });
      continue;
    }
    const tSyn = performance.now();
    const synNote = await validateLandedSyntax({
      path: absPath,
      beforeText: cur,
      afterText: revertedText,
      signal: options.signal,
    }).catch(() => undefined);
    if (synNote?.status === "worsened") {
      syntaxDependentHunks.push({
        ...hunk,
        classification: "SYNTAX_DEPENDENT",
        elapsedMs: Math.round(performance.now() - tSyn),
        message: `reverting ${hunk.id} alone introduces syntax error (coupled hunk)`,
      });
    } else {
      syntaxValidCandidates.push({ hunk, revertedText });
    }
  }

  // 2. Run baseline test in CoW world and enforce <= 5,000ms budget
  const baselineFork = await forkWorld({ cwd: root, sessionId, signal: options.signal });
  if (!baselineFork.ok || !baselineFork.world) {
    const error = baselineFork.error ?? "failed to fork baseline CoW world";
    return {
      ok: false,
      status: "error",
      testCmd,
      totalProdHunks: allHunks.length,
      essentialHunks: [],
      redundantHunks: [],
      syntaxDependentHunks,
      skippedHunks: [],
      applied: false,
      text: `[tx.trim] CoW baseline fork failed: ${error}`,
      error,
    };
  }

  let baselineMs = 0;
  try {
    const baseRun = await runInWorld({
      worldId: baselineFork.world.id,
      command: testCmd,
      timeoutMs: Math.min(options.timeoutMs ?? 15_000, Math.max(maxBaselineMs + 2_000, 6_000)),
      signal: options.signal,
    });
    baselineMs = baseRun.elapsedMs;
    if (baseRun.exitCode !== 0 || baseRun.timedOut) {
      return {
        ok: false,
        status: "baseline_failing",
        testCmd,
        baselineMs,
        totalProdHunks: allHunks.length,
        essentialHunks: [],
        redundantHunks: [],
        syntaxDependentHunks,
        skippedHunks: [],
        applied: false,
        text: `[tx.trim] Baseline tests are not green (exit=${baseRun.exitCode}, ${baselineMs}ms); fix baseline before trimming.`,
      };
    }
    if (baselineMs > maxBaselineMs) {
      return {
        ok: true,
        status: "skipped_slow_baseline",
        testCmd,
        baselineMs,
        totalProdHunks: allHunks.length,
        essentialHunks: [],
        redundantHunks: [],
        syntaxDependentHunks,
        skippedHunks: syntaxValidCandidates.map(c => ({ ...c.hunk, classification: "SKIPPED", elapsedMs: 0, message: `baseline ${baselineMs}ms > ${maxBaselineMs}ms cap` })),
        applied: false,
        text: `[tx.trim] Skipped ablation: baseline test runtime ${baselineMs}ms exceeds ${maxBaselineMs}ms cap.`,
      };
    }
  } finally {
    cleanupWorld(baselineFork.world.id);
  }

  // 3. Parallel leave-one-out CoW checks (<= 8 hunks)
  const toTest = syntaxValidCandidates.slice(0, maxHunks);
  const overflow = syntaxValidCandidates.slice(maxHunks);
  const essentialHunks: EvaluatedTrimHunk[] = [];
  const redundantHunks: EvaluatedTrimHunk[] = [];
  const skippedHunks: EvaluatedTrimHunk[] = overflow.map(c => ({
    ...c.hunk,
    classification: "SKIPPED",
    elapsedMs: 0,
    message: `skipped (exceeded maxHunks=${maxHunks} cap)`,
  }));

  const runTimeoutMs = Math.max(4_000, Math.min(options.timeoutMs ?? 12_000, baselineMs * 4 + 2_000));
  const testOne = async (cand: { hunk: ProdDiffHunk; revertedText: string }): Promise<EvaluatedTrimHunk> => {
    const t0 = performance.now();
    const forked = await forkWorld({
      cwd: root,
      sessionId,
      files: { [cand.hunk.file]: cand.revertedText },
      signal: options.signal,
    });
    if (!forked.ok || !forked.world) {
      return {
        ...cand.hunk,
        classification: "SKIPPED",
        elapsedMs: Math.round(performance.now() - t0),
        message: `CoW fork failed: ${forked.error ?? "unknown"}`,
      };
    }
    try {
      const res = await runInWorld({
        worldId: forked.world.id,
        command: testCmd,
        timeoutMs: runTimeoutMs,
        signal: options.signal,
      });
      const elapsedMs = Math.round(performance.now() - t0);
      if (res.exitCode === 0 && !res.timedOut) {
        return {
          ...cand.hunk,
          classification: "UNCOVERED_OR_REDUNDANT",
          elapsedMs,
          exitCode: res.exitCode,
          message: `reverting hunk ${cand.hunk.file}:${cand.hunk.newStart}..${cand.hunk.newEnd} kept 100% of tests green — delete if trial-and-error clutter, or add failing-before-fix test`,
        };
      }
      return {
        ...cand.hunk,
        classification: "CAUSALLY_ESSENTIAL",
        elapsedMs,
        exitCode: res.exitCode,
        message: `CAUSALLY_ESSENTIAL: reverting ${cand.hunk.file}:${cand.hunk.newStart}..${cand.hunk.newEnd} failed tests (exit=${res.exitCode})`,
      };
    } finally {
      cleanupWorld(forked.world.id);
    }
  };

  for (let i = 0; i < toTest.length; i += concurrency) {
    if (options.signal?.aborted) break;
    const batch = toTest.slice(i, i + concurrency);
    const results = await Promise.all(batch.map(testOne));
    for (const r of results) {
      if (r.classification === "CAUSALLY_ESSENTIAL") essentialHunks.push(r);
      else if (r.classification === "UNCOVERED_OR_REDUNDANT") redundantHunks.push(r);
      else skippedHunks.push(r);
    }
  }

  // 4. Optional explicit apply: true (atomic CoW verification before writing disk!)
  let applied = false;
  let appliedFiles: string[] | undefined;
  if (options.apply === true && redundantHunks.length > 0 && !options.signal?.aborted) {
    const byFile = new Map<string, ProdDiffHunk[]>();
    for (const h of redundantHunks) {
      const list = byFile.get(h.file) ?? [];
      list.push(h);
      byFile.set(h.file, list);
    }
    const combinedOverrides: Record<string, string> = {};
    let combinedOk = true;
    for (const [file, list] of byFile.entries()) {
      const cur = fileTextCache.get(file);
      if (!cur) { combinedOk = false; break; }
      const next = revertMultipleHunks(cur, list);
      if (next === undefined) { combinedOk = false; break; }
      const syn = await validateLandedSyntax({ path: resolve(root, file), beforeText: cur, afterText: next, signal: options.signal }).catch(() => undefined);
      if (syn?.status === "worsened") { combinedOk = false; break; }
      combinedOverrides[file] = next;
    }
    if (combinedOk && Object.keys(combinedOverrides).length > 0) {
      const verifyFork = await forkWorld({ cwd: root, sessionId, files: combinedOverrides, signal: options.signal });
      if (verifyFork.ok && verifyFork.world) {
        try {
          const check = await runInWorld({ worldId: verifyFork.world.id, command: testCmd, timeoutMs: runTimeoutMs, signal: options.signal });
          if (check.exitCode === 0 && !check.timedOut) {
            for (const [file, nextText] of Object.entries(combinedOverrides)) {
              writeFileSync(resolve(root, file), nextText, "utf8");
            }
            applied = true;
            appliedFiles = Object.keys(combinedOverrides).sort();
          }
        } finally {
          cleanupWorld(verifyFork.world.id);
        }
      }
    }
  }

  const lines: string[] = [
    `[tx.trim] ${allHunks.length} prod hunk(s) · baseline=${baselineMs}ms · essential=${essentialHunks.length} · uncovered/redundant=${redundantHunks.length}${syntaxDependentHunks.length ? ` · syntax-coupled=${syntaxDependentHunks.length}` : ""}`,
  ];
  for (const h of redundantHunks) {
    lines.push(`  - [UNCOVERED_OR_REDUNDANT] ${h.message}`);
  }
  for (const h of essentialHunks) {
    lines.push(`  - [CAUSALLY_ESSENTIAL] ${h.id}${h.preview ? ` (${h.preview})` : ""}`);
  }
  if (applied && appliedFiles?.length) {
    lines.push(`Applied trimmed reversions to: ${appliedFiles.join(", ")}`);
  }

  return {
    ok: true,
    status: "complete",
    testCmd,
    baselineMs,
    totalProdHunks: allHunks.length,
    essentialHunks,
    redundantHunks,
    syntaxDependentHunks,
    skippedHunks,
    applied,
    ...(appliedFiles ? { appliedFiles } : {}),
    text: lines.join("\n"),
  };
}
