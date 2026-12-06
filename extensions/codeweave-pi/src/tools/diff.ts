import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative as relativePath } from "node:path";
import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessEnvelope, nativeToolResult, referenceTokenCount, stripPrivateEvidence } from "../core/harness-result.ts";
import { nativeLocationLeads, nativeRecords } from "../core/pi-nav-evidence.ts";
import { callIndexedGraphNavigation, callPiNav, validateRankedCorpus, type NativeOutput, type PiNavCaller } from "../core/pi-nav-native.ts";
import { canonicalExistingPath, resolvePath } from "../core/path-resolve.ts";
import { isLabCwdSpec, resolveToolCwd } from "../core/path-resolve.ts";
import { findActiveLabForPath, getLabDiff, resolveLabSessionId } from "../core/lab-workspace.ts";
import { canonicalProjectPath, detectProjectRoot } from "../core/project-root.ts";
import { findDirectImportersFast, findReverseMarkdownDocs, findSiblingTestFile, isTestLikePath } from "../core/edges-footer.ts";
import { graphCallers, graphCoupled } from "../core/graph-primitives.ts";
function requirePositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 1) throw new Error(`${name} must be a finite positive number (>= 1); got ${value}. Omit it for the default or narrow the query instead of raising it.`);
}
function requireNonNegative(name: string, value: number): void {
  if (value < 0) throw new Error(`${name} must not be negative; got ${value}. Use 0 for none or a positive number.`);
}
import { firstChangedLine, renderSimpleDiff } from "../core/diff-renderer.ts";
import { splitLogicalLines } from "../core/text-normalize.ts";
import { S } from "../core/schema.ts";
import { renderDiffCall, renderDiffResult } from "../core/tui-render.ts";
import {
  envelopeForLeads,
  indexedGraphEvidence,
  rejectObsoleteNavigationParams,
  resultText,
  selectAuthorityLeads,
  trimText,
} from "../core/navigation-clean.ts";
import { asToolCallValidationError, boundedInvalidToolCallResult, ToolCallValidationError } from "../core/tool-call-contract.ts";
import { prepareExactLeads } from "../core/source-authority.ts";
import { DIFF_OUTPUT_SCHEMA, extractDiffChangedPaths, extractPatchChangedPaths, recordLastStructuredResult, structuredDiffError, structuredDiffResult, validationIssue, type StructuredDiffFileItem, type StructuredDiffImpact, type StructuredDiffSymbolItem } from "../core/structured-output.ts";
import { attachGitHeadShiftNotice } from "../core/git-head-guard.ts";
import { normalizeDiffArgs } from "../core/intent-normalizer.ts";
import { computeSeamDigest, detectIncompleteExtractions, type SeamDigestData } from "../core/seam-digest.ts";
import { computeBehavioralDiff, validateBehavioralDiffSource, type BehavioralDiffData } from "../core/behavioral-diff.ts";

const GIT_SUBPROCESS_TIMEOUT_MS = 5_000;
const VIEWS = new Set(["summary", "patch", "structure", "api", "impact", "review", "seams", "behavior"]);
const DEFAULT_BUDGET = 20_000;
const CODEMODE_DIFF_CEILING_TOKENS = 64_000;
const CODEMODE_DIFF_BUDGET_CHARS = 256_000;

function execGitBounded(
  root: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number; signal?: AbortSignal } = {},
): Promise<{ stdout: string; stderr: string; ok: boolean; timedOut: boolean; overflowed: boolean }> {
  const timeoutMs = Math.max(250, options.timeoutMs ?? GIT_SUBPROCESS_TIMEOUT_MS);
  const maxBuffer = Math.max(256 * 1024, options.maxBuffer ?? 4 * 1024 * 1024);
  return new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", args, {
        cwd: root,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolvePromise({ stdout: "", stderr: error instanceof Error ? error.message : String(error), ok: false, timedOut: false, overflowed: false });
      return;
    }
    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stdout.length >= maxBuffer) {
        overflowed = true;
        return;
      }
      if (stdout.length + str.length > maxBuffer) {
        stdout += str.slice(0, maxBuffer - stdout.length);
        overflowed = true;
      } else {
        stdout += str;
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= 256 * 1024) return;
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({ stdout, stderr, ok: !timedOut && code === 0, timedOut, overflowed });
    };
    const onAbort = () => { timedOut = true; killTree(); finish(null); };
    if (options.signal?.aborted) { onAbort(); return; }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      stderr = stderr || `git subprocess timed out after ${timeoutMs}ms (SIGKILL)`;
      killTree();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.once("error", (err) => { stderr = err.message; finish(null); });
    child.once("close", (code) => finish(code));
  });
}

function diffReplyFits(text: string, budget: number, ceiling = 8_000): boolean {
  return text.length <= budget && referenceTokenCount(text) <= ceiling;
}
type DiffView = "summary" | "patch" | "structure" | "api" | "impact" | "review" | "seams" | "behavior";

interface ChangedLineRange { path: string; start: number; end: number }
interface ChangedSymbolEvidence { path: string; name: string; start: number; end: number; change: string; currentSource: boolean }
interface FilePair { aPath: string; bPath: string; aText?: string; bText?: string; aDigest?: string; bDigest?: string; identical: boolean; binary: boolean; aBytes: number; bBytes: number }
interface GitRun { stdout: string; stderr: string; ok: boolean; unknownSource: boolean }

interface PreparedComponent { ok: boolean; incomplete?: boolean; text: string; native?: any; diagnostics: string[]; renderImpact?: (limit: number) => PreparedComponent }
const DIFF_SOFT_LIMIT_SYM = Symbol.for("jeito.diff.softLimit.v1");
export const diffParams = S.object({
  cwd: S.string("Where the repo (or relative a/b files) live. Defaults to the working directory; never changes it."),
  source: S.string("What to compare against: omit/'uncommitted' = unstaged working-tree changes (including untracked files unless includeUntracked:false), 'staged' = index-only, anything else = a git ref/range."),
  scope: S.string("Narrow to one repo-relative file or folder; deleted paths accepted."),
  a: S.string("First existing file for direct comparison, resolved relative to root. Requires b; direct impact/review is unsupported."),
  b: S.string("Second existing file for direct comparison, resolved relative to root. Requires a; direct impact/review is unsupported."),
  view: S.string("review (paired changes + supported context; repository default) · summary (changed files) · patch (exact text) · structure (changed symbols) · api (compact <2 KB contract-surface diff: exported signatures/types/interfaces/config keys, [cosmetic only] markers, and unmodified static callers) · impact (planning) · seams (deterministic composition-seam & reachability digest) · behavior (HEAD vs Worktree CoW behavioral diff + Tier-1 tests). Direct a/b defaults to summary; impact/review/seams/behavior are unsupported there."),
  search: S.string("Review/default and structure: case-insensitive substring selection of changed units. Review searches before/after names, paths and changed text; it is not a separate query language."),
  expand: S.number("Context lines — a/b summary/patch only."),
  budget: S.number("Approximate character cap on the output. Truncation is marked and means incomplete — narrow scope, don't trust a partial view."),
  includeUntracked: S.boolean("Include untracked files in uncommitted summary/patch/review diffs. Defaults to true when source is omitted or 'uncommitted'."),
}, []);

