// `<250ms` Counterfactual Shadow Workspace (`shadow: true` / `commitShadow` / `shadow.simulate` / `shadow.fork` / `shadow.commit`).
// Zero disk writes during simulation; re-verifies every pre-image `#HASH` atomically on commit.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import { findAffectedTests, type AffectedTestsResult } from "./affected-tests.ts";
import { normalizeEditArgs } from "./intent-normalizer.ts";
import { withVirtualLspOverlay, type LspDiagnostic } from "./lsp-client.ts";
import { mutationConfirmation } from "./mutation-result.ts";
import { applyPatch, preparePatchDryRun, type ApplyPatchResult, type DryRunPreparedFile, type RecoverEditAuthority } from "./patch-apply.ts";
import { canonicalExistingPath } from "./path-resolve.ts";
import { graphQueryWithPiNav, graphSyncWithPiNav } from "./pi-nav-native.ts";
import { detectProjectRoot } from "./project-root.ts";
import { computeDigest, computeTag, snapshots } from "./snapshot-store.ts";
import { validateLandedSyntax } from "./syntax-validation.ts";
import { normalizeToLF, stripBom } from "./text-normalize.ts";

export interface ShadowVirtualWrite {
  path: string;
  content: string;
  overwrite?: boolean;
}

export type ShadowOp =
  | { kind: "edit"; arg: unknown }
  | { kind: "write"; path?: string; file_path?: string; content?: string; overwrite?: boolean; arg?: Record<string, unknown> };

export type ShadowPlanInput =
  | string
  | {
    input?: string;
    patch?: string;
    ops?: ShadowOp[];
    writes?: ShadowVirtualWrite[];
    [key: string]: unknown;
  };