export function registerDiffTool(
  pi: ExtensionAPI,
  options: { callNative?: PiNavCaller; isCodemodeCall?: (toolCallId: string) => boolean } = {},
): void {
  const callNative = options.callNative ?? callPiNav;
  pi.registerTool({
    name: "diff",
    label: "diff",
    renderShell: "self",
    description: "See what changed — git diff without leaving the session, plus a side-by-side file compare. It never changes files. Use view:'seams' for deterministic production-reachability, shared-state & boundary audits, or view:'behavior' for HEAD vs worktree execution deltas on pure logic modules (use probe.test({ baseDiff: true }) for stateful/UI/mocked modules). Example: diff({}) (review) · diff({view:'seams'}) · diff({view:'behavior'}).",
    promptGuidelines: ["Repository default/review shows paired changes before available explanatory context. Use explicit summary for a file inventory, patch for exact Git text, structure for symbols, impact for planning, seams for deterministic production-reachability/seam facts, or behavior for HEAD vs Worktree behavioral delta + Tier-1 test verification on pure logic modules (use probe.test({ baseDiff: true }) for stateful, UI, or mocked modules). Missing graph evidence must not erase the change. Direct a/b retains its summary default."],
    parameters: diffParams,
    outputSchema: DIFF_OUTPUT_SCHEMA as any,
    renderCall: renderDiffCall,
    renderResult: renderDiffResult,
    prepareArguments(args: unknown) {
      const norm = normalizeDiffArgs(args) as any;
      if (norm && typeof norm === "object" && !Array.isArray(norm) && "maxEntries" in norm) {
        const softLimit = norm.maxEntries;
        delete norm.maxEntries;
        Object.defineProperty(norm, DIFF_SOFT_LIMIT_SYM, { value: softLimit, enumerable: false, configurable: true });
      }
      return norm;
    },
    async execute(toolCallId, rawParams: any, signal, _onUpdate, ctx) {
      const ctxCallId = typeof (ctx as any)?.toolCallId === "string" ? (ctx as any).toolCallId : undefined;
      const inCodemode = Boolean(options.isCodemodeCall?.(toolCallId) || (ctxCallId && options.isCodemodeCall?.(ctxCallId)));
      const stashedLimit = rawParams && typeof rawParams === "object" ? (rawParams as any)[DIFF_SOFT_LIMIT_SYM] : undefined;
      const mergedRaw = stashedLimit !== undefined && rawParams && typeof rawParams === "object" && !("maxEntries" in rawParams) && !("limit" in rawParams)
        ? { ...rawParams, maxEntries: stashedLimit }
        : rawParams;
      let params: any;
      let view: DiffView;
      let root: string;
      let scope: string | undefined;
      let budget: number;
      let includeUntracked: boolean;
      let maxEntries: number | undefined;
      try {
        params = normalizeDiffArgs(mergedRaw);
        rejectObsoleteNavigationParams("diff", params, ["root", "cwd", "source", "scope", "a", "b", "view", "search", "expand", "budget", "includeUntracked", "maxEntries"]);
        view = normalizeView(params.view ?? (params.a || params.b ? "summary" : "review"));
        const rawDiffRoot = params.root ?? params.cwd;
        root = typeof rawDiffRoot === "string" && isLabCwdSpec(rawDiffRoot)
          ? resolveToolCwd(ctx.cwd, rawDiffRoot, ctx).effectiveCwd
          : resolvePath(ctx.cwd, rawDiffRoot ?? ".");
        scope = params.scope;
        if (params.maxEntries !== undefined) {
          if (typeof params.maxEntries !== "number" || !Number.isFinite(params.maxEntries) || params.maxEntries < 1) {
            throw new ToolCallValidationError("diff limit must be a positive integer.", { received: params.maxEntries });
          }
          maxEntries = Math.max(1, Math.min(2_000, Math.trunc(params.maxEntries)));
        }
        budget = params.budget ?? (inCodemode ? CODEMODE_DIFF_BUDGET_CHARS : DEFAULT_BUDGET);
        requirePositive("diff budget", budget);
        requireNonNegative("diff expand", params.expand ?? 0);
        if (!Number.isSafeInteger(params.expand ?? 0)) throw new ToolCallValidationError("diff expand must be a safe integer count of context lines.", { received: params.expand });
        if (params.includeUntracked !== undefined && typeof params.includeUntracked !== "boolean") throw new ToolCallValidationError("diff includeUntracked must be a boolean.", { received: params.includeUntracked });
        const isUncommitted = !params.source || params.source === "uncommitted";
        includeUntracked = isUncommitted && params.includeUntracked !== false;
        if (params.search !== undefined && (typeof params.search !== "string" || !["structure", "review"].includes(view))) throw new ToolCallValidationError("diff search is a string for structure or repository review/default only.", { received: params.search });
        if (Boolean(params.a) !== Boolean(params.b)) throw new ToolCallValidationError("diff direct comparison requires both a and b.", { received: { a: params.a, b: params.b } });
        if (params.expand !== undefined && !(params.a && params.b && (view === "patch" || view === "summary"))) throw new ToolCallValidationError("diff expand applies only to direct a/b summary or patch comparison.", { received: params.expand });
        if (params.a && (view === "impact" || view === "review" || view === "seams" || view === "behavior")) throw new ToolCallValidationError(`diff ${view} does not support direct a/b comparison.`, { received: { a: params.a, b: params.b } });
      } catch (error) {
        const invalid = boundedInvalidToolCallResult("diff", asToolCallValidationError(error, { accepted: ["{search:'symbol'}", "{view:'summary', source:'uncommitted'}", "{view:'structure', search:'symbol'}", "{a:'before', b:'after', view:'patch'}"], received: params }));
        return { ...invalid, structuredContent: structuredDiffError(typeof params?.view === "string" ? params.view : "review", invalid.content[0].text, validationIssue(invalid)) };
      }

      if (params.a && params.b) {
        const pair = await resolveFilePair(root, params.a, params.b);
        if (!pair.ok) return attachDiffStructured(pair.result, view, [], true);
        if (pair.identical) return attachDiffStructured(resultText(`${view === "summary" ? "Read-only file comparison summary" : "Read-only file comparison patch"}.\nNo changes.`), view, []);
        if (pair.binary) {
          const text = `Binary files differ: ${JSON.stringify(pair.aPath)} (${pair.aBytes} bytes) ↔ ${JSON.stringify(pair.bPath)} (${pair.bBytes} bytes). No textual patch was fabricated.`;
          const binaryReply = diffReplyFits(text, budget) ? resultText(text) : resultText("ERROR: binary comparison identity exceeds the reply allowance. No textual patch was fabricated.", harnessEnvelope({ status: "error", summary: "Binary comparison minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
          return attachDiffStructured(binaryReply, view, [params.a, params.b]);
        }
        if (view === "structure") return attachDiffStructured(await runStructuralDiff({ root, source: params.source, scope, aPath: pair.aPath, bPath: pair.bPath, search: params.search, expand: params.expand, budget, signal, callNative, inCodemode }), view, [params.a, params.b]);
        if (view === "api") return attachDiffStructured(await runApiDiff({ root, source: params.source, scope, aPath: pair.aPath, bPath: pair.bPath, budget, includeUntracked: false, signal, inCodemode }), view, [params.a, params.b]);
        return attachDiffStructured(renderFilePairDiff(pair, params.expand ?? 3, budget, view, inCodemode), view, [params.a, params.b]);
      }

      if (scope) {
        const scoped = canonicalProjectPath(resolvePath(root, scope));
        const rel = relativePath(root, scoped);
        if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
          root = detectProjectRoot(scoped).root;
          scope = relativePath(root, scoped) || ".";
        }
      }

      const activeDiffLab = findActiveLabForPath(root);
      if (activeDiffLab && (!params.source || params.source === "uncommitted")) {
        const labDiff = getLabDiff({
          baseCwd: activeDiffLab.baseCwd,
          sessionId: resolveLabSessionId(ctx),
          branch: activeDiffLab.branch,
          ...(scope ? { paths: [scope] } : {}),
        });
        const changedPaths = labDiff.files.map((f) => f.path);
        if (changedPaths.length === 0) {
          return attachDiffStructured(
            resultText(`@lab diff (${view}): No workspace changes vs real checkout.`),
            view,
            [],
          );
        }
        const summaryLines = labDiff.files.map((f) => `${f.status === "created" ? "A" : f.status === "deleted" ? "D" : "M"} ${f.path}`);
        const body = view === "summary"
          ? `@lab diff summary (${changedPaths.length} file${changedPaths.length === 1 ? "" : "s"} vs real checkout):\n${summaryLines.join("\n")}`
          : `@lab diff (${changedPaths.length} file${changedPaths.length === 1 ? "" : "s"} vs real checkout):\n${summaryLines.join("\n")}\n\n${labDiff.diff}`;
        const bounded = body.length > budget ? `${body.slice(0, budget)}\n…[truncated at ${budget} chars]` : body;
        return attachDiffStructured(resultText(bounded), view, changedPaths);
      }

      const repo = await resolveGitRepo(root);
      if (!repo.ok) return attachDiffStructured(repo.result, view, [], true);
      if (view === "behavior") {
        const srcCheck = validateBehavioralDiffSource(params.source);
        if (!srcCheck.ok) {
          return attachDiffStructured(
            resultText(
              `ERROR: ${srcCheck.error}`,
              harnessEnvelope({ status: "error", summary: srcCheck.error, next_actions: [], artifacts: [] }),
            ),
            view,
            [],
            true,
          );
        }
      }
      const scopeCheck = await validateDiffScope(root, scope, params.source);
      if (!scopeCheck.ok) return attachDiffStructured(scopeCheck.result, view, [], true);

      let reply: any;
      if (view === "patch") reply = attachDiffStructured(await runPatchDiff({ root, source: params.source, scope, budget, includeUntracked, inCodemode }), view);
      else if (view === "structure") reply = attachDiffStructured(await runStructuralDiff({ root, source: params.source, scope, search: params.search, expand: params.expand, budget, signal, callNative, inCodemode }), view);
      else if (view === "api") reply = attachDiffStructured(await runApiDiff({ root, source: params.source, scope, budget, includeUntracked, signal, inCodemode }), view);
      else if (view === "seams") reply = attachDiffStructured(await runSeamsDiff({ root, source: params.source, scope, budget, includeUntracked, signal, inCodemode }), view);
      else if (view === "behavior") reply = attachDiffStructured(await runBehaviorDiff({ root, source: params.source, scope, budget, includeUntracked, signal, inCodemode }), view);
      else if (view === "impact" || view === "review") reply = attachDiffStructured(await runPlanningDiff({ view, root, source: params.source, scope, search: params.search, budget, includeUntracked, signal, callNative, inCodemode }), view);
      else reply = attachDiffStructured(await runSummaryDiff({ root, source: params.source, scope, budget, includeUntracked, signal, callNative, inCodemode }), view);
      if (maxEntries !== undefined && reply?.structuredContent && Array.isArray(reply.structuredContent.files) && reply.structuredContent.files.length > maxEntries) {
        const totalFiles = reply.structuredContent.files.length;
        reply.structuredContent = {
          ...reply.structuredContent,
          files: reply.structuredContent.files.slice(0, maxEntries),
          complete: false,
        };
        if (Array.isArray(reply.content) && reply.content[0]?.type === "text") {
          reply.content[0].text = `${reply.content[0].text}\n\n… capped to limit=${maxEntries} of ${totalFiles} changed files (partial; narrow with scope).`;
        }
      }
      const finalReply = attachGitHeadShiftNotice(reply, repo.topLevel);
      recordLastStructuredResult("diff", rawParams, finalReply.structuredContent, params);
      return finalReply;
    },
  });
}

function normalizeView(value: unknown): DiffView {
  const raw = String(value ?? "summary").trim().toLowerCase();
  const view = raw === "seam" ? "seams" : raw === "behavioral" ? "behavior" : raw;
  if (!VIEWS.has(view)) throw new Error(`diff view must be one of summary, patch, structure, api, impact, review, seams, behavior; got ${JSON.stringify(value)}.`);
  return view as DiffView;
}

async function runSeamsDiff(input: {
  root: string;
  source?: string;
  scope?: string;
  budget: number;
  includeUntracked?: boolean;
  signal?: AbortSignal;
  inCodemode?: boolean;
}) {
  const ceiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 16_000;
  const digest = await computeSeamDigest({
    root: input.root,
    source: input.source,
    scope: input.scope,
    includeUntracked: input.includeUntracked,
    signal: input.signal,
  });
  if (!digest.ok) {
    return resultText(
      digest.text,
      harnessEnvelope({ status: "error", summary: digest.error ?? "Seam digest failed.", next_actions: [], artifacts: [] }),
    );
  }
  let text = digest.text;
  let truncated = false;
  if (!diffReplyFits(text, input.budget, ceiling)) {
    const maxChars = Math.max(512, Math.min(input.budget, ceiling * 3) - 80);
    text = `${text.slice(0, maxChars).trimEnd()}\n… [seams digest truncated for budget; narrow scope or inspect structuredContent.seams]`;
    truncated = true;
  }
  const isPartial = truncated || digest.complete === false;
  const envelope = harnessEnvelope({
    status: isPartial ? "warning" : "success",
    summary: truncated
      ? "Seam digest truncated for budget."
      : digest.complete === false
        ? `Partial seam digest (scanned=${digest.seams.scanned}, capped=${digest.seams.capped}, timedOut=${digest.seams.timedOut}).`
        : "Deterministic composition-seam digest computed.",
    next_actions: [],
    artifacts: [],
  });
  return {
    content: [{ type: "text" as const, text }],
    details: {
      status: isPartial ? "partial" : "complete",
      ...(truncated ? { truncated: true } : {}),
      envelope,
      diff: {
        exactFiles: digest.changed,
        ...(digest.untrackedFiles?.length ? { untrackedFiles: digest.untrackedFiles } : {}),
        seams: digest.seams,
      },
    },
  };
}

async function runBehaviorDiff(input: {
  root: string;
  source?: string;
  scope?: string;
  budget: number;
  includeUntracked?: boolean;
  signal?: AbortSignal;
  inCodemode?: boolean;
}) {
  const ceiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 16_000;
  const srcCheck = validateBehavioralDiffSource(input.source);
  if (!srcCheck.ok) {
    return resultText(
      `ERROR: ${srcCheck.error}`,
      harnessEnvelope({ status: "error", summary: srcCheck.error, next_actions: [], artifacts: [] }),
    );
  }
  const res = await computeBehavioralDiff({
    root: input.root,
    source: srcCheck.source,
    scope: input.scope,
    includeUntracked: input.includeUntracked,
    signal: input.signal,
  });
  if (!res.ok) {
    return resultText(
      res.text,
      harnessEnvelope({ status: "error", summary: res.error ?? "Behavioral diff failed.", next_actions: [], artifacts: [] }),
    );
  }
  let text = res.text;
  let truncated = false;
  if (!diffReplyFits(text, input.budget, ceiling)) {
    const maxChars = Math.max(512, Math.min(input.budget, ceiling * 3) - 80);
    text = `${text.slice(0, maxChars).trimEnd()}\n… [behavioral diff truncated for budget; narrow scope or inspect structuredContent.behavior]`;
    truncated = true;
  }
  const isPartial = truncated || res.complete === false;
  const status = isPartial || res.status === "warning" ? "warning" : "success";
  const envelope = harnessEnvelope({
    status,
    summary: truncated
      ? "Behavioral diff truncated for budget."
      : `Behavioral diff probed ${res.behavior.probedExports.length} export(s): ${res.behavior.verifiedDeltas.length} delta(s), ${res.behavior.regressions.length} regression(s), ${res.behavior.collateralShifts.length} collateral shift(s).`,
    next_actions: [],
    artifacts: [],
  });
  return {
    content: [{ type: "text" as const, text }],
    details: {
      status: isPartial ? "partial" : "complete",
      ...(truncated ? { truncated: true } : {}),
      envelope,
      diff: {
        exactFiles: res.changed,
        ...(res.untrackedFiles?.length ? { untrackedFiles: res.untrackedFiles } : {}),
        behavior: res.behavior,
      },
    },
  };
}


async function resolveFilePair(cwd: string, a: string, b: string): Promise<{ ok: true } & FilePair | { ok: false; result: any }> {
  const aPath = resolvePath(cwd, a);
  const bPath = resolvePath(cwd, b);
  const [aInfo, bInfo] = await Promise.all([stat(aPath).catch(() => undefined), stat(bPath).catch(() => undefined)]);
  if (!aInfo?.isFile() || !bInfo?.isFile()) {
    const missing = [!aInfo?.isFile() ? a : undefined, !bInfo?.isFile() ? b : undefined].filter(Boolean).map(value => trimText(value!, 200)).join(", ");
    const text = `ERROR: diff file-to-file path not found or not a file: ${missing}.\nRoot cause: diff({ a, b }) compares two existing files.\nSafe retry: choose two existing files, then retry diff with both a and b.\nStop condition: do not interpret this as a successful file comparison.`;
    return { ok: false, result: resultText(text) };
  }
  const [aBuffer, bBuffer] = await Promise.all([readFile(aPath), readFile(bPath)]);
  const identical = aBuffer.equals(bBuffer);
  if (identical) return { ok: true, aPath, bPath, identical: true, binary: false, aBytes: aBuffer.length, bBytes: bBuffer.length };
  if (aBuffer.includes(0) || bBuffer.includes(0)) {
    return { ok: true, aPath, bPath, identical: false, binary: true, aBytes: aBuffer.length, bBytes: bBuffer.length };
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return { ok: true, aPath, bPath, aText: decoder.decode(aBuffer), bText: decoder.decode(bBuffer), aDigest: createHash("sha256").update(aBuffer).digest("hex"), bDigest: createHash("sha256").update(bBuffer).digest("hex"), identical: false, binary: false, aBytes: aBuffer.length, bBytes: bBuffer.length };
  } catch {
    return { ok: true, aPath, bPath, identical: false, binary: true, aBytes: aBuffer.length, bBytes: bBuffer.length };
  }
}


function renderFilePairDiff(pair: FilePair, expand: number, budget: number, view: DiffView, inCodemode = false) {
  const ceiling = inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 8_000;
  const header = view === "summary" ? "Read-only file comparison summary. No files were changed by this tool." : "Read-only file comparison patch. No files were changed by this tool.";
  let context = expand;
  for (let attempt = 0; attempt < 9; attempt++) {
    if (attempt === 8) context = 0;
    const notice = context < expand ? `\n[Output incomplete: comparison context reduced to ${context} line(s) to fit the complete reply.]` : "";
    const text = `${header}\n${renderSimpleDiff(pair.aText!, pair.bText!, context)}${notice}`;
    if (diffReplyFits(text, budget, ceiling)) return resultText(text, notice ? harnessEnvelope({ status: "warning", summary: "Paired comparison source retained with reduced context.", next_actions: [], artifacts: [] }) : undefined);
    if (context === 0) break;
    context = Math.floor(context / 2);
  }
  const line = firstChangedLine(pair.aText!, pair.bText!) ?? 1;
  const sides = [
    { side: "A", path: pair.aPath, text: pair.aText!, digest: pair.aDigest },
    { side: "B", path: pair.bPath, text: pair.bText!, digest: pair.bDigest },
  ].map(side => `${side.side}: ${JSON.stringify(side.path)} · captured raw SHA-256 ${side.digest}\n${line <= splitLogicalLines(side.text).lines.length ? `read(${JSON.stringify({ path: `${side.path}:${line}..${line}` })})` : `Compared side ends before line ${line}; no source row exists there.`}`);
  const withheld = `${header}\nPaired source withheld: the comparison cannot fit the ${ceiling}-token ceiling and requested character allowance. No comparison source was delivered.\n${sides.join("\n")}\nRead handoffs inspect current files; verify the captured digests before treating them as these compared versions. A later changed file cannot recover the captured bytes.`;
  if (!diffReplyFits(withheld, budget, ceiling)) return resultText("ERROR: direct Diff budget cannot hold comparison identity and required status. No source delivered; increase the character budget.", harnessEnvelope({ status: "error", summary: "Direct comparison minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
  return resultText(withheld, harnessEnvelope({ status: "warning", summary: "Paired source withheld with exact compared-file identities.", next_actions: [], artifacts: [] }));
}

async function resolveGitRepo(root: string): Promise<{ ok: true; topLevel: string } | { ok: false; result: any }> {
  const run = await execGitBounded(root, ["rev-parse", "--show-toplevel"], { timeoutMs: GIT_SUBPROCESS_TIMEOUT_MS });
  const stdout = run.ok ? run.stdout : "";
  if (!stdout) {
    const text = `ERROR: no git repository found at ${trimText(root, 200)}.\nRoot cause: diff without a/b requires a Git repository root.\nSafe retry: set root to a git repo, set scope within that repo, or compare two files with diff({ a, b, view:"patch" }).\nStop condition: do not treat this as a repository diff until root resolves inside a Git checkout.`;
    return { ok: false, result: resultText(text) };
  }
  return { ok: true, topLevel: stdout.trim() };
}

async function validateDiffScope(root: string, scope?: string, source?: string): Promise<{ ok: true } | { ok: false; result: any }> {
  if (!scope) return { ok: true };
  const scoped = resolvePath(root, scope);
  if (await stat(scoped).catch(() => undefined)) return { ok: true };
  const changed = await runGitDiff(root, gitDiffArgs({ source, scope }, "name-only"), DEFAULT_BUDGET);
  if (changed.ok && changed.stdout.length > 0) return { ok: true };
  const text = `ERROR: diff scope not found: ${trimText(scope, 200)}.\nRoot cause: the path neither exists nor appears in the selected Git change set.\nSafe retry: choose an existing or changed path, remove scope, or set root/source to the intended repository.\nStop condition: do not interpret this as "No changes" for the requested path.`;
  return { ok: false, result: resultText(text) };
}

async function runPatchDiff(input: { root: string; source?: string; scope?: string; budget: number; includeUntracked?: boolean; inCodemode?: boolean }) {
  const ceiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 8_000;
  const run = await runGitDiff(input.root, gitDiffArgs({ ...input, fullIndex: true }, "patch"), input.budget);
  if (!run.ok) return gitFailureResult(run, input.source);
  const overflowEnvelope = run.overflowed
    ? harnessEnvelope({ status: "warning", summary: "Git patch output exceeded maxBuffer; captured patch is incomplete.", next_actions: [], artifacts: [], diagnostics: ["git patch output exceeded maxBuffer; narrow scope."] })
    : undefined;
  const changed = extractPatchChangedPaths(run.stdout);
  const untrackedPaths = await listUntrackedFiles(input.root, input.scope);
  const includeUntracked = Boolean(input.includeUntracked && untrackedPaths.length > 0);
  let untracked = formatUntrackedBanner(untrackedPaths, includeUntracked);
  const untrackedBlocks = includeUntracked ? await buildUntrackedPreviews(input.root, untrackedPaths) : [];
  const prefix = () => `Read-only ${sourceLabel(input.source)} patch${scopeLabel(input.scope)}. ${untracked}\n`;
  const trackedBody = run.stdout;
  const combineBody = (blocks: string[]) => {
    const parts: string[] = [];
    if (trackedBody) parts.push(trackedBody.trimEnd());
    if (blocks.length) parts.push(blocks.join("\n\n"));
    return parts.length ? parts.join("\n\n") : "No changes.";
  };
  if (!trackedBody && untrackedBlocks.length) {
    const kept: string[] = [];
    for (const block of untrackedBlocks) {
      kept.push(block);
      if (!diffReplyFits(prefix() + combineBody(kept), input.budget, ceiling)) { kept.pop(); break; }
    }
    const body = kept.length ? combineBody(kept) : `Untracked file previews omitted for budget (${untrackedPaths.length} file(s)): ${formatList(untrackedPaths, 12)}.`;
    const text = prefix() + body;
    if (diffReplyFits(text, input.budget, ceiling)) {
      const partial = Boolean(run.overflowed) || kept.length < untrackedBlocks.length;
      const res = resultText(text, partial ? (overflowEnvelope ?? harnessEnvelope({ status: "warning", summary: "Untracked file previews partially displayed within budget.", next_actions: [], artifacts: [] })) : undefined);
      return attachDiffStructured(withUntrackedDetails(res, untrackedPaths), "patch", changed, false, untrackedPaths);
    }
  }
  const fullWithUntracked = prefix() + combineBody(untrackedBlocks);
  if (diffReplyFits(fullWithUntracked, input.budget, ceiling)) {
    return attachDiffStructured(withUntrackedDetails(resultText(fullWithUntracked, overflowEnvelope), includeUntracked ? untrackedPaths : undefined), "patch", changed, false, includeUntracked ? untrackedPaths : undefined);
  }
  if (untrackedBlocks.length) {
    const kept: string[] = [];
    for (const block of untrackedBlocks) {
      kept.push(block);
      if (!diffReplyFits(prefix() + combineBody(kept), input.budget, ceiling)) { kept.pop(); break; }
    }
    const fittedWithUntracked = prefix() + combineBody(kept);
    if (diffReplyFits(fittedWithUntracked, input.budget, ceiling)) {
      const res = resultText(fittedWithUntracked, harnessEnvelope({ status: "warning", summary: "Complete captured patch retained; untracked file previews partially displayed for budget.", next_actions: [], artifacts: [] }));
      return attachDiffStructured(withUntrackedDetails(res, untrackedPaths), "patch", changed, false, untrackedPaths);
    }
  }
  const fullText = prefix() + (run.stdout || "No changes.");
  if (diffReplyFits(fullText, input.budget, ceiling)) return attachDiffStructured(withUntrackedDetails(resultText(fullText, overflowEnvelope), includeUntracked ? untrackedPaths : undefined), "patch", changed, false, includeUntracked ? untrackedPaths : undefined);
  if (untracked.includes(": ")) {
    untracked = untracked.replace(/: [\s\S]*$/, ": names withheld for budget.");
    const reduced = prefix() + (run.stdout || "No changes.");
    if (diffReplyFits(reduced, input.budget, ceiling)) return attachDiffStructured(withUntrackedDetails(resultText(reduced, harnessEnvelope({ status: "warning", summary: "Complete captured patch retained; untracked filename detail withheld.", next_actions: [], artifacts: [] })), includeUntracked ? untrackedPaths : undefined), "patch", changed, false, includeUntracked ? untrackedPaths : undefined);
  }
  const starts = [...run.stdout.matchAll(/^diff --(?:git|cc|combined) /gm)].map(match => match.index!);
  const blocks = starts[0] === 0 ? starts.map((start, index) => run.stdout.slice(start, starts[index + 1] ?? run.stdout.length)) : [];
  const partial = new Map<number, { header: string; hunks: string[]; selected: Set<number> }>();
  const receipt = (index: number) => {
    const lines = blocks[index].split("\n");
    const part = partial.get(index);
    const missingHunk = part ? part.hunks.find((_, hunk) => !part.selected.has(hunk))?.split("\n", 1)[0] : lines.find(line => line.startsWith("@@ "));
    return [lines[0], lines.find(line => line.startsWith("index ")), missingHunk].filter(Boolean).join("\n");
  };
  const shown = new Set<number>();
  let receiptLimit = Math.min(4, blocks.length);
  const compose = () => {
    const omitted = blocks.map((_, index) => index).filter(index => !shown.has(index) && (!partial.has(index) || partial.get(index)!.selected.size < partial.get(index)!.hunks.length));
    const source = blocks.flatMap((block, index) => {
      if (shown.has(index)) return [block];
      const part = partial.get(index);
      return part?.selected.size ? [part.header + part.hunks.filter((_, hunk) => part.selected.has(hunk)).join("")] : [];
    });
    return [prefix(), ...source,
      omitted.length ? `Patch incomplete: ${omitted.length} captured file patch(es) withheld in whole or part for the 8,000-token ceiling or character allowance. Displayed hunks are complete; this is not an exhaustive patch.` : blocks.length ? "All captured file patches displayed; ancillary filename detail withheld for budget." : "Patch source withheld; complete Git file boundaries unavailable.",
      ...(omitted.length ? ["Withheld file identities / captured Git blob IDs / first missing hunk locators (not patch source):", ...omitted.slice(0, receiptLimit).map(receipt), ...(omitted.length > receiptLimit ? [`${omitted.length - receiptLimit} additional file receipt(s) omitted; narrow scope.`] : [])] : []),
      ...(!blocks.length ? ["Complete Git file boundaries unavailable; no empty comparison is inferred."] : []),
      "Narrow scope, or use review/search for changed-unit selection within a file. This starts a new comparison. Index hashes identify full captured Git blobs, not raw SHA-256 or an applied subset; a working-tree after object may not exist in Git. Changed current bytes cannot recover a withheld version.",
    ].join("\n");
  };
  const fit = () => {
    let text = compose();
    while (!diffReplyFits(text, input.budget, ceiling) && receiptLimit > 0) { receiptLimit--; text = compose(); }
    return diffReplyFits(text, input.budget, ceiling);
  };
  if (!fit()) return resultText("ERROR: patch budget cannot hold comparison identity and omission/status evidence. No patch source delivered; increase the character budget within the 8,000-token ceiling.", harnessEnvelope({ status: "error", summary: "Patch minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
  for (let index = 0; index < blocks.length; index++) {
    const previousLimit = receiptLimit;
    shown.add(index);
    if (fit()) continue;
    shown.delete(index); receiptLimit = previousLimit;
    // Reuse captured unified-hunk boundaries rather than treating a whole file
    // as indivisible. Other Git formats retain whole-record fitting above.
    const positions = [...blocks[index].matchAll(/^@@ /gm)].map(match => match.index!);
    if (positions.length < 2) continue;
    const part = { header: blocks[index].slice(0, positions[0]), hunks: positions.map((start, hunk) => blocks[index].slice(start, positions[hunk + 1] ?? blocks[index].length)), selected: new Set<number>() };
    partial.set(index, part);
    for (let hunk = 0; hunk < part.hunks.length; hunk++) {
      const previousHunkLimit = receiptLimit;
      part.selected.add(hunk);
      if (!fit()) { part.selected.delete(hunk); receiptLimit = previousHunkLimit; }
    }
    if (!part.selected.size) partial.delete(index);
  }
  return attachDiffStructured(withUntrackedDetails(resultText(compose(), harnessEnvelope({ status: "warning", summary: "Complete captured patches/hunks retained with explicit omissions and version locators.", next_actions: [], artifacts: [] })), includeUntracked ? untrackedPaths : undefined), "patch", changed, false, includeUntracked ? untrackedPaths : undefined);
}

export interface PorcelainTrackedChange {
  status: string;
  path: string;
  previousPath?: string;
}

export function parsePorcelainStatus(stdout: string): { tracked: PorcelainTrackedChange[]; untracked: string[] } {
  const tracked: PorcelainTrackedChange[] = [];
  const untracked: string[] = [];
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const file = rec.slice(3);
    if (xy === "??") {
      untracked.push(file);
    } else if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      const prev = entries[++i] ?? "";
      tracked.push({ status: xy.trim() || "R", path: file, ...(prev ? { previousPath: prev } : {}) });
    } else {
      const code = xy[1] && xy[1] !== " " ? xy[1] : xy[0] || "M";
      tracked.push({ status: code, path: file });
    }
  }
  return { tracked, untracked: untracked.sort() };
}
interface ParsedNumstatEntry {
  label: string;
  added?: number;
  deleted?: number;
}

function parseNumstat(stdout: string): Map<string, ParsedNumstatEntry> {
  const map = new Map<string, ParsedNumstatEntry>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [addedRaw, deletedRaw, ...rest] = parts;
    const file = rest.join("\t");
    if (!file) continue;
    if (addedRaw === "-" || deletedRaw === "-") {
      map.set(file, { label: "(binary)" });
    } else {
      const added = Number(addedRaw);
      const deleted = Number(deletedRaw);
      map.set(file, {
        label: `(+${addedRaw}/-${deletedRaw})`,
        ...(Number.isFinite(added) ? { added } : {}),
        ...(Number.isFinite(deleted) ? { deleted } : {}),
      });
    }
  }
  return map;
}

export type DiffReviewLayer = "contracts" | "core" | "wiring" | "tests" | "generated_or_lock";

const DIFF_LAYER_ORDER: readonly DiffReviewLayer[] = [
  "contracts",
  "core",
  "wiring",
  "tests",
  "generated_or_lock",
];

const LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "cargo.lock",
  "poetry.lock",
  "gemfile.lock",
  "composer.lock",
  "pipfile.lock",
  "flake.lock",
  "go.sum",
  "npm-shrinkwrap.json",
  "shrinkwrap.json",
]);

const CONTRACT_BASENAMES = new Set([
  "cargo.toml",
  "package.json",
  "pyproject.toml",
  "go.mod",
  "buf.yaml",
  "buf.gen.yaml",
]);

export function classifyDiffReviewLayer(filePath: string): DiffReviewLayer {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const lower = norm.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;

  if (
    LOCKFILE_BASENAMES.has(base)
    || /(?:^|\/)(?:dist|build|out|coverage|__snapshots__|generated|\.next|\.nuxt)\//.test(lower)
    || /\.(?:snap|min\.js|min\.css|generated\.[^/]+|pb\.go|pb\.ts|g\.dart)$/.test(lower)
  ) {
    return "generated_or_lock";
  }
  if (
    /(?:^|\/)(?:tests?|__tests__|e2e|specs?|__mocks__|__fixtures__)\//.test(lower)
    || /\.(?:test|spec)\.[^/]+$/.test(base)
    || /^test_[^/]+\.py$/.test(base)
    || /(?:_test\.(?:go|rs|py)|_spec\.rb)$/.test(base)
  ) {
    return "tests";
  }
  if (
    CONTRACT_BASENAMES.has(base)
    || /^tsconfig(?:\.[^/]+)?\.json$/.test(base)
    || /^(?:openapi|swagger)(?:[-_.][^/]+)?\.(?:ya?ml|json)$/.test(base)
    || /\.(?:proto|graphql|gql|sql|prisma|avsc|d\.ts)$/.test(base)
    || /(?:^|\/)(?:schemas?|types?|interfaces?|contracts?|migrations?|alembic|protos?|openapi|idl)(?:\/|[-_.])/.test(lower)
  ) {
    return "contracts";
  }
  if (
    /(?:^|\/)(?:ui|routes?|tools?|cli|controllers?|handlers?|pages?|components?|views?|commands?|middleware|endpoints?|adapters?|server|frontend|web)\//.test(lower)
    || /\.(?:tsx|jsx|vue|svelte|css|scss|less|html)$/.test(base)
    || /^(?:index|main|cli|server|router|routes)\.(?:[cm]?[tj]s|rs|go|py)$/.test(base)
  ) {
    return "wiring";
  }
  return "core";
}

function selectCleanStructuralScopes(targets: string[], excluded: string[], requestedScope?: string): string[] {
  if (requestedScope) return [requestedScope];
  const excludedNorm = excluded.map(p => p.replace(/\\/g, "/"));
  const scopes: string[] = [];
  const scopeSet = new Set<string>();
  for (const rawTarget of targets) {
    const target = rawTarget.replace(/\\/g, "/");
    const parts = target.split("/");
    let chosen = target;
    // Walk upward while the directory prefix does not overlap any excluded file.
    for (let depth = parts.length - 1; depth >= 1; depth--) {
      const prefix = parts.slice(0, depth).join("/");
      const prefixSlash = `${prefix}/`;
      const overlapsExcluded = excludedNorm.some(ex => ex === prefix || ex.startsWith(prefixSlash));
      if (!overlapsExcluded) chosen = prefix;
      else break;
    }
    if (!scopeSet.has(chosen)) {
      scopeSet.add(chosen);
      scopes.push(chosen);
    }
  }
  // Drop scopes already covered by a broader selected directory scope.
  return scopes.filter(s => !scopes.some(other => other !== s && s.startsWith(`${other}/`)));
}

async function runBoundedSummaryStructuralDiff(
  input: { root: string; source?: string; scope?: string; budget: number; signal?: AbortSignal; callNative: PiNavCaller },
  changed: PorcelainTrackedChange[],
  budget: number,
): Promise<{ ok: true; output: NativeOutput; boundedNote?: string } | { ok: false; message: string } | undefined> {
  if (changed.length === 0) return undefined;
  const primaryTargets = changed.filter(item => {
    const layer = classifyDiffReviewLayer(item.path);
    return layer === "contracts" || layer === "core" || layer === "wiring";
  });
  const nonGenerated = changed.filter(item => classifyDiffReviewLayer(item.path) !== "generated_or_lock");
  // Normal-size tracked diff (<=40 tracked files, even if 40+ untracked .snap/lockfiles exist): single fast pass.
  if (changed.length <= 40) {
    if (nonGenerated.length === 0) return undefined;
    return structuralDiffOutput(input, budget);
  }
  const pool = primaryTargets.length > 0 ? primaryTargets : nonGenerated;
  if (pool.length === 0) return undefined;
  const capped = pool.length > 40;
  const targets = pool.slice(0, 40);
  const targetSet = new Set(targets.map(t => t.path.replace(/\\/g, "/")));
  const excludedPaths = changed
    .map(c => c.path.replace(/\\/g, "/"))
    .filter(p => !targetSet.has(p));
  const scopes = selectCleanStructuralScopes([...targetSet], excludedPaths, input.scope);
  const filterOutputToTargets = (output: NativeOutput): NativeOutput => {
    const data = (output.structured?.data ?? {}) as any;
    const files = Array.isArray(data.files)
      ? data.files.filter((f: any) => typeof f?.path === "string" && targetSet.has(f.path.replace(/\\/g, "/")))
      : [];
    const symbols = Array.isArray(data.symbols)
      ? data.symbols.filter((s: any) => typeof s?.location?.path === "string" && targetSet.has(s.location.path.replace(/\\/g, "/")))
      : [];
    const locations = Array.isArray(data.locations)
      ? data.locations.filter((l: any) => typeof l?.path === "string" && targetSet.has(l.path.replace(/\\/g, "/")))
      : [];
    return {
      ...output,
      structured: {
        ...output.structured,
        data: { ...data, files, symbols, locations },
        completeness: {
          ...(output.structured?.completeness ?? {}),
          complete: !capped && output.structured?.completeness?.complete !== false,
        },
      },
    };
  };
  const boundedNote = capped
    ? `Bounded to top 40 of ${pool.length} contracts/core/wiring files (${excludedPaths.length} generated/lock/other files excluded).`
    : excludedPaths.length > 0
      ? `Filtered out ${excludedPaths.length} generated/lock/non-core file(s) for structural analysis.`
      : undefined;
  if (scopes.length === 0 || scopes.length > 12) {
    const res = await structuralDiffOutput(input, budget);
    return res.ok ? { ok: true, output: filterOutputToTargets(res.output), boundedNote } : res;
  }
  const deadline = performance.now() + 4_000;
  const mergedFiles: any[] = [];
  const mergedSymbols: any[] = [];
  const mergedLocations: any[] = [];
  const seenFiles = new Set<string>();
  const seenSymbols = new Set<string>();
  const textParts: string[] = [];
  let firstStructured: NativeOutput["structured"] | undefined;
  let allComplete = !capped;
  let lastError: string | undefined;
  for (const scope of scopes) {
    if (input.signal?.aborted || performance.now() >= deadline) {
      allComplete = false;
      break;
    }
    const res = await structuralDiffOutput({ ...input, scope }, budget);
    if (!res.ok) {
      lastError = res.message;
      allComplete = false;
      continue;
    }
    const filtered = filterOutputToTargets(res.output);
    if (!firstStructured) firstStructured = filtered.structured;
    if (filtered.structured?.completeness?.complete === false) allComplete = false;
    if (filtered.text) textParts.push(filtered.text);
    const data = filtered.structured?.data as any;
    for (const f of Array.isArray(data?.files) ? data.files : []) {
      const k = String(f?.path ?? "");
      if (k && !seenFiles.has(k)) { seenFiles.add(k); mergedFiles.push(f); }
    }
    for (const s of Array.isArray(data?.symbols) ? data.symbols : []) {
      const k = `${s?.location?.path ?? ""}:${s?.location?.start ?? ""}:${s?.name ?? ""}:${s?.change ?? ""}`;
      if (!seenSymbols.has(k)) { seenSymbols.add(k); mergedSymbols.push(s); }
    }
    for (const l of Array.isArray(data?.locations) ? data.locations : []) mergedLocations.push(l);
  }
  if (!firstStructured) {
    return lastError ? { ok: false, message: lastError } : undefined;
  }
  return {
    ok: true,
    boundedNote,
    output: {
      text: textParts.join("\n"),
      structured: {
        ...firstStructured,
        data: { files: mergedFiles, symbols: mergedSymbols, locations: mergedLocations },
        completeness: { ...(firstStructured.completeness ?? {}), complete: allComplete },
      },
    },
  };
}

async function runSummaryDiff(input: { root: string; source?: string; scope?: string; budget: number; includeUntracked?: boolean; signal?: AbortSignal; callNative: PiNavCaller; inCodemode?: boolean }) {
  const summaryCeiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 4_000;
  const isUncommitted = !input.source || input.source === "uncommitted";
  let incompleteExtractionNotes: string[] = [];
  try {
    const radar = detectIncompleteExtractions({
      root: input.root,
      source: input.source,
      scope: input.scope,
      budgetMs: 5,
    });
    incompleteExtractionNotes = radar.slice(0, 3).map(r => r.message);
  } catch {}
  let changed: PorcelainTrackedChange[] = [];
  let untrackedPaths: string[] = [];
  let numstat = new Map<string, ParsedNumstatEntry>();
  let bufferOverflowed = false;

  if (isUncommitted) {
    // D1 fast path (<50ms even on 500+ dirty files): single porcelain -z + numstat in parallel.
    const statusArgs = ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "-uall", ...(input.scope ? ["--", input.scope] : [])];
    const numstatArgs = ["-c", "core.quotePath=false", "diff", "--numstat", ...(input.scope ? ["--", input.scope] : [])];
    const [statusRun, numstatRun] = await Promise.all([
      execGitBounded(input.root, statusArgs, { signal: input.signal }),
      execGitBounded(input.root, numstatArgs, { signal: input.signal }),
    ]);
    if (!statusRun.ok) return gitFailureResult({ stdout: statusRun.stdout, stderr: statusRun.stderr, ok: false, unknownSource: isUnknownDiffSource(statusRun.stderr) }, input.source);
    if (statusRun.overflowed || numstatRun.overflowed) bufferOverflowed = true;
    const parsed = parsePorcelainStatus(statusRun.stdout);
    changed = parsed.tracked;
    untrackedPaths = parsed.untracked;
    if (numstatRun.ok) numstat = parseNumstat(numstatRun.stdout);
  } else {
    const [run, numstatRun] = await Promise.all([
      runGitDiff(input.root, gitDiffArgs(input, "name-status"), input.budget),
      execGitBounded(input.root, ["-c", "core.quotePath=false", "diff", "--numstat", ...(input.source === "staged" ? ["--cached"] : ["--end-of-options", input.source!]), ...(input.scope ? ["--", input.scope] : [])], { signal: input.signal }),
    ]);
    if (!run.ok) return gitFailureResult(run, input.source);
    if ((run as any).overflowed || numstatRun.overflowed) bufferOverflowed = true;
    changed = parseNameStatus(run.stdout);
    if (numstatRun.ok) numstat = parseNumstat(numstatRun.stdout);
    untrackedPaths = input.includeUntracked ? await listUntrackedFiles(input.root, input.scope) : [];
  }
  const includeUntracked = Boolean(input.includeUntracked && untrackedPaths.length > 0);
  let untracked = formatUntrackedBanner(untrackedPaths, includeUntracked);
  const totalDirty = changed.length + untrackedPaths.length;
  const untrackedRows = includeUntracked
    ? (totalDirty > 40 ? untrackedPaths.slice(0, 80).map(p => `- ?? ${p}`) : await buildUntrackedSummaryRows(input.root, untrackedPaths, 80))
    : [];
  // Group changed files in dependency-review layer order (contracts -> core -> wiring -> tests -> generated_or_lock).
  const layeredChanged = changed.map((item, idx) => ({ item, idx, layer: classifyDiffReviewLayer(item.path) }));
  layeredChanged.sort((a, b) => {
    const la = DIFF_LAYER_ORDER.indexOf(a.layer);
    const lb = DIFF_LAYER_ORDER.indexOf(b.layer);
    return la !== lb ? la - lb : a.idx - b.idx;
  });
  changed = layeredChanged.map(entry => entry.item);
  const layerCounts = new Map<DiffReviewLayer, number>();
  for (const entry of layeredChanged) {
    layerCounts.set(entry.layer, (layerCounts.get(entry.layer) ?? 0) + 1);
  }
  const presentLayers = DIFF_LAYER_ORDER.filter(l => (layerCounts.get(l) ?? 0) > 0);
  const showLayerGrouping = presentLayers.length > 1 || (layerCounts.get("generated_or_lock") ?? 0) > 0;
  // Filter out generated_or_lock and keep bounded AST structural analysis alive on up to 40 contracts/core/wiring files.
  const structural = await runBoundedSummaryStructuralDiff(input, changed, Math.min(input.budget, 8000));
  let showStructure = !!structural;
  let shown = Math.min(changed.length, input.inCodemode ? changed.length : 80);
  let shownUntracked = untrackedRows.length;
  let withheldUntracked = false;
  const compose = () => {
    const lines: string[] = [`Read-only ${sourceLabel(input.source)} summary${scopeLabel(input.scope)}.`, untracked, ""];
    if (changed.length) {
      lines.push(`Changed files (${changed.length})`);
      if (showLayerGrouping) {
        lines.push(`Layers: ${presentLayers.map(l => `${l} (${layerCounts.get(l)})`).join(" · ")}`);
      }
      let activeLayer: DiffReviewLayer | undefined;
      for (const entry of layeredChanged.slice(0, shown)) {
        if (showLayerGrouping && entry.layer !== activeLayer) {
          activeLayer = entry.layer;
          lines.push(`[${activeLayer}]`);
        }
        const item = entry.item;
        const statTag = numstat.get(item.path)?.label;
        const label = item.previousPath ? `${item.previousPath} → ${item.path}` : item.path;
        lines.push(`- ${item.status} ${label}${statTag ? ` ${statTag}` : ""}`);
      }
      if (shown < changed.length) lines.push(`... ${changed.length - shown} more changed file(s) omitted; narrow scope.`);
    } else if (!includeUntracked) {
      lines.push("No tracked changed files detected.");
    }
    if (includeUntracked) {
      if (changed.length) lines.push("");
      lines.push(`Untracked files (${untrackedPaths.length})`);
      lines.push(...untrackedRows.slice(0, shownUntracked));
      const omittedUntracked = untrackedPaths.length - shownUntracked;
      if (omittedUntracked > 0) lines.push(`... ${omittedUntracked} more untracked file(s) omitted; narrow scope.`);
    }
    if (showStructure && structural) {
      const structHeader = structural.ok && structural.boundedNote
        ? `Changed-symbol structure (${structural.boundedNote})`
        : "Changed-symbol structure";
      lines.push("", structHeader, structural.ok ? compactStructuralSummary(structural.output.structured) : structural.message);
    } else if (structural) {
      lines.push(structural.ok ? "Changed-symbol detail withheld for budget; use view:'structure' with a narrower scope." : "Changed-symbol structure unavailable; diagnostic detail withheld for budget.");
    }
    if (incompleteExtractionNotes.length > 0) {
      lines.push("", ...incompleteExtractionNotes);
    }
    return lines.join("\n");
  };
  let text = compose();
  if (!diffReplyFits(text, input.budget, summaryCeiling) && showStructure) { showStructure = false; text = compose(); }
  while (!diffReplyFits(text, input.budget, summaryCeiling) && shownUntracked > 0) { shownUntracked--; withheldUntracked = true; text = compose(); }
  if (!diffReplyFits(text, input.budget, summaryCeiling) && untracked.includes(": ")) {
    untracked = untracked.replace(/: [\s\S]*$/, ": names withheld for budget."); withheldUntracked = true; text = compose();
  }
  while (!diffReplyFits(text, input.budget, summaryCeiling) && shown > 0) { shown--; text = compose(); }
  if (!diffReplyFits(text, input.budget, summaryCeiling)) return resultText("ERROR: Diff summary budget cannot hold comparison identity and omission/status evidence. No inventory delivered; increase the character budget.", harnessEnvelope({ status: "error", summary: "Summary minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
  const incomplete = bufferOverflowed || shown < changed.length || (includeUntracked && shownUntracked < untrackedPaths.length) || withheldUntracked || !!structural && (!showStructure || !structural.ok || structural.output.structured.completeness?.complete === false);
  const envelope = harnessEnvelope({ status: incomplete ? "warning" : "success", summary: incomplete ? "Diff summary returned partial current-change evidence with visible omissions." : "Diff summary returned the current Git file inventory.", next_actions: [], artifacts: [], diagnostics: [...(bufferOverflowed ? ["git subprocess output exceeded maxBuffer; inventory truncated."] : []), ...(structural && !structural.ok && showStructure ? [structural.message] : [])] });
  const changedPaths = changed.map(item => item.path);
  const structuredFiles: StructuredDiffFileItem[] = layeredChanged.map(({ item, layer }) => {
    const statEntry = numstat.get(item.path);
    return {
      path: item.path,
      status: item.status,
      layer,
      ...(item.previousPath ? { previousPath: item.previousPath } : {}),
      ...(statEntry?.added !== undefined ? { added: statEntry.added } : {}),
      ...(statEntry?.deleted !== undefined ? { deleted: statEntry.deleted } : {}),
    };
  });
  const structuredSymbols = structural?.ok ? extractStructuredDiffSymbols(structural.output.structured) : undefined;
  const untrackedOut = includeUntracked ? untrackedPaths : undefined;
  if (structural?.ok && showStructure) {
    const result = nativeToolResult(text, structural.output.structured, envelope);
    const baseRes = result.content[0].text === text
      ? result
      : resultText(text, harnessEnvelope({ status: "warning", summary: "Visible file inventory and structural summary retained; oversized native metadata withheld.", next_actions: [], artifacts: [] }));
    const enriched = withDiffMetaDetails(withUntrackedDetails(baseRes, untrackedOut), { files: structuredFiles, symbols: structuredSymbols });
    return attachDiffStructured(enriched, "summary", changedPaths, false, untrackedOut);
  }
  return { content: [{ type: "text" as const, text }], details: { status: incomplete ? "partial" : "complete", ...(bufferOverflowed ? { truncated: true } : {}), envelope, diff: { exactFiles: changedPaths, files: structuredFiles, ...(structuredSymbols?.length ? { symbols: structuredSymbols } : {}), ...(untrackedOut ? { untrackedFiles: untrackedOut } : {}), displayedFileCount: shown } } };
}

function compactStructuralSummary(structured: NativeOutput["structured"], limit = 12): string {
  const data = structured?.data as any;
  const symbols = Array.isArray(data?.symbols) ? data.symbols.filter((symbol: any) => symbol?.change !== "unchanged") : [];
  if (!symbols.length) return "No changed symbols returned by the structural diff.";
  const shown = symbols.slice(0, limit);
  const lines = shown.map((symbol: any) => {
    const location = symbol?.location ?? {};
    const range = `${location.path ?? "?"}:${location.start ?? "?"}..${location.end ?? location.start ?? "?"}`;
    return `- ${String(symbol?.change ?? "changed").replaceAll("_", " ")} · ${range} · ${symbol?.name ?? location.label ?? "symbol"}`;
  });
  if (symbols.length > shown.length) lines.push(`... ${symbols.length - shown.length} more changed symbol(s); use view:'structure' for the bounded structural detail.`);
  return lines.join("\n");
}

async function runStructuralDiff(input: { root: string; source?: string; scope?: string; aPath?: string; bPath?: string; search?: string; expand?: number; budget: number; signal?: AbortSignal; callNative: PiNavCaller; inCodemode?: boolean }) {
  const ceiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 16_000;
  const structural = await structuralDiffOutput(input, input.budget);
  if (!structural.ok) return resultText(structural.message);
  const leads = nativeLocationLeads(structural.output.structured).slice(0, 12);
  const authorityLeads = selectAuthorityLeads(leads, 12);
  const proof = authorityLeads.length
    ? await prepareExactLeads({ cwd: input.root, nativeText: structural.output.text, leads: authorityLeads, signal: input.signal, callNative: input.callNative })
    : undefined;
  const text = proof?.text ?? structural.output.text;
  const incomplete = structural.output.structured.completeness?.complete === false;
  const envelope = incomplete
    ? harnessEnvelope({ status: "warning", summary: "Structural diff returned partial evidence with explicit omissions.", next_actions: [], artifacts: [], diagnostics: structural.output.structured.diagnostics })
    : envelopeForLeads("Structural diff returned changed-symbol evidence.", leads);
  const structuredFiles = extractStructuredDiffFiles(structural.output.structured);
  const structuredSymbols = extractStructuredDiffSymbols(structural.output.structured);
  const result = nativeToolResult(text, structural.output.structured, envelope);
  // D1: Keep un-withheld structural diff output whenever the text itself fits (never let sidecar bloat withhold valid structural output).
  if (diffReplyFits(text, input.budget, ceiling)) {
    if (proof) proof.commit();
    if (result.content[0].text === text) return withDiffMetaDetails(result, { files: structuredFiles, symbols: structuredSymbols });
    return withDiffMetaDetails({ content: [{ type: "text" as const, text }], details: { envelope, native: { data: structural.output.structured.data, completeness: structural.output.structured.completeness } } }, { files: structuredFiles, symbols: structuredSymbols });
  }
  if (diffReplyFits(structural.output.text, input.budget, ceiling)) {
    return withDiffMetaDetails(resultText(structural.output.text, harnessEnvelope({ status: "warning", summary: "Captured structural comparison retained without expanded current-source handoff.", next_actions: [], artifacts: [] })), { files: structuredFiles, symbols: structuredSymbols });
  }
  const data = structural.output.structured.data as any;
  const files: string[] | undefined = Array.isArray(data?.files) ? data.files.flatMap((file: any) => typeof file?.path === "string" ? [file.path] : []) : undefined;
  const identity = input.aPath && input.bPath ? `A ${JSON.stringify(input.aPath)} ↔ B ${JSON.stringify(input.bPath)}` : sourceLabel(input.source);
  let limit = 12;
  const compose = () => [
    `Read-only structural comparison: ${identity}${scopeLabel(input.scope)}.`,
    "Comparison source withheld for output limits. No source authority granted.",
    ...(files ? [`Changed files reported (${files.length}): ${formatList(files, limit)}`] : ["Changed-file inventory unavailable; no zero change set is inferred."]),
    "Changed-symbol locators, not displayed comparison source:", compactStructuralSummary(structural.output.structured, limit),
    "Use a narrower scope/search for a new structural comparison. These locators do not retain historical bytes; current-file reads are not the withheld comparison.",
  ].join("\n");
  let bounded = compose();
  while (!diffReplyFits(bounded, input.budget, ceiling) && limit > 0) { limit--; bounded = compose(); }
  if (!diffReplyFits(bounded, input.budget, ceiling)) return resultText("ERROR: structural Diff budget cannot hold comparison identity and omission/status evidence. No source delivered; increase the character budget.", harnessEnvelope({ status: "error", summary: "Structural comparison minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
  return attachDiffStructured(withDiffMetaDetails(resultText(bounded, harnessEnvelope({ status: "warning", summary: "Structural source withheld; bounded comparison locators retained.", next_actions: [], artifacts: [] })), { files: structuredFiles, symbols: structuredSymbols }), "structure", files ?? []);
}

async function structuralDiffOutput(
  input: { root: string; source?: string; scope?: string; aPath?: string; bPath?: string; search?: string; expand?: number; review?: boolean; budget: number; signal?: AbortSignal; callNative: PiNavCaller },
  budget: number,
): Promise<{ ok: true; output: NativeOutput } | { ok: false; message: string }> {
  try {
    const output = await input.callNative({
      root: input.root,
      operation: "pi_nav_diff",
      args: compact({
        source: input.aPath && input.bPath ? undefined : diffSourceForNative(input.source),
        scope: input.scope,
        a: input.aPath,
        b: input.bPath,
        search: input.search,
        expand: input.expand,
        review: input.review,
        budget: Math.max(1000, Math.floor(budget)),
      }),
      timeoutMs: 25_000,
      signal: input.signal,
    });
    return { ok: true, output };
  } catch (error) {
    input.signal?.throwIfAborted();
    return { ok: false, message: ["ERROR: structural diff failed; no fallback navigation was used.", `Reason: ${error instanceof Error ? error.message : String(error)}`, "Query-time diff never builds, indexes, calls providers, or mutates state."].join("\n") };
  }
}

function reviewSelectionUnavailable() {
  return resultText("Diff review selection unavailable: paired change units could not be verified; search was not ignored. Use view:'patch' for the unfiltered comparison or retry when structured selection is available.",
    harnessEnvelope({ status: "error", summary: "Changed-unit selection unavailable, not a zero match.", next_actions: [], artifacts: [] }));
}

// ---------------------------------------------------------------------------
// Indexed planning adapter (impact/review)
//
// One current file-seeded indexed projection feeds both views. When no indexed
// owner published planning, the reader reports `undefined` and the view keeps
// its exact Git and paired native evidence with planning explicitly unavailable;
// no other graph backend is queried and no coverage/risk/flow verdict is
// fabricated.
// planning candidates: no source authority is minted from graph coordinates
// and no coverage/risk/flow verdict is fabricated.
const INDEXED_PLANNING_UNSUPPORTED = "Planning evidence not provided by the indexed graph (explicit, not a zero result): test coverage/test gaps, risk scoring, affected flows.";
const INDEXED_PLANNING_QUERY = "current-file impact";

/** Seeds must be current files: the indexed graph refuses deleted, stale or
 *  non-admitted identities, while exact Git evidence keeps the full change set. */
function planningSeeds(root: string, files: string[]): { seeds: string[]; excluded: string[] } {
  const seeds: string[] = [], excluded: string[] = [];
  for (const file of files) {
    let current = false;
    try { current = statSync(resolvePath(root, file)).isFile(); } catch { current = false; }
    (current ? seeds : excluded).push(file);
  }
  return { seeds, excluded };
}

interface IndexedPlanning { kind: "absent" | "refused" | "ready"; reason?: string; evidence?: any; output?: NativeOutput }

async function readIndexedPlanning(input: { root: string; files: string[]; signal?: AbortSignal; callNative: PiNavCaller }): Promise<IndexedPlanning> {
  let output: NativeOutput | undefined;
  try {
    output = await callIndexedGraphNavigation({
      root: input.root,
      query: INDEXED_PLANNING_QUERY,
      projection: { operation: "impact", files: input.files },
      signal: input.signal,
    }, input.callNative);
  } catch (error) {
    input.signal?.throwIfAborted();
    return { kind: "refused", reason: trimText(error instanceof Error ? error.message : String(error), 500) };
  }
  if (!output) return { kind: "absent" };
  try {
    return { kind: "ready", evidence: indexedGraphEvidence(output), output };
  } catch (error) {
    return { kind: "refused", reason: trimText(error instanceof Error ? error.message : String(error), 500) };
  }
}

/** Re-admit the ranked corpus after the later async evidence work and before
 *  the result. A revoked admission withholds planning; exact Git evidence from
 *  the same query is never withdrawn. */
async function refencePlanning(planning: IndexedPlanning, input: { callNative: PiNavCaller; signal?: AbortSignal }): Promise<IndexedPlanning> {
  if (planning.kind !== "ready" || !planning.output) return planning;
  try {
    await validateRankedCorpus(planning.output, input.callNative, { signal: input.signal });
    return planning;
  } catch (error) {
    input.signal?.throwIfAborted();
    return { kind: "refused", reason: trimText(error instanceof Error ? error.message : String(error), 500) };
  }
}

function indexedPlanningNotice(evidence: any, excluded: string[]): string {
  const lines = [INDEXED_PLANNING_UNSUPPORTED];
  const selection = evidence.selection ?? {};
  const unseeded = arrayOf(selection.unseededFiles).filter((file: unknown): file is string => typeof file === "string");
  const requested = arrayOf(selection.files).filter((file: unknown): file is string => typeof file === "string");
  if (unseeded.length) lines.push(`Planning seeded from ${requested.length} current file(s); ${unseeded.length} of them have no indexed declaration, so these counts are not an absence claim for them: ${formatList(unseeded, 8)}.`);
  if (excluded.length) lines.push(`${excluded.length} exact changed path(s) are deleted or missing at query time and cannot seed the indexed graph; no relationship is claimed for them: ${formatList(excluded, 8)}.`);
  const reasons = arrayOf(evidence.coverage?.reasons).filter((reason: unknown): reason is string => typeof reason === "string");
  if (reasons.length) lines.push(`Indexed coverage reasons: ${formatList(reasons, 8)} (bounded selection; not whole-project completeness or absence proof).`);
  return lines.join("\n");
}

function indexedPlanningSummary(evidence: any, excluded: string[], partial: boolean) {
  const selection = evidence.selection ?? {};
  return {
    status: partial ? "partial" : "ok",
    coverage_complete: evidence.coverage?.complete === true,
    coverage_reasons: arrayOf(evidence.coverage?.reasons),
    seeded_files: arrayOf(selection.files),
    unseeded_files: arrayOf(selection.unseededFiles),
    excluded_seeds: excluded,
    graph_generation_identity: evidence.project_navigation?.graph_generation_identity,
  };
}

function indexedPlanningShape(evidence: any): { impactedNodes: any[]; impactedFiles: string[]; partial: boolean } {
  const rootIds = new Set<string>(evidence.roots.map((node: any) => node.id));
  const impactedNodes = evidence.nodes.filter((node: any) => !rootIds.has(node.id));
  const seedFiles = new Set<string>(evidence.roots.map((node: any) => node.file_path));
  const impactedFiles = [...new Set<string>(impactedNodes.map((node: any) => node.file_path).filter((file: string) => !seedFiles.has(file)))];
  return { impactedNodes, impactedFiles, partial: evidence.status !== "ok" || evidence.truncated === true };
}

function indexedImpactComponent(evidence: any, excluded: string[], root: string): PreparedComponent {
  const { impactedNodes, impactedFiles, partial } = indexedPlanningShape(evidence);
  const payload = { status: partial ? "partial" : "ok", truncated: evidence.truncated === true,
    impacted_nodes: impactedNodes, impacted_files: impactedFiles, total_impacted: impactedNodes.length };
  const render = (limit: number): PreparedComponent => {
    const rendered = compactPreparedResult("Diff impact", payload, root, limit);
    return { ok: true, incomplete: rendered.incomplete,
      text: `${rendered.text}\n${indexedPlanningNotice(evidence, excluded)}`,
      native: { ...compactPreparedSidecar(payload, limit < 10 ? limit : 20), planning: indexedPlanningSummary(evidence, excluded, partial) },
      diagnostics: rendered.incomplete ? ["indexed impact planning has explicit omissions or a partial graph result."] : [],
      renderImpact: render };
  };
  return render(10);
}


interface BreakingChangedSymbol {
  path: string;
  name: string;
  change: string;
}

const BREAKING_SYMBOL_CHANGES = new Set([
  "signature_changed",
  "deleted",
  "renamed",
  "renamed_and_moved",
]);

function extractBreakingChangedSymbols(structured?: NativeOutput["structured"]): BreakingChangedSymbol[] {
  const data = structured?.data as any;
  if (!data || typeof data !== "object") return [];
  const out: BreakingChangedSymbol[] = [];
  const seen = new Set<string>();
  const push = (rawPath: unknown, rawName: unknown, rawChange: unknown) => {
    if (typeof rawPath !== "string" || !rawPath || typeof rawName !== "string" || !rawName) return;
    const change = typeof rawChange === "string" ? rawChange : "";
    if (!BREAKING_SYMBOL_CHANGES.has(change)) return;
    const path = rawPath.replace(/\\/g, "/");
    const name = rawName.trim();
    if (!name) return;
    const key = `${path}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, name, change });
  };
  if (Array.isArray(data.symbols)) {
    for (const sym of data.symbols) {
      push(sym?.location?.path, sym?.name, sym?.change);
    }
  }
  if (Array.isArray(data.changes)) {
    for (const ch of data.changes) {
      const path = ch?.path ?? ch?.oldPath;
      if (ch?.old?.name) push(path, ch.old.name, ch?.kind);
      push(path, ch?.name, ch?.kind);
    }
  }
  return out;
}

interface LiveZeroDiskImpact extends StructuredDiffImpact {
  text: string;
  hasAny: boolean;
}

async function collectLiveZeroDiskImpact(
  root: string,
  seeds: string[],
  signal?: AbortSignal,
  breakingSymbols: BreakingChangedSymbol[] = [],
  allChangedFiles: string[] = seeds,
): Promise<LiveZeroDiskImpact> {
  const projectRoot = detectProjectRoot(root).root;
  const cappedSeeds = seeds.slice(0, 12);
  const deadline = performance.now() + 250;
  const seedCanonicals = new Set<string>();
  const resolvedSeeds: Array<{ rel: string; canon: string }> = [];
  for (const rel of cappedSeeds) {
    try {
      const canon = canonicalExistingPath(resolvePath(root, rel));
      seedCanonicals.add(canon);
      resolvedSeeds.push({ rel, canon });
    } catch {}
  }

  const importerSet = new Set<string>();
  const testSet = new Set<string>();
  const docSet = new Set<string>();
  const coupledSet = new Set<string>();
  const unmodifiedCallerSet = new Set<string>();
  const seedRelSet = new Set(allChangedFiles.map(s => s.replace(/\\/g, "/")));

  for (const { canon } of resolvedSeeds) {
    if (signal?.aborted || performance.now() >= deadline) break;
    try {
      const imps = findDirectImportersFast(root, canon, projectRoot, { deadlineMs: 150, maxFiles: 2500 });
      for (const imp of imps) {
        const norm = imp.replace(/\\/g, "/");
        if (seedRelSet.has(norm)) continue;
        importerSet.add(norm);
        if (isTestLikePath(norm)) testSet.add(norm);
      }
    } catch {}
    try {
      const sibTest = findSiblingTestFile(root, canon, projectRoot);
      if (sibTest) {
        const norm = sibTest.replace(/\\/g, "/");
        if (!seedRelSet.has(norm)) testSet.add(norm);
      }
    } catch {}
    try {
      const docs = findReverseMarkdownDocs({ cwd: root, canonicalPath: canon, projectRoot, includeBacktickCitations: true });
      for (const doc of docs.slice(0, 6)) {
        const norm = doc.displayPath.replace(/\\/g, "/");
        if (!seedRelSet.has(norm)) docSet.add(norm);
      }
    } catch {}
  }

  for (const { canon } of resolvedSeeds.slice(0, 4)) {
    if (signal?.aborted || performance.now() >= deadline - 30) break;
    try {
      const coupledRes = await graphCoupled(canon, { cwd: root, kind: ["ffi_wire", "doc_citation", "git_cochange"], limit: 5, signal });
      if (coupledRes.ok) {
        for (const item of coupledRes.items) {
          const norm = item.path.replace(/\\/g, "/");
          if (seedRelSet.has(norm) || importerSet.has(norm) || docSet.has(norm)) continue;
          coupledSet.add(norm);
          if (coupledSet.size >= 12) break;
        }
      }
    } catch {}
  }

  // Review Certificate: check unmodified external callers of signature_changed / deleted / renamed symbols (<200ms).
  if (breakingSymbols.length > 0) {
    const callerDeadline = performance.now() + 200;
    for (const sym of breakingSymbols.slice(0, 10)) {
      if (signal?.aborted || performance.now() >= callerDeadline) break;
      try {
        const callersRes = await graphCallers(`${sym.path}:${sym.name}`, { cwd: root, limit: 15, signal });
        if (callersRes.ok) {
          for (const item of callersRes.items) {
            const callerPath = item.path.replace(/\\/g, "/");
            if (seedRelSet.has(callerPath)) continue;
            unmodifiedCallerSet.add(`${callerPath}:${item.line} (calls ${sym.name})`);
            if (unmodifiedCallerSet.size >= 20) break;
          }
        }
      } catch {}
    }
  }

  const importers = [...importerSet].sort();
  const tests = [...testSet].sort();
  const docs = [...docSet].sort();
  const coupled = [...coupledSet].sort();
  const unmodifiedCallers = [...unmodifiedCallerSet].sort();
  const hasAny = importers.length > 0 || tests.length > 0 || docs.length > 0 || coupled.length > 0 || unmodifiedCallers.length > 0;
  const lines = ["Live zero-disk impact (AST + import/doc/FFI graph; bounded):"];
  if (unmodifiedCallers.length) lines.push(`- Unmodified callers of changed signatures (${unmodifiedCallers.length}): ${formatList(unmodifiedCallers, 12)}`);
  if (importers.length) lines.push(`- Importers (${importers.length}): ${formatList(importers, 12)}`);
  if (tests.length) lines.push(`- Sibling tests (${tests.length}): ${formatList(tests, 10)}`);
  if (docs.length) lines.push(`- Docs/ADRs (${docs.length}): ${formatList(docs, 8)}`);
  if (coupled.length) lines.push(`- Implicit couplings (${coupled.length}): ${formatList(coupled, 8)}`);
  if (!hasAny) {
    lines.push("- No direct static importers, sibling tests, docs, or implicit couplings found in bounded live scan (not an absence proof).");
  }
  return {
    importers,
    tests,
    docs,
    coupled,
    ...(unmodifiedCallers.length > 0 ? { unmodifiedCallers } : {}),
    text: lines.join("\n"),
    hasAny,
  };
}

function indexedPlanningToStructuredImpact(evidence: any): StructuredDiffImpact {
  const { impactedFiles } = indexedPlanningShape(evidence);
  const importers: string[] = [];
  const tests: string[] = [];
  const docs: string[] = [];
  for (const f of impactedFiles) {
    const norm = String(f).replace(/\\/g, "/");
    if (/\.mdx?$/i.test(norm)) docs.push(norm);
    else if (isTestLikePath(norm)) { tests.push(norm); importers.push(norm); }
    else importers.push(norm);
  }
  return { importers, tests, docs, coupled: [] };
}

function indexedPlanningFailure(view: "impact" | "review", reason?: string, liveImpact?: LiveZeroDiskImpact): PreparedComponent {
  const baseLines = [`WARNING: indexed planning evidence unavailable for diff ${view}.`,
    `Reason: ${reason ?? "indexed graph projection was not available"}`,
    "Exact change evidence above is unaffected; no legacy graph query was issued."];
  const baseText = baseLines.join("\n");
  const fullText = liveImpact ? `${baseText}\n\n${liveImpact.text}` : baseText;
  return {
    ok: false,
    text: fullText,
    diagnostics: [`indexed ${view} planning: ${reason ?? "unavailable"}`],
    ...(liveImpact ? {
      renderImpact: (limit: number): PreparedComponent => ({
        ok: false,
        incomplete: true,
        text: limit > 0 ? fullText : baseText,
        diagnostics: [`indexed ${view} planning: ${reason ?? "unavailable"}`],
      }),
    } : {}),
  };
}

async function runPlanningDiff(input: { view: "impact" | "review"; root: string; source?: string; scope?: string; search?: string; budget: number; includeUntracked?: boolean; signal?: AbortSignal; callNative: PiNavCaller; inCodemode?: boolean }) {
  const changed = await changedFilesForDiff(input.root, input.source, input.scope);
  if (!changed.ok) return changed.result;
  const untrackedPaths = input.view === "review" && input.includeUntracked ? await listUntrackedFiles(input.root, input.scope) : [];
  if (!changed.files.length) {
    if (input.view === "review" && untrackedPaths.length > 0 && !input.search) {
      return noTrackedWithUntrackedReviewResult(input, untrackedPaths);
    }
    return noTrackedChangesResult(input.view, input);
  }
  const { seeds, excluded } = planningSeeds(input.root, changed.files);
  const planning = await readIndexedPlanning({ root: input.root, files: seeds, signal: input.signal, callNative: input.callNative });
  if (planning.kind === "absent") {
    const reason = "no published indexed code graph may be read for this scope";
    if (input.view === "impact") {
      let breakingSymbols: BreakingChangedSymbol[] = [];
      const nonGenSeeds = seeds.filter(s => classifyDiffReviewLayer(s) !== "generated_or_lock");
      if (nonGenSeeds.length > 0 && nonGenSeeds.length <= 40) {
        try {
          const structRes = await structuralDiffOutput(input, 8_000);
          if (structRes.ok) breakingSymbols = extractBreakingChangedSymbols(structRes.output.structured);
        } catch {}
      }
      const liveImpact = seeds.length > 0
        ? await collectLiveZeroDiskImpact(input.root, seeds, input.signal, breakingSymbols, changed.files)
        : undefined;
      return finishImpactDiff(input, changed.files, indexedPlanningFailure("impact", reason, liveImpact), liveImpact);
    }
    return indexedReviewDiff(input, changed.files, excluded, planning, reason, untrackedPaths, undefined, undefined, seeds);
  }
  const seedlessReason = seeds.length ? undefined : `no current file to seed indexed planning; all ${excluded.length} changed path(s) are deleted or missing at query time`;
  const fallback = planning.kind === "ready" ? undefined : seeds.length ? planning.reason : seedlessReason;
  const indexedImpact = planning.kind === "ready" && planning.evidence ? indexedPlanningToStructuredImpact(planning.evidence) : undefined;
  if (input.view === "impact") {
    const component = planning.kind === "ready" && planning.evidence
      ? indexedImpactComponent(planning.evidence, excluded, input.root)
      : indexedPlanningFailure("impact", fallback);
    return finishImpactDiff(input, changed.files, component, indexedImpact);
  }
  return indexedReviewDiff(input, changed.files, excluded, planning, fallback, untrackedPaths, undefined, indexedImpact);
}

function finishImpactDiff(input: { budget: number; inCodemode?: boolean }, files: string[], original: PreparedComponent, impactData?: StructuredDiffImpact) {
  const ceiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 4_000;
  let countedText: string | undefined;
  let countedFit = false;
  const fits = (text: string) => {
    if (text === countedText) return countedFit;
    countedText = text;
    return countedFit = diffReplyFits(text, input.budget, ceiling);
  };
  let fileLimit = Math.min(files.length, 12);
  const header = () => `Diff impact\nExact changed files (${files.length}): ${fileLimit ? formatList(files, fileLimit) : "all paths omitted from display"}`;
  let component = original;
  let text = `${header()}\n\n${component.text}`;
  let displayOmitted = files.length > fileLimit;
  for (let limit = 9; !fits(text) && limit >= 0 && original.renderImpact; limit--) {
    component = original.renderImpact(limit);
    text = `${header()}\n\n${component.text}`;
    displayOmitted = true;
  }
  if (!fits(text)) {
    component = { ok: original.ok, incomplete: true,
      text: "Planning evidence omitted: no complete planning block fits this reply's budget. Narrow scope or request less detail.", diagnostics: original.diagnostics };
    text = `${header()}\n\n${component.text}`;
    displayOmitted = true;
    while (!fits(text) && fileLimit > 0) { fileLimit--; text = `${header()}\n\n${component.text}`; }
    if (!fits(text)) text = "Diff impact: no complete evidence unit fits the requested budget. Narrow scope or increase budget.";
  }
  const complete = component.ok && !component.incomplete && !displayOmitted;
  const envelope = harnessEnvelope({ status: complete ? "success" : "warning",
    summary: complete ? "Diff impact returned exact changed files with planning evidence." : "Diff impact is incomplete; inspect the displayed evidence and omissions.",
    next_actions: [], artifacts: [], diagnostics: [...component.diagnostics, ...(displayOmitted ? ["Impact evidence omitted coherently by budget."] : [])] });
  const structuredFiles: StructuredDiffFileItem[] = files.map(path => ({ path, status: "M" }));
  return { content: [{ type: "text" as const, text }], details: { status: complete ? "success" : "partial", envelope,
    prepared: stripPrivateEvidence({ impact: component.native }),
    diff: { exactFiles: files, files: structuredFiles, ...(impactData ? { impact: impactData } : {}), displayedFileCount: fileLimit } } };
}

async function indexedReviewDiff(input: { root: string; source?: string; scope?: string; search?: string; budget: number; includeUntracked?: boolean; signal?: AbortSignal; callNative: PiNavCaller; inCodemode?: boolean }, files: string[], excluded: string[], planning: IndexedPlanning, fallbackReason?: string, untrackedPaths: string[] = [], liveImpact?: LiveZeroDiskImpact, indexedImpact?: StructuredDiffImpact, liveImpactSeeds?: string[]) {
  const reviewCeiling = input.inCodemode ? CODEMODE_DIFF_CEILING_TOKENS : 8_000;
  const structural = await structuralDiffOutput({ ...input, review: true }, Math.min(input.budget, 12_000));
  if (!liveImpact && planning.kind === "absent" && liveImpactSeeds && liveImpactSeeds.length > 0) {
    const breakingSymbols = structural.ok ? extractBreakingChangedSymbols(structural.output.structured) : [];
    liveImpact = await collectLiveZeroDiskImpact(input.root, liveImpactSeeds, input.signal, breakingSymbols, files);
  }
  const patch = await runGitDiff(input.root, gitDiffArgs(input, "patch"), input.budget);
  // The exact Git receipt stays independent of planning availability: it names
  // the changed files and the changed line ranges even when no graph planning
  // evidence exists, so a missing index can never look like a missing change.
  const changedRanges = await changedLineRangesForDiff(input.root, input.source, input.scope);
  const rangeFailure = changedRanges.ok ? undefined : changedRanges.result.content.map(part => part.text).join("\n");
  const rangeDiagnostics = rangeFailure ? [rangeFailure] : [];
  const structuredFiles: StructuredDiffFileItem[] = files.map(path => ({ path, status: "M", layer: classifyDiffReviewLayer(path) }));
  const impactPayload: StructuredDiffImpact | undefined = indexedImpact ?? (liveImpact ? {
    importers: liveImpact.importers,
    tests: liveImpact.tests,
    docs: liveImpact.docs,
    coupled: liveImpact.coupled,
    ...(liveImpact.unmodifiedCallers?.length ? { unmodifiedCallers: liveImpact.unmodifiedCallers } : {}),
  } : undefined);
  const diffEvidence: Record<string, unknown> = { exactFiles: files, files: structuredFiles, ...(impactPayload ? { impact: impactPayload } : {}), ...(untrackedPaths.length ? { untrackedFiles: untrackedPaths } : {}), exactRangesStatus: changedRanges.ok ? "success" : "unavailable",
    ...(changedRanges.ok ? { exactRanges: changedRanges.ranges } : { exactRangesDiagnostics: rangeDiagnostics }) };
  const notices: string[] = patch.ok ? [] : ["Exact Git comparison check unavailable: " + trimText(patch.stderr, 500)];
  let data = structural.ok ? structural.output.structured.data as any : undefined;
  let changes: ReviewChangeUnit[];
  try { changes = reviewChangeUnits(data, patch.ok ? patch.stdout : ""); }
  catch (error) {
    data = undefined;
    changes = reviewChangeUnits(undefined, patch.ok ? patch.stdout : "");
    notices.push(`Paired-source transport rejected: ${trimText(String(error), 300)}. Exact Git patch retained.`);
  }
  if (!patch.ok && !Array.isArray(data?.changes)) { changes = []; notices.push(`Paired change source unavailable; exact changed files (${files.length}): ${formatList(files, 12)}. No empty comparison is inferred.`); }
  if (input.search && !Array.isArray(data?.changes)) return reviewSelectionUnavailable();
  if (input.search && !changes.length && data?.changesCompleteness?.complete !== false) return resultText("Diff review: no changed units matched the search in the selected comparison. No consumer context was attached.");
  const comparison = data?.comparison;
  const header = `Diff review — ${sourceLabel(input.source)}${scopeLabel(input.scope)}\nBefore/after rows are comparison evidence, not current edit authority.`
    + (comparison?.patchDigest ? `\nCaptured comparison: ${comparison.resolvedSource ?? sourceLabel(input.source)} · SHA-256 ${comparison.patchDigest}` : "");
  const shown: typeof changes = [];
  if (data?.changesCompleteness?.complete === false) notices.push(`Selected changes not transported: ${data.changesCompleteness.omitted} whole unit(s); narrow scope. The comparison is partial.`);
  if (planning.evidence && (planning.evidence.status !== "ok" || planning.evidence.truncated || planning.evidence.coverage?.complete === false)) notices.push("Related-source selection is incomplete; displayed support is not an exhaustive consumer list.");
  let comparisonBeforeSupport: string | undefined;
  let trackedBeforeSupport: string | undefined;
  const support: Array<Awaited<ReturnType<typeof prepareExactLeads>>> = [];
  const untrackedShown: string[] = [];
  let liveImpactBlock = "";
  let omittedSupport = 0;
  const compose = () => [header, ...shown.map(unit => unit.text), ...untrackedShown, ...support.map(proof => proof.text), ...(liveImpactBlock ? [liveImpactBlock] : []), ...notices,
    ...(shown.length < changes.length ? [`Selected changes not displayed: ${changes.length - shown.length} coherent unit(s); narrow scope or search. No omitted delta is claimed delivered.`] : []),
    ...(omittedSupport ? [`Related source not displayed: ${omittedSupport} group(s); the change evidence above is independent.`] : []),
  ].join("\n\n");
  for (const unit of changes) {
    shown.push(unit);
    if (!diffReplyFits(compose(), input.budget, reviewCeiling)) shown.pop();
  }
  const afterIsWorktree = data?.comparison?.afterSource === "working_tree" && (!input.source || input.source === "uncommitted");
  if (!structural.ok || !data?.comparison) {
    notices.push(`Explanatory support unavailable: ${!structural.ok ? structural.message : "paired comparison identity unavailable"}. Exact changes are retained.`);
  } else if (!patch.ok) {
    notices.push("Explanatory support withheld: the independent Git comparison check failed. Captured paired changes remain usable.");
  } else if (!afterIsWorktree) {
    notices.push("After-side connections unavailable: this comparison is not the captured working-tree after-state. Current graph/source is not attached to a staged or revision comparison.");
  } else if (planning.kind !== "ready" || !planning.evidence) {
    notices.push(`Explanatory support unavailable: ${planning.reason ?? fallbackReason ?? "no admitted indexed evidence"}. Exact changes are retained.`);
    if (planning.kind === "absent" && liveImpact?.hasAny) {
      liveImpactBlock = liveImpact.text;
      if (!diffReplyFits(compose(), input.budget, reviewCeiling)) liveImpactBlock = "";
    }
  } else {
    const allChanged = await changedFilesForDiff(input.root, input.source);
    const baseline = await runGitDiff(input.root, gitDiffArgs({ source: input.source }, "patch"), input.budget);
    const tracked = await runGitDiff(input.root, ["ls-files", "--cached", "-z"], input.budget);
    if (!allChanged.ok || !baseline.ok) notices.push("Supporting-file comparison status unavailable; no source was labeled unchanged.");
    else if (comparison.patchDigest?.toLowerCase() !== createHash("sha256").update(baseline.stdout).digest("hex")) notices.push("Explanatory support withheld: captured comparison no longer matches Git. Captured exact changes remain comparison evidence.");
    else {
      comparisonBeforeSupport = baseline.stdout;
      trackedBeforeSupport = tracked.ok ? tracked.stdout : undefined;
      const { groups, unexpanded } = reviewSupportGroups(planning.evidence, shown, allChanged.files, new Set(tracked.ok ? tracked.stdout.split("\0").filter(Boolean) : []));
      if (!groups.length) notices.push("No direct source support could be associated with the displayed after-side changes; this is not proof of no consumers.");
      if (unexpanded) notices.push(`${unexpanded} file/import relationship(s) not expanded: no complete declaration range supports a consumer-body claim.`);
      for (const group of groups) {
        input.signal?.throwIfAborted();
        try {
          const proof = await prepareExactLeads({ cwd: input.root, nativeText: group.reason, leads: group.leads,
            expectedRawDigests: group.digests, requireVersion: true, signal: input.signal, callNative: input.callNative });
          if (!proof.promoted || proof.reason) { omittedSupport++; continue; }
          support.push(proof);
          if (!diffReplyFits(compose(), input.budget, reviewCeiling)) { support.pop(); omittedSupport++; }
        } catch (error) {
          input.signal?.throwIfAborted();
          omittedSupport++;
        }
      }
    }
  }
  if (support.length) {
    const refenced = await refencePlanning(planning, { callNative: input.callNative, signal: input.signal });
    // Re-read the comparison, not only the source proof: staged/worktree changes
    // during enrichment must not inherit an obsolete "unchanged" label.
    const afterPatch = await runGitDiff(input.root, gitDiffArgs({ source: input.source }, "patch"), input.budget);
    const beforeScoped = input.scope ? await runGitDiff(input.root, gitDiffArgs(input, "patch"), input.budget) : afterPatch;
    const tracked = trackedBeforeSupport !== undefined ? await runGitDiff(input.root, ["ls-files", "--cached", "-z"], input.budget) : undefined;
    if (refenced.kind !== "ready" || !afterPatch.ok || afterPatch.stdout !== comparisonBeforeSupport || !beforeScoped.ok || beforeScoped.stdout !== patch.stdout || (tracked && (!tracked.ok || tracked.stdout !== trackedBeforeSupport))) {
      omittedSupport += support.length; support.length = 0;
      notices.push("Explanatory support withheld after comparison/admission drift; captured exact changes remain comparison evidence.");
    }
  }
  if (untrackedPaths.length > 0 && !input.search) {
    const previews = await buildUntrackedPreviews(input.root, untrackedPaths);
    for (const block of previews) {
      untrackedShown.push(block);
      if (!diffReplyFits(compose(), input.budget, reviewCeiling)) { untrackedShown.pop(); break; }
    }
  }
  while (!diffReplyFits(compose(), input.budget, reviewCeiling) && support.length) { support.pop(); omittedSupport++; }
  if (!diffReplyFits(compose(), input.budget, reviewCeiling) && liveImpactBlock) liveImpactBlock = "";
  while (!diffReplyFits(compose(), input.budget, reviewCeiling) && untrackedShown.length) untrackedShown.pop();
  while (!diffReplyFits(compose(), input.budget, reviewCeiling) && shown.length) shown.pop();
  const text = compose();
  if (!diffReplyFits(text, input.budget, reviewCeiling)) return resultText("ERROR: diff review budget cannot hold comparison identity and required omission/status evidence. Use a larger character budget.", harnessEnvelope({ status: "error", summary: "Review budget cannot hold a complete minimum receipt.", next_actions: [], artifacts: [] }));
  for (const proof of support) proof.commit();
  const reviewSymbols: StructuredDiffSymbolItem[] = Array.isArray(data?.changes)
    ? data.changes.flatMap((c: any) => {
        const side = c?.new ?? c?.old;
        if (typeof c?.path !== "string" || typeof c?.name !== "string") return [];
        return [{
          path: c.path,
          name: c.name,
          change: typeof c.kind === "string" ? c.kind : "changed",
          ...(typeof side?.start === "number" ? { start: side.start } : {}),
          ...(typeof side?.end === "number" ? { end: side.end } : {}),
        }];
      })
    : [];
  if (reviewSymbols.length) diffEvidence.symbols = reviewSymbols;
  const partial = shown.length < changes.length || omittedSupport > 0 || notices.length > 0 || !changedRanges.ok;
  const envelope = harnessEnvelope({ status: partial ? "warning" : "success",
    summary: `${shown.length} paired change unit(s), ${support.length} explanatory source group(s)${partial ? "; explicit limitations" : ""}.`,
    next_actions: [], artifacts: support.flatMap(proof => proof.artifacts),
    diagnostics: [...rangeDiagnostics, ...notices] });
  const result = resultText(text, envelope);
  return { ...result, details: { ...result.details, status: partial ? "partial" : "success", diff: diffEvidence } };
}

interface ReviewChangeUnit { path: string; name?: string; afterDigest?: string; after?: { start: number; end: number; name: string; parent?: string }; text: string }

function reviewChangeUnits(data: any, patch: string): ReviewChangeUnit[] {
  if (!Array.isArray(data?.changes)) return [{ path: "", text: patch ? `Exact before/after patch\n${patch}` : "No tracked changes." }];
  const validated: any[] = [];
  for (const change of data.changes) {
    if (typeof change?.path !== "string" || !Array.isArray(change.lines)) throw new Error("Malformed paired Diff change");
    if (change.lines.some((row: any) => typeof row.content !== "string" || !["context", "added", "removed"].includes(row.kind)
      || [row.oldLine, row.newLine].some(line => line != null && (!Number.isSafeInteger(line) || line < 1)))) throw new Error("Malformed paired Diff source rows");
    validated.push(change);
  }

  // Deduplicate overlapping parent `class` vs child `method`/`def` (and file-level wrapper) CHANGE units
  // so `diff({})` never prints identical Python/TS class hunks twice or evicts sibling changed files!
  const spanOf = (c: any): { start: number; end: number } | undefined => {
    const side = c.new ?? c.old;
    if (side && Number.isSafeInteger(side.start) && Number.isSafeInteger(side.end) && side.end >= side.start) {
      return { start: side.start, end: side.end };
    }
    return undefined;
  };
  const changedRowKey = (r: any): string => `${r.kind}:${r.oldLine ?? ""}:${r.newLine ?? ""}`;
  const changedKeysOf = (c: any): Set<string> => new Set(
    (c.lines as any[]).filter(r => r.kind === "added" || r.kind === "removed").map(changedRowKey),
  );
  const isContainedStrictly = (inner: any, outer: any): boolean => {
    const is = spanOf(inner);
    const os = spanOf(outer);
    const innerParent = inner.new?.parent ?? inner.old?.parent;
    const outerName = outer.new?.name ?? outer.old?.name ?? outer.name;
    const innerQual = typeof inner.name === "string" ? inner.name : "";
    const outerQual = typeof outer.name === "string" ? outer.name : "";
    if (
      (innerParent && outerName && innerParent === outerName)
      || (outerQual && innerQual && (innerQual.startsWith(`${outerQual}::`) || innerQual.startsWith(`${outerQual}.`)))
    ) {
      return true;
    }
    if (!is || !os) {
      // Unnamed file-level unit is strictly outer to any named symbol unit in the same file
      return Boolean(inner.name) && !outer.name;
    }
    const innerLen = is.end - is.start;
    const outerLen = os.end - os.start;
    if (is.start >= os.start && is.end <= os.end && innerLen < outerLen) return true;
    return false;
  };

  const byPath = new Map<string, number[]>();
  validated.forEach((c, idx) => {
    const list = byPath.get(c.path) ?? [];
    list.push(idx);
    byPath.set(c.path, list);
  });
  const dropped = new Set<number>();
  const filteredLinesByIdx = new Map<number, any[]>();
  const keySets = validated.map(changedKeysOf);

  for (const indices of byPath.values()) {
    if (indices.length < 2) continue;
    // 1. Exact duplicate changed-line sets: drop the broader/unnamed unit
    for (let a = 0; a < indices.length; a++) {
      const ia = indices[a]!;
      if (dropped.has(ia)) continue;
      const ka = keySets[ia]!;
      if (ka.size === 0) continue;
      for (let b = a + 1; b < indices.length; b++) {
        const ib = indices[b]!;
        if (dropped.has(ib)) continue;
        const kb = keySets[ib]!;
        if (ka.size !== kb.size) continue;
        let same = true;
        for (const k of ka) { if (!kb.has(k)) { same = false; break; } }
        if (!same) continue;
        const ca = validated[ia]!;
        const cb = validated[ib]!;
        if (isContainedStrictly(cb, ca)) {
          dropped.add(ia);
          break;
        } else if (isContainedStrictly(ca, cb)) {
          dropped.add(ib);
        } else if (!ca.name && cb.name) {
          dropped.add(ia);
          break;
        } else if (ca.name && !cb.name) {
          dropped.add(ib);
        }
      }
    }
    // 2. Parent class / outer container whose changed lines are covered by strictly contained child method(s)
    for (const iOuter of indices) {
      if (dropped.has(iOuter)) continue;
      const outer = validated[iOuter]!;
      const outerKeys = keySets[iOuter]!;
      if (outerKeys.size === 0) continue;
      const children = indices.filter(iInner => iInner !== iOuter && !dropped.has(iInner) && isContainedStrictly(validated[iInner]!, outer));
      if (children.length === 0) continue;
      const coveredByChildren = new Set<string>();
      const childSpans: Array<{ start: number; end: number }> = [];
      for (const iChild of children) {
        for (const k of keySets[iChild]!) coveredByChildren.add(k);
        const sp = spanOf(validated[iChild]!);
        if (sp) childSpans.push(sp);
      }
      let uncoveredCount = 0;
      for (const k of outerKeys) {
        if (!coveredByChildren.has(k)) uncoveredCount++;
      }
      if (uncoveredCount === 0) {
        dropped.add(iOuter);
      } else if (coveredByChildren.size > 0 && childSpans.length > 0) {
        // Keep ONLY lines outside child method spans so class-level edits survive with zero duplicated method lines
        const pruned = (outer.lines as any[]).filter(row => {
          if (coveredByChildren.has(changedRowKey(row))) return false;
          const ln = row.newLine ?? row.oldLine;
          if (typeof ln !== "number") return !coveredByChildren.has(changedRowKey(row));
          return !childSpans.some(sp => ln >= sp.start && ln <= sp.end);
        });
        // Drop parent `class` container if remaining uncovered changed lines are only blank/whitespace or decorators adjacent to covered methods
        const meaningfulUncovered = pruned.some(r => (r.kind === "added" || r.kind === "removed") && String(r.content ?? "").trim().length > 0);
        if (meaningfulUncovered) {
          filteredLinesByIdx.set(iOuter, pruned);
        } else {
          dropped.add(iOuter);
        }
      }
    }
  }

  const deduped = validated
    .map((c, idx) => (dropped.has(idx) ? undefined : filteredLinesByIdx.has(idx) ? { ...c, lines: filteredLinesByIdx.get(idx)! } : c))
    .filter((c): c is any => Boolean(c));

  // Sort production files strictly ahead of test files (`tests/`, `*.test.*`, `*.spec.*`)
  // while preserving original relative order within each bucket so prod changes (e.g. `workers/poller.py`)
  // are NEVER evicted behind verbose test diffs (`tests/test_delivery.py`)!
  const prodDeduped = deduped.filter((c: any) => !isTestLikePath(String(c.path ?? "")));
  const testDeduped = deduped.filter((c: any) => isTestLikePath(String(c.path ?? "")));
  const orderedDeduped = [...prodDeduped, ...testDeduped];

  return orderedDeduped.flatMap((change: any) => {
    const lines = [`CHANGE ${change.oldPath && change.oldPath !== change.path ? `${change.oldPath} → ` : ""}${change.path}${change.name ? `::${change.name}` : ""}`];
    for (const [label, side] of [["BEFORE", change.old], ["AFTER", change.new]] as const) {
      if (!side) continue;
      lines.push(`${label}: ${side.path}${side.name ? `::${side.parent ? `${side.parent}::` : ""}${side.name}` : ""} [${side.start}..${side.end}]`);
      for (const row of side.declaration ?? []) {
        if (!change.lines.some((line: any) => (label === "BEFORE" ? line.oldLine : line.newLine) === row.line)) lines.push(`${label.toLowerCase()}:${row.line}: ${row.content}`);
      }
    }
    lines.push(...change.lines.map((row: any) => `${row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " "} old:${row.oldLine ?? "—"} new:${row.newLine ?? "—"} ${row.content}`));
    if (change.note) lines.push(change.note);
    return [{ path: change.path, name: change.name, afterDigest: change.new?.fileDigest, after: change.new, text: lines.join("\n") }];
  });
}

function reviewSupportGroups(evidence: any, units: ReviewChangeUnit[], changedFiles: string[], trackedFiles: Set<string>) {
  const digests: Record<string, string> = Object.fromEntries((evidence.source_claims ?? []).map((claim: any) => [claim.path, claim.raw_digest]));
  const targets = new Set<string>();
  for (const unit of units) {
    if (!unit.after || !unit.afterDigest || unit.afterDigest.toLowerCase() !== digests[unit.path]?.toLowerCase()) continue;
    const symbol = unit.after;
    if (typeof symbol.name !== "string") continue;
    const name = symbol.parent ? `${symbol.parent}::${symbol.name}` : symbol.name;
    const selected = evidence.nodes.filter((node: any) => node.file_path === unit.path && node.line_start === symbol.start && node.line_end === symbol.end
      && (node.qualified_name === `${unit.path}::${name}`));
    if (selected.length === 1) targets.add(selected[0].id);
  }
  const nodes = new Map<string, any>(evidence.nodes.map((node: any) => [node.id, node]));
  const groups = new Map<string, { reason: string; leads: Array<{ path: string; start: number; end: number; label: string }>; digests: Record<string, string> }>();
  let unexpanded = 0;
  for (const edge of evidence.edges) {
    if (!targets.has(edge.target_id) || targets.has(edge.source_id) || !["calls", "references", "implements", "inherits", "imports"].includes(edge.kind.toLowerCase())) continue;
    const caller = nodes.get(edge.source_id);
    if (!caller || edge.file_path !== caller.file_path || !Number.isInteger(edge.line) || edge.line < caller.line_start || edge.line > caller.line_end || !digests[caller.file_path]) continue;
    if (caller.kind?.toLowerCase() === "file" || edge.kind.toLowerCase() === "imports") { unexpanded++; continue; }
    const key = `${caller.id}:${caller.line_start}-${caller.line_end}`;
    const unchanged = trackedFiles.has(caller.file_path) && !changedFiles.includes(caller.file_path);
    const group = groups.get(key) ?? { reason: `${unchanged ? "UNCHANGED CONSUMER SOURCE" : "SUPPORTING AFTER-SOURCE"} — ${caller.file_path}${!trackedFiles.has(caller.file_path) ? " (comparison membership not established)" : ""}\nIndexed relationship candidates; current source verified, binding/coverage not proved.`, leads: [], digests: { [caller.file_path]: digests[caller.file_path] } };
    group.reason += `\nReason: ${edge.source} —${edge.functionReference ? "function reference" : edge.kind}→ ${edge.target} at ${edge.file_path}:${edge.line}${edge.column != null ? ` col0=${edge.column}` : ""}.`;
    group.leads.push({ path: caller.file_path, start: caller.line_start, end: caller.line_end, label: caller.qualified_name });
    groups.set(key, group);
  }
  return { groups: [...groups.values()], unexpanded };
}

function preparedComponentDetails(component: PreparedComponent): Record<string, unknown> {
  return { status: component.ok ? component.incomplete ? "partial" : "success" : "unavailable", evidence: component.native, diagnostics: component.diagnostics };
}

function compactPreparedResult(title: string, native: any, root: string, impactLimit = 10): { text: string; incomplete: boolean } {
  const lines = [title, "PREPARED PLANNING — stored graph evidence; freshness and binding are not established here. This is not historical relationship or breakage proof."];
  let incomplete = native.truncated === true || native.status === "partial";
  const impacted = firstArray(native.impacted_nodes, native.impact?.impacted_nodes);
  const files = firstArray(native.impacted_files, native.impact?.impacted_files);
  lines.push(`Prepared blast radius: ${impacted.length} impacted node(s) across ${files.length} additional file(s).`);
  incomplete = appendRows(lines, "Impacted nodes", impacted, Math.min(8, impactLimit), root) || files.length > impactLimit || incomplete;
  if (files.length) lines.push(impactLimit ? `Impacted files: ${formatList(files.map((item: any) => compactDiffPath(typeof item === "string" ? item : item.path ?? item.file_path ?? String(item), root)), impactLimit)}` : `Impacted files: ${files.length} paths omitted from display.`);
  const savings = native.context_savings;
  if (savings?.saved_tokens) lines.push(`Context savings: ${savings.saved_tokens} tokens.`);
  if (native.truncated) lines.push("Prepared backend output was truncated; counts above retain native limits.");
  if (native.status === "partial") lines.push("Prepared backend reported partial evidence.");
  return { text: lines.join("\n"), incomplete };
}

function appendRows(lines: string[], label: string, rows: any[], limit: number, root: string): boolean {
  if (!rows.length) return false;
  lines.push(`${label} (${rows.length})`);
  for (const row of rows.slice(0, limit)) {
    const path = compactDiffPath(row.path ?? row.file_path ?? row.file ?? "?", root);
    const name = row.qualified_name ?? row.name ?? row.label ?? "item";
    const start = row.line_start ?? row.start ?? row.line;
    lines.push(`- ${name}${row.id !== undefined ? ` [node ${row.id}]` : ""} · ${path}${start ? `:${start}` : ""}`);
  }
  if (rows.length > limit) lines.push(`… ${rows.length - limit} more ${label.toLowerCase()} omitted`);
  return rows.length > limit;
}

function compactDiffPath(value: string, root: string): string {
  if (!isAbsolute(value)) return value.replace(/\\/g, "/");
  const rel = relativePath(canonicalProjectPath(root), canonicalProjectPath(value)).replace(/\\/g, "/");
  return rel && !rel.startsWith("../") ? rel : value.replace(/\\/g, "/");
}

// Impact is the only prepared planning payload the indexed graph provides. This
// sidecar therefore carries native counts and identities alone: test coverage,
// risk scoring and affected-flow facets have no owner here and are not rendered.
function compactPreparedSidecar(native: any, impactLimit = 20): any {
  return {
    summary: native.summary,
    impacted_nodes: firstArray(native.impacted_nodes, native.impact?.impacted_nodes).slice(0, Math.min(20, impactLimit)),
    impacted_files: firstArray(native.impacted_files, native.impact?.impacted_files).slice(0, Math.min(20, impactLimit)),
    total_impacted: native.total_impacted ?? native.impact?.total_impacted,
    truncated: native.truncated,
    context_savings: native.context_savings ?? native.impact?.context_savings,
  };
}

function formatList(items: string[], limit: number): string {
  const shown = items.slice(0, limit).join(", ");
  return items.length > limit ? `${shown}, … ${items.length - limit} more` : shown;
}

function arrayOf(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function firstArray(...values: unknown[]): any[] {
  for (const value of values) if (Array.isArray(value)) return value;
  return [];
}

async function changedLineRangesForDiff(root: string, source?: string, scope?: string): Promise<{ ok: true; ranges: ChangedLineRange[] } | { ok: false; result: ReturnType<typeof gitFailureResult> }> {
  const args = gitDiffArgs({ source, scope }, "patch");
  args.splice(args.indexOf("--no-color") + 1, 0, "--unified=0");
  const run = await runGitDiff(root, args, DEFAULT_BUDGET);
  if (!run.ok) return { ok: false, result: gitFailureResult(run, source) };
  const ranges: ChangedLineRange[] = [];
  let oldPath = "";
  let newPath = "";
  for (const line of run.stdout.split(/\r?\n/)) {
    const oldFile = /^---\s+(?:a\/)?(.+)$/.exec(line);
    if (oldFile) { oldPath = oldFile[1] === "/dev/null" ? "" : normalizeDiffPath(oldFile[1]); continue; }
    const newFile = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line);
    if (newFile) { newPath = newFile[1] === "/dev/null" ? "" : normalizeDiffPath(newFile[1]); continue; }
    const hunk = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (!hunk) continue;
    const deleted = !newPath;
    const path = deleted ? oldPath : newPath;
    if (!path) continue;
    const start = Math.max(1, Number(deleted ? hunk[1] : hunk[3]));
    const countText = deleted ? hunk[2] : hunk[4];
    const count = countText === undefined ? 1 : Number(countText);
    ranges.push({ path, start, end: count > 0 ? start + count - 1 : start });
  }
  return { ok: true, ranges };
}

function changedSymbolsFromNative(structured: NativeOutput["structured"], root: string, source?: string): ChangedSymbolEvidence[] {
  const data = structured.data as any;
  const symbols = Array.isArray(data.symbols) ? data.symbols : nativeRecords(data.changes).flatMap((change: any) => {
    const side = change.new ?? change.old;
    if (!side?.name) return [];
    return [{ name: side.name, change: change.kind, location: { path: side.path, start: side.start, end: side.end,
      role: change.new && data.comparison?.afterSource === "working_tree" ? "changed_symbol" : "comparison_symbol_not_current_source" } }];
  });
  return nativeRecords(symbols).flatMap(symbol => {
    if (symbol.change === "unchanged") return [];
    const location = symbol.location && typeof symbol.location === "object"
      ? symbol.location as Record<string, unknown>
      : undefined;
    if (!location || typeof location.path !== "string" || typeof symbol.name !== "string") return [];
    const start = Number(location.start);
    const end = Number(location.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return [];
    const worktreeAfter = !source || source === "uncommitted" || (source !== "staged" && !source.includes(".."));
    return [{ path: canonicalProjectPath(resolvePath(root, location.path)), name: symbol.name, start, end, change: typeof symbol.change === "string" ? symbol.change : "changed", currentSource: worktreeAfter && symbol.change !== "deleted" && location.role === "changed_symbol" }];
  });
}


function normalizeDiffPath(value: string): string {
  return value.trim().replace(/^"|"$/g, "").replace(/^\.\//, "").replace(/\\/g, "/");
}

function formatChangedRanges(ranges: ChangedLineRange[]): string {
  if (!ranges.length) return "none";
  const shown = ranges.slice(0, 20).map(range => `${range.path}:${range.start}..${range.end}`).join(", ");
  return ranges.length > 20 ? `${shown}, … ${ranges.length - 20} more range(s) omitted` : shown;
}

async function changedFilesForDiff(root: string, source?: string, scope?: string): Promise<{ ok: true; files: string[] } | { ok: false; result: any }> {
  const run = await runGitDiff(root, gitDiffArgs({ source, scope }, "name-only"), DEFAULT_BUDGET);
  if (!run.ok) return { ok: false, result: gitFailureResult(run, source) };
  if (run.overflowed) {
    return {
      ok: false,
      result: resultText(
        "ERROR: git diff changed-file inventory exceeded maxBuffer; narrow scope to inspect complete planning/review changes.",
        harnessEnvelope({ status: "error", summary: "Changed-file inventory exceeded maxBuffer.", next_actions: [], artifacts: [] }),
      ),
    };
  }
  const files = run.stdout.split("\0").filter(Boolean).filter(path => !path.startsWith("../"));
  return { ok: true, files: [...new Set(files)] };
}

async function runGitDiff(root: string, args: string[], budget: number): Promise<GitRun & { overflowed?: boolean }> {
  const res = await execGitBounded(root, args, {
    timeoutMs: GIT_SUBPROCESS_TIMEOUT_MS,
    maxBuffer: Math.max(1_000_000, budget * 4),
  });
  return {
    stdout: res.stdout,
    stderr: res.stderr,
    ok: res.ok,
    unknownSource: !res.ok && isUnknownDiffSource(res.stderr),
    ...(res.overflowed ? { overflowed: true } : {}),
  };
}

function gitDiffArgs(input: { source?: string; scope?: string; fullIndex?: boolean }, view: "patch" | "name-status" | "name-only"): string[] {
  const args = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/"];
  if (view === "patch" && input.fullIndex) args.push("--full-index");
  if (view === "name-status") args.push("--name-status", "-z");
  if (view === "name-only") args.push("--name-only", "-z");
  if (input.source === "staged") args.push("--cached");
  else if (input.source && input.source !== "uncommitted") args.push("--end-of-options", input.source);
  if (input.scope) args.push("--", input.scope);
  return args;
}

function parseNameStatus(stdout: string): PorcelainTrackedChange[] {
  const fields = stdout.split("\0");
  const out: PorcelainTrackedChange[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    const first = fields[index++] ?? "";
    if (/^[RC]/.test(status)) {
      const second = fields[index++] ?? "";
      out.push({ status, path: second, previousPath: first });
    } else out.push({ status, path: first });
  }
  return out;
}

function isUnknownDiffSource(stderr: string): boolean {
  return /ambiguous argument|unknown revision|bad revision|Needed a single revision/i.test(stderr);
}

function gitFailureResult(run: GitRun, source?: string) {
  if (run.unknownSource) return unknownSourceResult(source);
  const reason = trimText(run.stderr.trim().split(/\r?\n/, 1)[0] || "git diff failed", 500);
  return resultText(`ERROR: git diff failed for ${trimText(sourceLabel(source), 200)}.\nReason: ${reason}\nStop condition: do not interpret this as a successful or empty diff.`);
}

function unknownSourceResult(source?: string) {
  const text = `ERROR: unknown diff source/ref ${JSON.stringify(source === undefined ? source : trimText(source, 200))}.\nRoot cause: git did not recognize the requested diff source/ref.\nSafe retry: use source:"uncommitted", source:"staged", a valid git ref/range, or omit source.\nStop condition: do not treat this as a successful diff.`;
  return resultText(text);
}

function diffSourceForNative(source?: string): string {
  return source && source !== "uncommitted" ? source : "uncommitted";
}

function sourceLabel(source?: string): string {
  return source === "staged" ? "staged/index" : source && source !== "uncommitted" ? `git source/ref ${source}` : "unstaged working-tree";
}

function scopeLabel(scope?: string): string {
  // Display only: retain one ./ so a literal colon prefix cannot look like Git
  // pathspec magic. The captured query keeps the caller's original scope.
  return scope ? ` under ${scope.replace(/^(?:\.\/)+/, "./")}` : "";
}

function noTrackedChangesResult(view: "impact" | "review", input: { source?: string; scope?: string; budget: number }) {
  const text = `Diff ${view}: no tracked changed files detected for ${sourceLabel(input.source)}${scopeLabel(input.scope)}. No graph query was run.`;
  return diffReplyFits(text, input.budget, view === "impact" ? 4000 : 8000) ? resultText(text) : resultText("ERROR: selected comparison identity exceeds the empty-result reply allowance. No complete comparison receipt delivered; no graph query was run.", harnessEnvelope({ status: "error", summary: "Empty comparison minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
}

async function noTrackedWithUntrackedReviewResult(input: { root: string; source?: string; scope?: string; budget: number }, untrackedPaths: string[]) {
  const head = `Diff review: no tracked changed files detected for ${sourceLabel(input.source)}${scopeLabel(input.scope)}. No graph query was run.`;
  if (!diffReplyFits(head, input.budget, 4000)) {
    return resultText("ERROR: selected comparison identity exceeds the empty-result reply allowance. No complete comparison receipt delivered; no graph query was run.", harnessEnvelope({ status: "error", summary: "Empty comparison minimum receipt cannot fit.", next_actions: [], artifacts: [] }));
  }
  const previews = await buildUntrackedPreviews(input.root, untrackedPaths);
  const kept: string[] = [];
  for (const block of previews) {
    kept.push(block);
    const candidate = [head, ...kept].join("\n\n");
    if (!diffReplyFits(candidate, input.budget, 4000)) { kept.pop(); break; }
  }
  const text = kept.length ? [head, ...kept].join("\n\n") : `${head}\nUntracked files (${untrackedPaths.length}): ${formatList(untrackedPaths, 12)}.`;
  const finalText = diffReplyFits(text, input.budget, 4000) ? text : head;
  const res = resultText(finalText);
  return withUntrackedDetails(res, untrackedPaths);
}

function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

async function listUntrackedFiles(root: string, scope?: string): Promise<string[]> {
  const args = ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"];
  if (scope) args.push("--", scope);
  const result = await execGitBounded(root, args, { timeoutMs: GIT_SUBPROCESS_TIMEOUT_MS, maxBuffer: 2_000_000 });
  return result.ok ? result.stdout.split("\0").filter(Boolean).sort() : [];
}

function formatUntrackedBanner(paths: string[], included: boolean): string {
  if (!paths.length) return "No untracked files detected.";
  return included
    ? `Untracked files included (${paths.length}): ${formatList(paths, 5)}.`
    : `Untracked files excluded (${paths.length}): ${formatList(paths, 5)}.`;
}

async function inspectUntrackedFile(root: string, relPath: string, maxLines = 80): Promise<{ binary: boolean; lines: number; previewLines: string[]; truncated: boolean }> {
  const absPath = resolvePath(root, relPath);
  const info = await stat(absPath).catch(() => undefined);
  if (!info?.isFile()) return { binary: true, lines: 0, previewLines: [], truncated: false };
  if (info.size > 512 * 1024) return { binary: true, lines: 0, previewLines: [], truncated: false };
  const buf = await readFile(absPath).catch(() => undefined);
  if (!buf) return { binary: true, lines: 0, previewLines: [], truncated: false };
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) return { binary: true, lines: 0, previewLines: [], truncated: false };
  }
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    const lines = splitLogicalLines(decoded).lines;
    return { binary: false, lines: lines.length, previewLines: lines.slice(0, maxLines), truncated: lines.length > maxLines };
  } catch {
    return { binary: true, lines: 0, previewLines: [], truncated: false };
  }
}

async function buildUntrackedSummaryRows(root: string, paths: string[], limit = 80): Promise<string[]> {
  const out: string[] = [];
  for (const relPath of paths.slice(0, limit)) {
    const info = await inspectUntrackedFile(root, relPath, 0);
    out.push(info.binary ? `- ? ${relPath} (binary)` : `- ? ${relPath} (${info.lines}L)`);
  }
  return out;
}

async function buildUntrackedPreviews(root: string, paths: string[], maxFiles = 6, maxLines = 80): Promise<string[]> {
  const blocks: string[] = [];
  let textShown = 0;
  let binaryCount = 0;
  for (const relPath of paths) {
    if (textShown >= maxFiles) break;
    const info = await inspectUntrackedFile(root, relPath, maxLines);
    if (info.binary) { binaryCount++; continue; }
    textShown++;
    const header = `+++ b/${relPath} (untracked, ${info.lines}L)`;
    const body = info.previewLines.map(line => `+${line}`);
    if (info.truncated) body.push(`... (${info.lines - info.previewLines.length} more line(s) omitted)`);
    blocks.push([header, ...body].join("\n"));
  }
  const omitted = paths.length - textShown - binaryCount;
  if (omitted > 0) {
    blocks.push(`... ${omitted} additional untracked file(s) omitted from preview; narrow scope or use read.`);
  }
  return blocks;
}

function withUntrackedDetails(res: any, untrackedFiles?: string[]) {
  if (!untrackedFiles?.length) return res;
  return {
    ...res,
    details: {
      ...(res.details ?? {}),
      diff: { ...(res.details?.diff ?? {}), untrackedFiles },
    },
  };
}

function withDiffMetaDetails(res: any, meta: { files?: StructuredDiffFileItem[]; symbols?: StructuredDiffSymbolItem[]; impact?: StructuredDiffImpact; untrackedFiles?: string[]; api?: Record<string, unknown> }) {
  const patch: Record<string, unknown> = {};
  if (meta.files?.length) patch.files = meta.files;
  if (meta.symbols?.length) patch.symbols = meta.symbols;
  if (meta.impact) patch.impact = meta.impact;
  if (meta.untrackedFiles?.length) patch.untrackedFiles = meta.untrackedFiles;
  if (meta.api) patch.api = meta.api;
  if (Object.keys(patch).length === 0) return res;
  return {
    ...res,
    details: {
      ...(res.details ?? {}),
      diff: { ...(res.details?.diff ?? {}), ...patch },
    },
  };
}

function extractStructuredDiffFiles(structured: NativeOutput["structured"]): StructuredDiffFileItem[] {
  const raw = Array.isArray((structured?.data as any)?.files) ? (structured.data as any).files : [];
  return raw.flatMap((file: any) => {
    if (!file || typeof file.path !== "string" || !file.path) return [];
    return [{
      path: file.path,
      status: typeof file.change === "string" ? file.change : typeof file.status === "string" ? file.status : "modified",
      ...(typeof file.previousPath === "string" ? { previousPath: file.previousPath } : {}),
    }];
  });
}

function extractStructuredDiffSymbols(structured: NativeOutput["structured"]): StructuredDiffSymbolItem[] {
  const raw = Array.isArray((structured?.data as any)?.symbols) ? (structured.data as any).symbols : [];
  return raw.flatMap((symbol: any) => {
    if (!symbol || symbol.change === "unchanged" || typeof symbol.name !== "string") return [];
    const loc = symbol.location ?? {};
    if (typeof loc.path !== "string" || !loc.path) return [];
    return [{
      path: loc.path,
      name: symbol.name,
      change: typeof symbol.change === "string" ? symbol.change : "changed",
      ...(typeof loc.start === "number" && Number.isFinite(loc.start) ? { start: loc.start } : {}),
      ...(typeof loc.end === "number" && Number.isFinite(loc.end) ? { end: loc.end } : {}),
    }];
  });
}

function attachDiffStructured(res: any, view: string, fallbackChanged: string[] = [], forceError = false, fallbackUntracked?: string[]) {
  if (res?.structuredContent) return res;
  const text = String(res?.content?.[0]?.text ?? "");
  const envStatus = res?.details?.envelope?.status;
  const isError = forceError || envStatus === "error" || /^ERROR:/i.test(text);
  if (isError) {
    return { ...res, structuredContent: structuredDiffError(view, text, res?.details?.envelope?.diagnostics?.[0] ?? text) };
  }
  const status: "success" | "warning" = envStatus === "warning" || res?.details?.status === "partial" ? "warning" : "success";
  const changed = extractDiffChangedPaths(res, fallbackChanged);
  const untrackedFiles = Array.isArray(res?.details?.diff?.untrackedFiles)
    ? res.details.diff.untrackedFiles
    : fallbackUntracked;
  const files = Array.isArray(res?.details?.diff?.files) ? res.details.diff.files as StructuredDiffFileItem[] : undefined;
  const symbols = Array.isArray(res?.details?.diff?.symbols) ? res.details.diff.symbols as StructuredDiffSymbolItem[] : undefined;
  const impact = res?.details?.diff?.impact as StructuredDiffImpact | undefined;
  const seams = res?.details?.diff?.seams as SeamDigestData | undefined;
  const behavior = res?.details?.diff?.behavior as BehavioralDiffData | undefined;
  const api = res?.details?.diff?.api as Record<string, unknown> | undefined;
  const isComplete = behavior
    ? res?.details?.status !== "partial" && behavior.complete !== false
    : status === "success";
  return {
    ...res,
    structuredContent: structuredDiffResult({
      status,
      view,
      complete: isComplete,
      changed,
      untrackedFiles,
      files,
      symbols,
      impact,
      ...(seams ? { seams: seams as unknown as Record<string, unknown> } : {}),
      ...(behavior ? { behavior: behavior as unknown as Record<string, unknown> } : {}),
      ...(api ? { api } : {}),
      text,
    }),
  };
}

const API_DIFF_MAX_BYTES = 1_950;
const API_CONFIG_EXT_RE = /\.(?:json|jsonc|ya?ml|toml)$/i;

function stripCosmeticSource(text: string, filePath: string): string {
  const isHashComment = /\.(?:py|pyi|ya?ml|toml|sh|bash|zsh|rb)$/i.test(filePath);
  let cleaned = text.replace(/\r\n?/g, "\n");
  if (isHashComment) {
    cleaned = cleaned.replace(/#[^\n]*/g, "");
  } else {
    cleaned = cleaned.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  }
  return cleaned.replace(/\s+/g, " ").trim();
}

function extractExportedContractSurface(text: string, filePath: string): Map<string, string> {
  const surface = new Map<string, string>();
  if (!text) return surface;
  const lower = filePath.toLowerCase();
  if (API_CONFIG_EXT_RE.test(lower)) {
    if (lower.endsWith(".json")) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (
              (k === "scripts" || k === "exports" || k === "dependencies" || k === "peerDependencies" || k === "compilerOptions")
              && v && typeof v === "object" && !Array.isArray(v)
            ) {
              for (const [subK, subV] of Object.entries(v as Record<string, unknown>)) {
                const valStr = typeof subV === "string" || typeof subV === "number" || typeof subV === "boolean"
                  ? JSON.stringify(subV)
                  : Array.isArray(subV) ? `array[${subV.length}]` : "object";
                surface.set(`config:${k}.${subK}`, `${k}.${subK}: ${valStr}`);
              }
            } else {
              const valStr = typeof v === "string" || typeof v === "number" || typeof v === "boolean"
                ? JSON.stringify(v)
                : Array.isArray(v) ? `array[${v.length}]` : v && typeof v === "object" ? `{${Object.keys(v as Record<string, unknown>).slice(0, 6).join(",")}}` : String(v);
              surface.set(`config:${k}`, `${k}: ${valStr}`);
            }
          }
        }
      } catch {}
      return surface;
    }
    // YAML / TOML top-level keys
    for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (lower.endsWith(".toml")) {
        const sec = /^\[([^\]]+)\]/.exec(trimmed);
        if (sec?.[1]) { surface.set(`config:[${sec[1]}]`, `[${sec[1]}]`); continue; }
      }
      if (!/^\s/.test(line)) {
        const kv = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/.exec(line);
        if (kv?.[1]) {
          const val = (kv[2] ?? "").trim().slice(0, 60);
          surface.set(`config:${kv[1]}`, `${kv[1]}: ${val || "(section)"}`);
        }
      }
    }
    return surface;
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const isPy = /\.pyi?$/i.test(lower);
  const isRust = /\.rs$/i.test(lower);
  const isGo = /\.go$/i.test(lower);

  const collectHeader = (startIdx: number, stopAtBrace: boolean): string => {
    const parts: string[] = [];
    let paren = 0;
    let brace = 0;
    for (let i = startIdx; i < Math.min(lines.length, startIdx + 12); i++) {
      const t = (lines[i] ?? "").trim();
      parts.push(t);
      for (const ch of t) {
        if (ch === "(") paren++;
        else if (ch === ")" && paren > 0) paren--;
        else if (ch === "{") brace++;
        else if (ch === "}" && brace > 0) brace--;
      }
      if (paren === 0) {
        if (isPy && t.endsWith(":")) break;
        if (stopAtBrace && (brace > 0 || t.endsWith(";"))) break;
        if (!stopAtBrace && (t.endsWith(";") || brace > 0 || t.includes("=>"))) break;
      }
    }
    let joined = parts.join(" ").replace(/\s+/g, " ").trim();
    if (stopAtBrace && !/\b(?:interface|type)\b/.test(joined)) {
      // Trim only at the function/class body-opening `{` outside `(...)` parameter types
      let pDepth = 0;
      for (let k = 0; k < joined.length; k++) {
        const c = joined[k]!;
        if (c === "(") pDepth++;
        else if (c === ")" && pDepth > 0) pDepth--;
        else if (c === "{" && pDepth === 0) {
          // Skip inline return-type object literal `): { ... } {` by taking the last `{` at pDepth===0
          const nextOpen = joined.indexOf("{", k + 1);
          if (nextOpen > k) continue;
          joined = joined.slice(0, k).trim();
          break;
        }
      }
    }
    if (joined.length > 130) joined = `${joined.slice(0, 127)}…`;
    return joined;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    if (isPy) {
      if (/^\s/.test(raw)) continue;
      const m = /^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/.exec(raw);
      if (m?.[2] && !m[2].startsWith("_")) {
        surface.set(m[2], collectHeader(i, false));
      }
      continue;
    }
    if (isRust) {
      const m = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(fn|struct|enum|trait|type|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(raw);
      if (m?.[2]) {
        surface.set(m[2], collectHeader(i, true));
      }
      continue;
    }
    if (isGo) {
      const m = /^func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)\b|^type\s+([A-Z][A-Za-z0-9_]*)\b/.exec(raw);
      const name = m?.[1] ?? m?.[2];
      if (name) {
        surface.set(name, collectHeader(i, true));
      }
      continue;
    }
    // TS / JS / TSX / JSX exported surface
    const tsMatch = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(raw);
    if (tsMatch?.[2]) {
      const kind = tsMatch[1]!;
      const name = tsMatch[2]!;
      if (kind === "interface" || kind === "type" || kind === "enum") {
        // Capture compact body up to 4 lines for interface/type/enum contract comparison
        const snippet: string[] = [];
        let braceDepth = 0;
        for (let j = i; j < Math.min(lines.length, i + 12); j++) {
          const row = (lines[j] ?? "").trim();
          snippet.push(row);
          for (const ch of row) {
            if (ch === "{") braceDepth++;
            else if (ch === "}" && braceDepth > 0) braceDepth--;
          }
          if ((braceDepth === 0 && (row.includes("}") || row.endsWith(";"))) || snippet.length >= 6) break;
        }
        let sig = snippet.join(" ").replace(/\s+/g, " ").trim();
        if (sig.length > 130) sig = `${sig.slice(0, 127)}…`;
        surface.set(name, sig);
      } else {
        surface.set(name, collectHeader(i, kind.startsWith("function") || kind === "class"));
      }
    }
  }
  return surface;
}

async function readGitRefFileText(root: string, ref: string, relPath: string, signal?: AbortSignal): Promise<string | undefined> {
  const res = await execGitBounded(root, ["show", `${ref}:${relPath}`], { timeoutMs: 2_500, signal });
  return res.ok ? res.stdout : undefined;
}

async function runApiDiff(input: {
  root: string;
  source?: string;
  scope?: string;
  aPath?: string;
  bPath?: string;
  budget: number;
  includeUntracked?: boolean;
  signal?: AbortSignal;
  inCodemode?: boolean;
}) {
  const changedEntries: Array<{ path: string; status: string; beforeText: string; afterText: string }> = [];
  const untrackedPaths: string[] = [];

  if (input.aPath && input.bPath) {
    const beforeText = await readFile(input.aPath, "utf8").catch(() => "");
    const afterText = await readFile(input.bPath, "utf8").catch(() => "");
    changedEntries.push({ path: relativePath(input.root, input.bPath).replace(/\\/g, "/") || input.bPath, status: "M", beforeText, afterText });
  } else {
    const nameStatusRun = await runGitDiff(input.root, gitDiffArgs({ source: input.source, scope: input.scope }, "name-status"), input.budget);
    if (!nameStatusRun.ok) return gitFailureResult(nameStatusRun, input.source);
    const isStaged = input.source === "staged";
    const isRange = Boolean(input.source && input.source !== "uncommitted" && input.source !== "staged");
    let baseRef = "HEAD";
    let headRef: string | undefined;
    if (isRange && input.source) {
      const dots = input.source.includes("...") ? "..." : input.source.includes("..") ? ".." : undefined;
      if (dots) {
        const [left, right] = input.source.split(dots);
        baseRef = left?.trim() || "HEAD";
        headRef = right?.trim() || "HEAD";
      } else {
        baseRef = input.source;
      }
    }
    // `gitDiffArgs(..., "name-status")` passes `-z`, so records are NUL-delimited:
    // `STATUS\0PATH\0` (or `R100\0OLD_PATH\0NEW_PATH\0` for renames/copies).
    const tokens = nameStatusRun.stdout.split("\0");
    for (let i = 0; i < tokens.length; ) {
      const rawStatus = (tokens[i++] ?? "").trim();
      if (!rawStatus) continue;
      let oldPath = tokens[i++] ?? "";
      let filePath = oldPath;
      if (rawStatus.startsWith("R") || rawStatus.startsWith("C")) {
        filePath = tokens[i++] ?? oldPath;
      }
      if (!filePath) continue;
      const beforeText = rawStatus.startsWith("A")
        ? ""
        : ((await readGitRefFileText(input.root, baseRef, oldPath || filePath, input.signal)) ?? "");
      const afterText = rawStatus.startsWith("D")
        ? ""
        : isStaged
          ? ((await readGitRefFileText(input.root, ":0", filePath, input.signal)) ?? "")
          : headRef
            ? ((await readGitRefFileText(input.root, headRef, filePath, input.signal)) ?? "")
            : (await readFile(resolvePath(input.root, filePath), "utf8").catch(() => ""));
      changedEntries.push({ path: filePath, status: rawStatus, beforeText, afterText });
      if (changedEntries.length >= 40) break;
    }
    if (input.includeUntracked) {
      const untracked = await listUntrackedFiles(input.root, input.scope);
      untrackedPaths.push(...untracked);
      for (const filePath of untracked.slice(0, 15)) {
        const afterText = await readFile(resolvePath(input.root, filePath), "utf8").catch(() => "");
        changedEntries.push({ path: filePath, status: "??", beforeText: "", afterText });
      }
    }
  }

  if (changedEntries.length === 0) {
    const text = `Contract-surface diff (${sourceLabel(input.source)}${scopeLabel(input.scope)}): No changes.`;
    return withDiffMetaDetails(resultText(text), {
      files: [],
      symbols: [],
      api: { added: [], removed: [], modified: [], cosmeticOnly: [], unmodifiedCallers: [] },
    });
  }

  const changedPathSet = new Set(changedEntries.map(e => e.path));
  const added: Array<{ path: string; name: string; signature: string }> = [];
  const removed: Array<{ path: string; name: string; signature: string }> = [];
  const modified: Array<{ path: string; name: string; before: string; after: string }> = [];
  const cosmeticOnly: string[] = [];
  const internalOnly: string[] = [];
  const structuredSymbols: StructuredDiffSymbolItem[] = [];
  const fileSummaries: Array<{ path: string; lines: string[] }> = [];

  for (const entry of changedEntries) {
    const beforeSurf = extractExportedContractSurface(entry.beforeText, entry.path);
    const afterSurf = extractExportedContractSurface(entry.afterText, entry.path);
    const perFileLines: string[] = [];
    for (const [name, afterSig] of afterSurf.entries()) {
      const beforeSig = beforeSurf.get(name);
      if (beforeSig === undefined) {
        added.push({ path: entry.path, name, signature: afterSig });
        structuredSymbols.push({ path: entry.path, name, change: "added" });
        perFileLines.push(`  + ${afterSig}`);
      } else if (beforeSig !== afterSig) {
        modified.push({ path: entry.path, name, before: beforeSig, after: afterSig });
        structuredSymbols.push({ path: entry.path, name, change: "modified" });
        perFileLines.push(`  ~ ${name}: ${beforeSig} -> ${afterSig}`);
      }
    }
    for (const [name, beforeSig] of beforeSurf.entries()) {
      if (!afterSurf.has(name)) {
        removed.push({ path: entry.path, name, signature: beforeSig });
        structuredSymbols.push({ path: entry.path, name, change: "removed" });
        perFileLines.push(`  - ${beforeSig}`);
      }
    }
    if (perFileLines.length > 0) {
      fileSummaries.push({ path: entry.path, lines: perFileLines });
    } else if (entry.status !== "A" && entry.status !== "D" && entry.status !== "??" && stripCosmeticSource(entry.beforeText, entry.path) === stripCosmeticSource(entry.afterText, entry.path)) {
      cosmeticOnly.push(entry.path);
    } else {
      internalOnly.push(entry.path);
    }
  }

  // Flag unmodified static callers of modified or removed exported code signatures
  const callerAlerts: Array<{ path: string; symbol: string; callers: string[] }> = [];
  const allUnmodifiedCallers = new Set<string>();
  const breakingByFile = new Map<string, string[]>();
  for (const m of [...modified, ...removed]) {
    if (m.name.startsWith("config:")) continue;
    const list = breakingByFile.get(m.path) ?? [];
    if (!list.includes(m.name)) list.push(m.name);
    breakingByFile.set(m.path, list);
  }
  for (const [relFile, syms] of breakingByFile.entries()) {
    const absFile = resolvePath(input.root, relFile);
    const directImporters = findDirectImportersFast(input.root, absFile, input.root, { maxFiles: 120 });
    for (const sym of syms.slice(0, 6)) {
      const callers = new Set<string>();
      for (const imp of directImporters) {
        if (changedPathSet.has(imp) || imp === relFile || isTestLikePath(imp)) continue;
        try {
          const content = await readFile(resolvePath(input.root, imp), "utf8");
          if (new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(content)) {
            callers.add(imp);
          }
        } catch {}
      }
      if (callers.size === 0) {
        try {
          const gc = await graphCallers(`${relFile}::${sym}`, { cwd: input.root, limit: 8, runtimeOnly: true, signal: input.signal });
          for (const item of gc.items) {
            if (item.path && !changedPathSet.has(item.path) && item.path !== relFile && !isTestLikePath(item.path)) {
              callers.add(item.path);
            }
          }
        } catch {}
      }
      if (callers.size > 0) {
        const list = [...callers].sort();
        callerAlerts.push({ path: relFile, symbol: sym, callers: list });
        for (const c of list) allUnmodifiedCallers.add(c);
      }
    }
  }

  const byteCap = Math.min(input.budget, API_DIFF_MAX_BYTES);
  const lines: string[] = [
    `Contract-surface diff (${sourceLabel(input.source)}${scopeLabel(input.scope)} · ${changedEntries.length} file${changedEntries.length === 1 ? "" : "s"} · +${added.length}/~${modified.length}/-${removed.length} exports):`,
  ];
  let usedBytes = Buffer.byteLength(lines[0]!, "utf8");
  let omittedFiles = 0;

  const pushBounded = (row: string): boolean => {
    const b = Buffer.byteLength(row, "utf8") + 1;
    if (usedBytes + b > byteCap - 140) return false;
    lines.push(row);
    usedBytes += b;
    return true;
  };

  for (const fsumm of fileSummaries) {
    if (!pushBounded(`- ${fsumm.path}:`)) { omittedFiles++; continue; }
    for (const l of fsumm.lines) {
      if (!pushBounded(l)) { lines.push("  … (more exports omitted for <2 KB cap)"); break; }
    }
  }
  for (const cPath of cosmeticOnly) {
    if (!pushBounded(`- ${cPath}: [cosmetic only]`)) omittedFiles++;
  }
  if (internalOnly.length > 0) {
    pushBounded(`Internal-only changes (${internalOnly.length}): ${internalOnly.slice(0, 8).join(", ")}${internalOnly.length > 8 ? ` (+${internalOnly.length - 8})` : ""}`);
  }
  if (callerAlerts.length > 0) {
    pushBounded("Unmodified static callers of changed signatures:");
    for (const alert of callerAlerts) {
      const shown = alert.callers.slice(0, 5).join(", ");
      const more = alert.callers.length > 5 ? ` (+${alert.callers.length - 5})` : "";
      if (!pushBounded(`- ${alert.symbol} (${alert.path}): ${shown}${more}`)) break;
    }
  }
  if (omittedFiles > 0) {
    lines.push(`… (+${omittedFiles} file(s) omitted for <2 KB contract budget)`);
  }

  const text = lines.join("\n");
  const filesMeta: StructuredDiffFileItem[] = changedEntries.map(e => ({ path: e.path, status: e.status }));
  const apiPayload = {
    added,
    removed,
    modified,
    cosmeticOnly,
    internalOnly,
    unmodifiedCallers: callerAlerts,
  };
  const baseRes = resultText(text, harnessEnvelope({
    status: omittedFiles > 0 ? "warning" : "success",
    summary: `Contract-surface diff: +${added.length}/~${modified.length}/-${removed.length} exports across ${changedEntries.length} file(s).`,
    next_actions: [],
    artifacts: [],
  }));
  return withDiffMetaDetails(baseRes, {
    files: filesMeta,
    symbols: structuredSymbols,
    untrackedFiles: untrackedPaths,
    ...(allUnmodifiedCallers.size > 0
      ? { impact: { importers: [...allUnmodifiedCallers], tests: [], docs: [], coupled: [], unmodifiedCallers: [...allUnmodifiedCallers] } }
      : {}),
    api: apiPayload,
  });
}