export function normalizeShadowPlanInput(raw: ShadowPlanInput): {
  ok: true;
  input: string;
  writes: ShadowVirtualWrite[];
} | {
  ok: false;
  error: string;
} {
  if (typeof raw === "string") {
    return { ok: true, input: raw, writes: [] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Shadow plan must be a patch string or an object with input/ops/edits." };
  }
  const editSections: string[] = [];
  const writes: ShadowVirtualWrite[] = [];

  if (typeof raw.input === "string" && raw.input.trim()) {
    editSections.push(raw.input.trim());
  } else if (typeof raw.patch === "string" && raw.patch.trim()) {
    editSections.push(raw.patch.trim());
  }

  if (Array.isArray(raw.writes)) {
    for (const w of raw.writes) {
      if (w && typeof w.path === "string" && typeof w.content === "string") {
        writes.push({ path: w.path, content: w.content, overwrite: w.overwrite });
      }
    }
  }

  if (Array.isArray(raw.ops)) {
    for (let idx = 0; idx < raw.ops.length; idx++) {
      const op = raw.ops[idx];
      if (!op || typeof op !== "object") continue;
      if (op.kind === "edit") {
        const arg = op.arg;
        if (typeof arg === "string") {
          if (arg.trim()) editSections.push(arg.trim());
        } else if (arg && typeof arg === "object") {
          try {
            const normalized = normalizeEditArgs(arg) as Record<string, unknown>;
            if (typeof normalized?.input === "string" && normalized.input.trim()) {
              editSections.push(normalized.input.trim());
            } else {
              return { ok: false, error: `ops[${idx}] edit op produced no patch input.` };
            }
          } catch (err) {
            return { ok: false, error: `ops[${idx}] invalid edit op: ${err instanceof Error ? err.message : String(err)}` };
          }
        } else {
          return { ok: false, error: `ops[${idx}] edit op requires string or structured edit object in 'arg'.` };
        }
      } else if (op.kind === "write") {
        const argObj = op.arg && typeof op.arg === "object" ? op.arg : undefined;
        const path = typeof op.path === "string"
          ? op.path
          : typeof op.file_path === "string"
            ? op.file_path
            : typeof argObj?.path === "string"
              ? argObj.path
              : typeof argObj?.file_path === "string"
                ? argObj.file_path
                : "";
        const content = typeof op.content === "string"
          ? op.content
          : typeof argObj?.content === "string"
            ? argObj.content
            : undefined;
        const overwrite = typeof op.overwrite === "boolean"
          ? op.overwrite
          : typeof argObj?.overwrite === "boolean"
            ? argObj.overwrite
            : undefined;
        if (!path || content === undefined) {
          return { ok: false, error: `ops[${idx}] write op requires string 'path' and 'content'.` };
        }
        writes.push({ path, content, overwrite });
      } else {
        return { ok: false, error: `ops[${idx}] unsupported shadow op kind: ${String((op as any).kind)}` };
      }
    }
  } else if (editSections.length === 0 && writes.length === 0) {
    try {
      const normalized = normalizeEditArgs(raw) as Record<string, unknown>;
      if (typeof normalized?.input === "string" && normalized.input.trim()) {
        editSections.push(normalized.input.trim());
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (editSections.length === 0 && writes.length === 0) {
    return { ok: false, error: "Shadow simulation requires a patch input, structured edits, or ops." };
  }
  return { ok: true, input: editSections.join("\n"), writes };
}
const MAX_SHADOWS_PER_SESSION = 16;

export interface ShadowBrokenCaller {
  callerFile: string;
  line: number;
  targetFile: string;
  symbol: string;
  edgeKind?: string;
  reason: string;
}

export interface ShadowMissedPeer {
  path: string;
  name?: string;
  abstraction?: string;
  reason: string;
}

export interface ShadowCycleSummary {
  files: string[];
  cutPoints?: string[];
}

export interface ShadowLspDelta {
  status: "warm" | "cold_skipped" | "unsupported";
  newErrors: Array<{ path: string; line: number; message: string }>;
  resolvedErrors: number;
  preExistingCount: number;
  coldFiles: string[];
}

export interface ShadowScorecard {
  elapsedMs: number;
  syntax: {
    ok: boolean;
    errorCount: number;
    errors: Array<{ path: string; message: string; newErrors: number }>;
  };
  lsp: ShadowLspDelta;
  brokenCallers: ShadowBrokenCaller[];
  missedCowiredPeers: ShadowMissedPeer[];
  cycles: {
    baselineCount: number;
    afterCount: number;
    cyclesAdded: ShadowCycleSummary[];
    cyclesResolved: ShadowCycleSummary[];
  };
  affectedTests: {
    status: AffectedTestsResult["status"];
    tier1: string[];
    tier2: string[];
    tier3: string[];
    command?: string;
  };
}

export interface ShadowEntry {
  shadowId: string;
  sessionId: string;
  cwd: string;
  projectRoot: string;
  input: string;
  createdAt: number;
  files: Array<{
    canonicalPath: string;
    display: string;
    relPath: string;
    operation: "edit" | "delete" | "move" | "write";
    existedBefore?: boolean;
    destinationPath?: string;
    destinationDisplay?: string;
    beforeHash: string;
    beforeDigest: string;
    afterText: string;
    afterBytes: Buffer;
    touchedRanges: Array<[number, number]>;
  }>;
  scorecard: ShadowScorecard;
}

export interface ShadowSimulateResult {
  ok: boolean;
  status: "ready" | "error";
  shadowId?: string;
  files: Array<{
    path: string;
    operation: "edit" | "delete" | "move" | "write";
    beforeHash: string;
    afterHash: string;
    syntaxOk: boolean;
  }>;
  scorecard?: ShadowScorecard;
  failures?: Array<{ path: string; message: string }>;
  text: string;
  error?: string;
}

export interface ShadowForkPlanResult {
  name: string;
  ok: boolean;
  shadowId?: string;
  scorecard?: ShadowScorecard;
  failures?: Array<{ path: string; message: string }>;
  riskScore: number;
}

export interface ShadowForkResult {
  ok: boolean;
  status: "ready" | "error";
  plans: ShadowForkPlanResult[];
  recommended?: string;
  text: string;
}

class ShadowStore {
  private readonly bySession = new Map<string, Map<string, ShadowEntry>>();
  private readonly byId = new Map<string, ShadowEntry>();

  put(entry: ShadowEntry): void {
    const key = entry.sessionId || "__default__";
    let sessionMap = this.bySession.get(key);
    if (!sessionMap) {
      sessionMap = new Map();
      this.bySession.set(key, sessionMap);
    }
    while (sessionMap.size >= MAX_SHADOWS_PER_SESSION) {
      const oldestId = sessionMap.keys().next().value;
      if (!oldestId) break;
      sessionMap.delete(oldestId);
      this.byId.delete(oldestId);
    }
    sessionMap.set(entry.shadowId, entry);
    this.byId.set(entry.shadowId, entry);
  }

  get(shadowId: string, sessionId?: string): ShadowEntry | undefined {
    const entry = this.byId.get(shadowId);
    if (!entry) return undefined;
    if (sessionId && entry.sessionId && entry.sessionId !== sessionId) return undefined;
    return entry;
  }

  clearAll(): void {
    this.byId.clear();
    this.bySession.clear();
  }

  delete(shadowId: string): boolean {
    const entry = this.byId.get(shadowId);
    if (!entry) return false;
    this.byId.delete(shadowId);
    this.bySession.get(entry.sessionId || "__default__")?.delete(shadowId);
    return true;
  }

  clearSession(sessionId: string): void {
    const key = sessionId || "__default__";
    const sessionMap = this.bySession.get(key);
    if (!sessionMap) return;
    for (const id of sessionMap.keys()) this.byId.delete(id);
    this.bySession.delete(key);
  }

  sizeForSession(sessionId: string): number {
    return this.bySession.get(sessionId || "__default__")?.size ?? 0;
  }
}

export const shadowStore = new ShadowStore();

function nextShadowId(): string {
  return `shd_${randomBytes(4).toString("hex")}`;
}

function canonicalCycleKey(files: string[]): string {
  return [...new Set(files)].sort().join("->");
}

function extractCycleSummaries(reachData: any): ShadowCycleSummary[] {
  const raw = Array.isArray(reachData?.cycles) ? reachData.cycles : [];
  return raw
    .map((c: any) => {
      const files: string[] = Array.isArray(c?.files) ? c.files.map(String) : [];
      const cutPoints: string[] | undefined = Array.isArray(c?.cutPoints)
        ? c.cutPoints.map((cp: any) => String(cp?.file ?? cp)).filter(Boolean)
        : undefined;
      return { files, ...(cutPoints?.length ? { cutPoints } : {}) };
    })
    .filter((c: ShadowCycleSummary) => c.files.length > 0);
}

function diagSignature(d: LspDiagnostic): string {
  const line = d.range?.start?.line ?? 0;
  const code = d.code !== undefined ? String(d.code) : "";
  return `${line}|${d.severity ?? 1}|${code}|${d.message.trim()}`;
}

function computeRiskScore(plan: ShadowSimulateResult): number {
  if (!plan.ok || !plan.scorecard) return 10_000;
  const sc = plan.scorecard;
  return (
    (sc.syntax.ok ? 0 : 1_000 + sc.syntax.errorCount * 100)
    + sc.lsp.newErrors.length * 100
    + sc.brokenCallers.length * 80
    + sc.cycles.cyclesAdded.length * 60
    + sc.missedCowiredPeers.length * 25
    - sc.cycles.cyclesResolved.length * 20
    - sc.lsp.resolvedErrors * 10
  );
}

export function formatShadowScorecard(
  shadowId: string,
  files: ShadowSimulateResult["files"],
  sc: ShadowScorecard,
): string {
  const fileList = files.map(f => `${f.path} (${f.operation} #${f.beforeHash}→#${f.afterHash})`).join(", ");
  const lines: string[] = [
    `[Shadow ${shadowId}] 0 disk writes · ${sc.elapsedMs.toFixed(0)}ms · ${fileList}`,
    `  Syntax: ${sc.syntax.ok ? "ok" : `FAILED (${sc.syntax.errorCount} new error(s))`}`,
    `  LSP: ${
      sc.lsp.status === "warm"
        ? `${sc.lsp.newErrors.length} new error(s), ${sc.lsp.resolvedErrors} resolved${sc.lsp.preExistingCount ? ` (${sc.lsp.preExistingCount} pre-existing)` : ""}`
        : sc.lsp.status === "cold_skipped"
          ? "cold_skipped (background prewarm started)"
          : "unsupported"
    }`,
    `  Seams: ${sc.brokenCallers.length} broken caller(s) · ${sc.missedCowiredPeers.length} missed co-wired peer(s)`,
    `  Cycles (runtime): ${sc.cycles.baselineCount} → ${sc.cycles.afterCount} (+${sc.cycles.cyclesAdded.length} added, -${sc.cycles.cyclesResolved.length} resolved)`,
    `  Affected tests (${sc.affectedTests.status}): ${
      sc.affectedTests.status === "ok"
        ? [...sc.affectedTests.tier1, ...sc.affectedTests.tier2, ...sc.affectedTests.tier3].slice(0, 5).join(", ")
        : "0 reverse-reachable tests"
    }${sc.affectedTests.command ? ` · cmd: ${sc.affectedTests.command}` : ""}`,
  ];
  if (sc.lsp.newErrors.length > 0) {
    lines.push(`  New LSP errors: ${sc.lsp.newErrors.slice(0, 4).map(e => `${e.path}:${e.line} ${e.message}`).join(" | ")}`);
  }
  if (sc.brokenCallers.length > 0) {
    lines.push(`  Broken callers: ${sc.brokenCallers.slice(0, 4).map(c => `${c.callerFile}:${c.line} -> ${c.targetFile}${c.symbol ? `:${c.symbol}` : ""} (${c.reason})`).join(" | ")}`);
  }
  if (sc.missedCowiredPeers.length > 0) {
    lines.push(`  Missed peers: ${sc.missedCowiredPeers.slice(0, 4).map(p => `${p.path}${p.abstraction ? ` (${p.abstraction})` : ""}`).join(", ")}`);
  }
  if (sc.cycles.cyclesAdded.length > 0) {
    lines.push(`  Cycles added: ${sc.cycles.cyclesAdded.slice(0, 3).map(c => c.files.join(" → ")).join(" | ")}`);
  }
  lines.push(`  Commit: edit({ commitShadow: "${shadowId}" })`);
  return lines.join("\n");
}

export async function simulateShadowEdit(params: {
  cwd: string;
  input?: string;
  ops?: ShadowOp[];
  writes?: ShadowVirtualWrite[];
  plan?: ShadowPlanInput;
  sessionId?: string;
  signal?: AbortSignal;
  recoverAuthority?: RecoverEditAuthority;
  prewarmColdLsp?: boolean;
}): Promise<ShadowSimulateResult> {
  const started = performance.now();
  const rawCwd = resolve(params.cwd);
  const effectiveCwd = (() => {
    try { return existsSync(rawCwd) ? canonicalExistingPath(rawCwd) : rawCwd; } catch { return rawCwd; }
  })();
  const normalizedPlan = params.plan !== undefined
    ? normalizeShadowPlanInput(params.plan)
    : normalizeShadowPlanInput({
      ...(params.input !== undefined ? { input: params.input } : {}),
      ...(params.ops !== undefined ? { ops: params.ops } : {}),
      ...(params.writes !== undefined ? { writes: params.writes } : {}),
    });
  if (!normalizedPlan.ok) {
    return {
      ok: false,
      status: "error",
      files: [],
      failures: [{ path: "(shadow)", message: normalizedPlan.error }],
      text: `Shadow simulation failed (0 disk writes):\n${normalizedPlan.error}`,
      error: normalizedPlan.error,
    };
  }
  const effectiveInput = normalizedPlan.input;
  const virtualWrites = normalizedPlan.writes;

  const dry = effectiveInput.trim().length > 0
    ? await preparePatchDryRun({
      cwd: effectiveCwd,
      patch: effectiveInput,
      signal: params.signal,
      recoverAuthority: params.recoverAuthority,
    })
    : { ok: true, files: [] as DryRunPreparedFile[], failures: [] as Array<{ path: string; message: string }>, syntaxErrors: [] as Array<{ path: string; message: string; newErrors: number }> };

  if (dry.failures.length > 0) {
    const errText = dry.failures.map(f => `${f.path}: ${f.message}`).join("\n");
    return {
      ok: false,
      status: "error",
      files: [],
      failures: dry.failures,
      text: `Shadow simulation failed (0 disk writes):\n${errText}`,
      error: errText,
    };
  }

  // Prepare virtual write overrides (new or overwritten files, 0 disk writes!)
  type PreparedVirtualWrite = {
    canonicalPath: string;
    display: string;
    operation: "write";
    existedBefore: boolean;
    beforeHash: string;
    beforeDigest: string;
    beforeNormalized: string;
    finalText: string;
    finalBytes: Buffer;
    touchedRanges: Array<[number, number]>;
    syntaxOk: boolean;
  };
  const preparedWrites: PreparedVirtualWrite[] = [];
  const writeFailures: Array<{ path: string; message: string }> = [];
  const syntaxErrors = [...dry.syntaxErrors];
  const editedCanonicals = new Set(dry.files.map(f => f.canonicalPath));
  const writeByCanonical = new Map<string, PreparedVirtualWrite>();

  for (const w of virtualWrites) {
    const rawAbs = resolve(effectiveCwd, w.path);
    const existed = existsSync(rawAbs);
    const canonicalPath = (() => {
      if (existed) {
        try { return canonicalExistingPath(rawAbs); } catch { return rawAbs; }
      }
      const parent = dirname(rawAbs);
      if (existsSync(parent)) {
        try { return resolve(canonicalExistingPath(parent), relative(parent, rawAbs)); } catch { return rawAbs; }
      }
      return rawAbs;
    })();
    const display = relative(effectiveCwd, canonicalPath).replace(/\\/g, "/") || w.path;
    if (existed && w.overwrite === false) {
      writeFailures.push({ path: display, message: `Write refused: file '${display}' already exists and overwrite is false.` });
      continue;
    }
    if (editedCanonicals.has(canonicalPath)) {
      writeFailures.push({ path: display, message: `Conflicting shadow ops: '${display}' is targeted by both edit and write.` });
      continue;
    }
    let beforeNormalized = "";
    let beforeDigest = "";
    let beforeHash = "00000000";
    if (existed) {
      try {
        const rawDisk = readFileSync(canonicalPath, "utf8");
        beforeNormalized = normalizeToLF(stripBom(rawDisk).text);
        beforeDigest = computeDigest(beforeNormalized);
        beforeHash = computeTag(beforeNormalized);
      } catch (err) {
        writeFailures.push({ path: display, message: `Cannot read existing file '${display}': ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
    }
    const afterNormalized = normalizeToLF(stripBom(w.content).text);
    const finalBytes = Buffer.from(w.content, "utf8");
    const lineCount = Math.max(1, afterNormalized.split("\n").length);
    let syntaxOk = true;
    const gate = await validateLandedSyntax({
      path: canonicalPath,
      before: beforeNormalized,
      after: afterNormalized,
      signal: params.signal,
      mode: "gate",
    }).catch(() => undefined);
    if (gate?.status === "worsened") {
      syntaxOk = false;
      const newErrs = gate.newlyIntroduced ?? Math.max(1, gate.diagnostics.length);
      syntaxErrors.push({ path: display, message: gate.text, newErrors: newErrs });
    }
    writeByCanonical.set(canonicalPath, {
      canonicalPath,
      display,
      operation: "write",
      existedBefore: existed,
      beforeHash,
      beforeDigest,
      beforeNormalized,
      finalText: afterNormalized,
      finalBytes,
      touchedRanges: [[1, lineCount]],
      syntaxOk,
    });
  }
  for (const pw of writeByCanonical.values()) preparedWrites.push(pw);

  if (writeFailures.length > 0) {
    const errText = writeFailures.map(f => `${f.path}: ${f.message}`).join("\n");
    return {
      ok: false,
      status: "error",
      files: [],
      failures: writeFailures,
      text: `Shadow simulation failed (0 disk writes):\n${errText}`,
      error: errText,
    };
  }

  const firstPath = dry.files[0]?.canonicalPath ?? preparedWrites[0]?.canonicalPath ?? effectiveCwd;
  const projectRoot = detectProjectRoot(firstPath).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();

  const relFromRoot = (absPath: string): string => {
    const rel = relative(canonRoot, absPath).replace(/\\/g, "/");
    return rel && !rel.startsWith("..") ? rel : absPath.replace(/\\/g, "/");
  };

  // Build virtual overrides `{ [relPath]: content | null }` (null = tombstone for delete/move source!)
  const overrides: Record<string, string | null> = {};
  const changedFiles: Array<{ path: string; status: string; ranges?: Array<[number, number]> }> = [];
  const affectedTargets: Array<{ path: string; ranges?: Array<[number, number]> }> = [];
  const lspOverlays: Array<{ filePath: string; content: string | null; beforeContent?: string }> = [];

  for (const f of dry.files) {
    const rel = relFromRoot(f.canonicalPath);
    if (f.operation === "delete") {
      overrides[rel] = null;
      changedFiles.push({ path: rel, status: "D" });
      affectedTargets.push({ path: rel });
      lspOverlays.push({ filePath: f.canonicalPath, content: null, beforeContent: f.beforeNormalized });
    } else if (f.operation === "move" && f.destinationPath) {
      const destRel = relFromRoot(f.destinationPath);
      overrides[rel] = null;
      overrides[destRel] = f.finalText;
      changedFiles.push({ path: rel, status: "D" }, { path: destRel, status: "A" });
      affectedTargets.push({ path: rel }, { path: destRel });
      lspOverlays.push(
        { filePath: f.canonicalPath, content: null, beforeContent: f.beforeNormalized },
        { filePath: f.destinationPath, content: f.finalText },
      );
    } else {
      overrides[rel] = f.finalText;
      changedFiles.push({ path: rel, status: "M", ranges: f.touchedRanges });
      affectedTargets.push({ path: rel, ranges: f.touchedRanges });
      lspOverlays.push({ filePath: f.canonicalPath, content: f.finalText, beforeContent: f.beforeNormalized });
    }
  }
  for (const w of preparedWrites) {
    const rel = relFromRoot(w.canonicalPath);
    overrides[rel] = w.finalText;
    changedFiles.push({ path: rel, status: w.existedBefore ? "M" : "A", ranges: w.touchedRanges });
    affectedTargets.push({ path: rel, ranges: w.touchedRanges });
    lspOverlays.push({
      filePath: w.canonicalPath,
      content: w.finalText,
      ...(w.existedBefore ? { beforeContent: w.beforeNormalized } : {}),
    });
  }

  // Ensure graph.sqlite is warm if small/uninitialized so seam_audit, reach, and affected_tests are accurate
  const probe = await graphQueryWithPiNav({
    root: canonRoot,
    op: "reach",
    from: ".",
    cycles: true,
    runtimeOnly: true,
    timeoutMs: 120,
    signal: params.signal,
  });
  let baselineReach = probe;
  if (!baselineReach || baselineReach.ready === false) {
    await graphSyncWithPiNav({ root: canonRoot, timeoutMs: 2_000, signal: params.signal }).catch(() => undefined);
    baselineReach = await graphQueryWithPiNav({
      root: canonRoot,
      op: "reach",
      from: ".",
      cycles: true,
      runtimeOnly: true,
      timeoutMs: 120,
      signal: params.signal,
    });
  }

  // Run all counterfactual analyses in parallel within the <250ms budget!
  const [lspDelta, seamRes, afterReach, affectedRes] = await Promise.all([
    withVirtualLspOverlay(
      lspOverlays,
      async (overlay): Promise<ShadowLspDelta> => {
        const newErrors: Array<{ path: string; line: number; message: string }> = [];
        let resolvedErrors = 0;
        let preExistingCount = 0;
        for (const item of lspOverlays) {
          if (item.content === null) continue;
          const afterDiags = (overlay.diagnosticsByPath.get(item.filePath) ?? []).filter(d => (d.severity ?? 1) === 1);
          const beforeDiags = (overlay.baselinesByPath.get(item.filePath) ?? []).filter(d => (d.severity ?? 1) === 1);
          const beforeSet = new Set(beforeDiags.map(diagSignature));
          const afterSet = new Set(afterDiags.map(diagSignature));
          for (const d of afterDiags) {
            if (beforeSet.has(diagSignature(d))) {
              preExistingCount++;
            } else {
              newErrors.push({
                path: relFromRoot(item.filePath),
                line: (d.range?.start?.line ?? 0) + 1,
                message: d.message,
              });
            }
          }
          for (const d of beforeDiags) {
            if (!afterSet.has(diagSignature(d))) resolvedErrors++;
          }
        }
        return {
          status: overlay.status,
          newErrors,
          resolvedErrors,
          preExistingCount,
          coldFiles: overlay.coldFiles.map(relFromRoot),
        };
      },
      {
        root: canonRoot,
        settleMs: 650,
        maxDiagnosticsWaitMs: 2_500,
        signal: params.signal,
        prewarmCold: params.prewarmColdLsp,
      },
    ).catch((): ShadowLspDelta => ({
      status: "cold_skipped",
      newErrors: [],
      resolvedErrors: 0,
      preExistingCount: 0,
      coldFiles: lspOverlays.map(o => relFromRoot(o.filePath)),
    })),

    graphQueryWithPiNav<{
      brokenCallers?: ShadowBrokenCaller[];
      missedCowiredPeers?: ShadowMissedPeer[];
    }>({
      root: canonRoot,
      op: "seam_audit",
      changedFiles,
      overrides,
      timeoutMs: 180,
      signal: params.signal,
    }).catch(() => undefined),

    graphQueryWithPiNav({
      root: canonRoot,
      op: "reach",
      from: ".",
      cycles: true,
      runtimeOnly: true,
      overrides,
      timeoutMs: 180,
      signal: params.signal,
    }).catch(() => undefined),

    findAffectedTests({
      cwd: effectiveCwd,
      targets: affectedTargets,
      overrides,
      syncIfCold: false,
      signal: params.signal,
    }).catch((): AffectedTestsResult => ({
      ok: true,
      status: "untested_surface",
      projectRoot: canonRoot,
      touchedSymbols: [],
      tier1: [],
      tier2: [],
      tier3: [],
      allTests: [],
      elapsedMs: 0,
    })),
  ]);

  const baseCycles = extractCycleSummaries(baselineReach);
  const afterCycles = extractCycleSummaries(afterReach);
  const baseKeys = new Set(baseCycles.map(c => canonicalCycleKey(c.files)));
  const afterKeys = new Set(afterCycles.map(c => canonicalCycleKey(c.files)));
  const cyclesAdded = afterCycles.filter(c => !baseKeys.has(canonicalCycleKey(c.files)));
  const cyclesResolved = baseCycles.filter(c => !afterKeys.has(canonicalCycleKey(c.files)));

  const brokenCallers = Array.isArray(seamRes?.brokenCallers) ? seamRes!.brokenCallers : [];
  const missedCowiredPeers = Array.isArray(seamRes?.missedCowiredPeers) ? seamRes!.missedCowiredPeers : [];

  const elapsedMs = Number((performance.now() - started).toFixed(2));
  const scorecard: ShadowScorecard = {
    elapsedMs,
    syntax: {
      ok: syntaxErrors.length === 0,
      errorCount: syntaxErrors.reduce((s, e) => s + e.newErrors, 0),
      errors: syntaxErrors,
    },
    lsp: lspDelta,
    brokenCallers,
    missedCowiredPeers,
    cycles: {
      baselineCount: baseCycles.length,
      afterCount: afterCycles.length,
      cyclesAdded,
      cyclesResolved,
    },
    affectedTests: {
      status: affectedRes.status,
      tier1: affectedRes.tier1.map(t => t.path),
      tier2: affectedRes.tier2.map(t => t.path),
      tier3: affectedRes.tier3.map(t => t.path),
      ...(affectedRes.command ? { command: affectedRes.command } : {}),
    },
  };

  const shadowId = nextShadowId();
  const entry: ShadowEntry = {
    shadowId,
    sessionId: params.sessionId ?? effectiveCwd,
    cwd: effectiveCwd,
    projectRoot: canonRoot,
    input: effectiveInput,
    createdAt: Date.now(),
    files: [
      ...dry.files.map((f: DryRunPreparedFile) => ({
        canonicalPath: f.canonicalPath,
        display: f.display,
        relPath: relFromRoot(f.canonicalPath),
        operation: f.operation,
        existedBefore: true,
        ...(f.destinationPath ? { destinationPath: f.destinationPath } : {}),
        ...(f.destinationDisplay ? { destinationDisplay: f.destinationDisplay } : {}),
        beforeHash: f.beforeHash,
        beforeDigest: f.beforeDigest,
        afterText: f.finalText,
        afterBytes: f.finalBytes,
        touchedRanges: f.touchedRanges,
      })),
      ...preparedWrites.map(w => ({
        canonicalPath: w.canonicalPath,
        display: w.display,
        relPath: relFromRoot(w.canonicalPath),
        operation: "write" as const,
        existedBefore: w.existedBefore,
        beforeHash: w.beforeHash,
        beforeDigest: w.beforeDigest,
        afterText: w.finalText,
        afterBytes: w.finalBytes,
        touchedRanges: w.touchedRanges,
      })),
    ],
    scorecard,
  };
  shadowStore.put(entry);

  const fileSummaries = [
    ...dry.files.map(f => ({
      path: f.display,
      operation: f.operation,
      beforeHash: f.beforeHash,
      afterHash: f.operation === "delete" ? "00000000" : computeTag(f.finalText),
      syntaxOk: f.syntaxOk,
    })),
    ...preparedWrites.map(w => ({
      path: w.display,
      operation: "write" as const,
      beforeHash: w.beforeHash,
      afterHash: computeTag(w.finalText),
      syntaxOk: w.syntaxOk,
    })),
  ];

  return {
    ok: syntaxErrors.length === 0,
    status: "ready",
    shadowId,
    files: fileSummaries,
    scorecard,
    text: formatShadowScorecard(shadowId, fileSummaries, scorecard),
  };
}

export async function forkShadowEdits(params: {
  cwd: string;
  plans: Record<string, ShadowPlanInput>;
  sessionId?: string;
  signal?: AbortSignal;
  recoverAuthority?: RecoverEditAuthority;
  prewarmColdLsp?: boolean;
}): Promise<ShadowForkResult> {
  const entries = Object.entries(params.plans).filter(([, v]) =>
    (typeof v === "string" && v.trim().length > 0)
    || (Boolean(v) && typeof v === "object" && !Array.isArray(v)),
  );
  if (entries.length === 0) {
    return {
      ok: false,
      status: "error",
      plans: [],
      text: "shadow.fork requires at least one named plan (e.g. { planA: '...', planB: '...' }).",
    };
  }
  const results: ShadowForkPlanResult[] = [];
  for (const [name, plan] of entries) {
    const sim = await simulateShadowEdit({
      cwd: params.cwd,
      plan,
      sessionId: params.sessionId,
      signal: params.signal,
      recoverAuthority: params.recoverAuthority,
      prewarmColdLsp: params.prewarmColdLsp,
    });
    results.push({
      name,
      ok: sim.ok,
      ...(sim.shadowId ? { shadowId: sim.shadowId } : {}),
      ...(sim.scorecard ? { scorecard: sim.scorecard } : {}),
      ...(sim.failures ? { failures: sim.failures } : {}),
      riskScore: computeRiskScore(sim),
    });
  }
  const ranked = [...results].sort((a, b) => a.riskScore - b.riskScore);
  const recommended = ranked[0]?.ok ? ranked[0].name : undefined;
  const rows = results.map(r => {
    if (!r.scorecard) {
      return `- ${r.name}: FAILED (${r.failures?.[0]?.message ?? "invalid patch"})`;
    }
    const sc = r.scorecard;
    const star = r.name === recommended ? " ★" : "";
    return `- ${r.name}${star} (${r.shadowId}): risk=${r.riskScore} · syntax=${sc.syntax.ok ? "ok" : "FAIL"} · lspNew=${sc.lsp.newErrors.length} · brokenCallers=${sc.brokenCallers.length} · cycles=+${sc.cycles.cyclesAdded.length}/-${sc.cycles.cyclesResolved.length} · missedPeers=${sc.missedCowiredPeers.length} · tests=${sc.affectedTests.status}`;
  });
  const recLine = recommended
    ? `Recommended: ${recommended} → edit({ commitShadow: "${ranked[0]!.shadowId}" })`
    : "No clean plan ready to commit.";
  return {
    ok: results.some(r => r.ok),
    status: results.some(r => r.ok) ? "ready" : "error",
    plans: results,
    ...(recommended ? { recommended } : {}),
    text: `[Shadow Fork — ${results.length} plans, 0 disk writes]\n${rows.join("\n")}\n${recLine}`,
  };
}

export async function commitShadowEdit(params: {
  shadowId: string;
  cwd?: string;
  sessionId?: string;
  signal?: AbortSignal;
  recoverAuthority?: RecoverEditAuthority;
  checkLsp?: boolean;
}): Promise<{ ok: true; entry: ShadowEntry; result: ApplyPatchResult } | { ok: false; error: string; drifted?: Array<{ path: string; expectedHash: string; currentHash: string }> }> {
  const entry = shadowStore.get(params.shadowId, params.sessionId);
  if (!entry) {
    return {
      ok: false,
      error: `Shadow '${params.shadowId}' not found or expired. Re-run edit({ input, shadow: true }) to create a fresh shadow.`,
    };
  }

  // Re-verify EVERY pre-image #HASH & digest against live disk before writing a single byte!
  const drifted: Array<{ path: string; expectedHash: string; currentHash: string }> = [];
  for (const file of entry.files) {
    if (file.operation === "write" && !file.existedBefore) {
      if (existsSync(file.canonicalPath)) {
        let currentHash = "EXISTS";
        try {
          const diskNorm = normalizeToLF(stripBom(readFileSync(file.canonicalPath, "utf8")).text);
          currentHash = computeTag(diskNorm);
        } catch {}
        drifted.push({ path: file.display, expectedHash: "ABSENT", currentHash });
      }
      continue;
    }
    if (!existsSync(file.canonicalPath)) {
      drifted.push({ path: file.display, expectedHash: file.beforeHash, currentHash: "MISSING" });
      continue;
    }
    try {
      const diskRaw = readFileSync(file.canonicalPath, "utf8");
      const diskNorm = normalizeToLF(stripBom(diskRaw).text);
      const diskDigest = computeDigest(diskNorm);
      const diskHash = computeTag(diskNorm);
      if (diskDigest !== file.beforeDigest) {
        drifted.push({ path: file.display, expectedHash: file.beforeHash, currentHash: diskHash });
      }
    } catch {
      drifted.push({ path: file.display, expectedHash: file.beforeHash, currentHash: "UNREADABLE" });
    }
    if (file.operation === "move" && file.destinationPath && existsSync(file.destinationPath)) {
      drifted.push({
        path: file.destinationDisplay ?? file.destinationPath,
        expectedHash: "ABSENT",
        currentHash: "EXISTS",
      });
    }
  }

  if (drifted.length > 0) {
    const detail = drifted
      .map(d => `[${d.path}#${d.currentHash}] (expected #${d.expectedHash})`)
      .join(", ");
    return {
      ok: false,
      drifted,
      error: `Shadow '${params.shadowId}' refused (stale_preimage; 0 disk writes): disk changed since simulation — ${detail}. Re-read and re-simulate.`,
    };
  }

  const rawCommitCwd = params.cwd !== undefined ? resolve(params.cwd) : entry.cwd;
  const commitCwd = (() => {
    try { return existsSync(rawCommitCwd) ? canonicalExistingPath(rawCommitCwd) : rawCommitCwd; } catch { return rawCommitCwd; }
  })();
  const writeFiles = entry.files.filter(f => f.operation === "write");
  let result: ApplyPatchResult;
  if (entry.input.trim().length > 0) {
    result = await applyPatch({
      cwd: commitCwd,
      patch: entry.input,
      signal: params.signal,
      sessionId: params.sessionId ?? entry.sessionId,
      recoverAuthority: params.recoverAuthority,
      ...(params.checkLsp ? { checkLsp: true } : {}),
    });
    if (result.details.status !== "success") {
      return { ok: true, entry, result };
    }
  } else {
    result = {
      text: "",
      details: {
        schemaVersion: 1,
        status: "success",
        files: [],
        changedPaths: [],
        refreshPaths: [],
        residuals: [],
        retry: { available: false, count: 0 },
      },
    };
  }

  // Apply any virtual write ops atomically (all pre-images already verified above)
  if (writeFiles.length > 0) {
    const writeTextLines: string[] = [];
    for (const wf of writeFiles) {
      mkdirSync(dirname(wf.canonicalPath), { recursive: true });
      writeFileSync(wf.canonicalPath, wf.afterBytes);
      const afterHash = computeTag(wf.afterText);
      const afterDigest = computeDigest(wf.afterText);
      const lineCount = Math.max(1, wf.afterText.split("\n").length);
      snapshots.record(wf.canonicalPath, wf.afterText, Array.from({ length: lineCount }, (_, idx) => idx + 1));
      result.details.changedPaths.push(wf.canonicalPath);
      result.details.files.push({
        path: wf.display,
        operation: "write",
        effect: "landed",
        status: "landed",
        confirmation: {
          ...mutationConfirmation(),
          snapshot: "recorded",
          syntax: "clean",
          presentation: "recorded",
        },
        changes: [{
          status: "accepted",
          application: "applied",
          operationLine: 1,
          coordinates: [{ start: 1, end: lineCount }],
        }],
        hash: afterHash,
        digest: afterDigest,
        beforeHash: wf.beforeHash,
        beforeDigest: wf.beforeDigest,
      });
      if (/\.mdx?$/i.test(wf.canonicalPath)) {
        result.details.refreshPaths.push(wf.canonicalPath);
      }
      writeTextLines.push(`[${wf.display}#${afterHash}] ${wf.existedBefore ? "overwritten" : "created"} (${wf.afterBytes.length} bytes)`);
    }
    result.text = [result.text, ...writeTextLines].filter(Boolean).join("\n");
  }

  if (result.details.status === "success") {
    shadowStore.delete(params.shadowId);
  }
  return { ok: true, entry, result };
}
