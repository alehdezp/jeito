// Compiled Conjunctive Strategy Runtime & Out-of-Context Live Circuit-Breaker.
// Evaluates >=2-signal behavioral strategies against SignalSnapshot, routes through
// the Single-Slot Hook Arbiter, logs telemetry out-of-context to
// ~/.pi/navigation/telemetry/{strategy-events.jsonl,strategy-circuit-state.json},
// and demotes noisy/harmful strategies from active -> shadow_log (0 tokens injected).

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_ACTIVE_BEHAVIORAL_HOOKS,
  clampCueText,
  type HookArbiter,
  type HookCandidate,
  type HookPhase,
  type HookTier,
} from "./hook-arbiter.ts";
import type { SignalSnapshot } from "./signal-bus.ts";

export const STRATEGY_CUSTOM_TYPE = "jeito.strategy";
export const CIRCUIT_DEGRADED_MIN_FIRES = 10;
export const CIRCUIT_DEGRADED_MAX_RATE = 0.05;
export const CIRCUIT_ACTED_MIN_FIRES = 15;
export const CIRCUIT_ACTED_MIN_RATE = 0.35;

export type StrategyMode = "active" | "shadow_log" | "disabled";

export interface StrategyCondition {
  signal: string;
  value: string | number | boolean;
}

export interface StrategyDefinition {
  id: string;
  version: number;
  mode: StrategyMode;
  phase: HookPhase;
  tier: HookTier;
  confidence: number;
  priority: number;
  dedupe_key: string;
  when: {
    all: StrategyCondition[];
  };
  payload: string;
  positive_signal: string;
  degradation_signal: string;
  resolve_signal?: string;
  sourceFile?: string;
}

export interface CompiledStrategiesArtifact {
  schemaVersion: number;
  compiledAt: string;
  digest: string;
  activeCount: number;
  strategies: StrategyDefinition[];
}

export interface StrategyTelemetryEvent {
  ts: number;
  sessionId: string;
  strategyId: string;
  phase: HookPhase;
  mode: StrategyMode;
  kind: "fired" | "shadow_fired" | "outcome";
  actedOn?: boolean;
  resolved?: boolean;
  degraded?: boolean;
  targetHash?: string;
}

export interface StrategyCircuitEntry {
  strategyId: string;
  mode: StrategyMode;
  fires: number;
  outcomes: number;
  actedOnCount: number;
  actedAndResolvedCount: number;
  degradedCount: number;
  pActedOn: number;
  pActedAndResolved: number;
  pDegraded: number;
  netCausalLift: number;
  trippedReason?: string;
  updatedAt: string;
}

export interface CircuitBreakerState {
  schemaVersion: number;
  updatedAt: string;
  activeCap: number;
  strategies: Record<string, StrategyCircuitEntry>;
}

function parseScalarValue(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n");
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function stripYamlComment(rawLine: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (ch === "\\" && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(rawLine[i - 1]!))) {
      return rawLine.slice(0, i).trimEnd();
    }
  }
  return rawLine;
}

/**
 * Dependency-free parser for `config/strategies/*.yaml` strategy files.
 */
export function parseStrategyYaml(yamlText: string, sourceFile?: string): StrategyDefinition {
  const lines = String(yamlText ?? "").replace(/\r\n?/g, "\n").split("\n");
  const root: Record<string, unknown> = {};
  const conditions: StrategyCondition[] = [];
  let inWhen = false;
  let inAll = false;
  let currentCond: Partial<StrategyCondition> | null = null;

  const flushCond = () => {
    if (currentCond && typeof currentCond.signal === "string" && currentCond.value !== undefined) {
      conditions.push({ signal: currentCond.signal, value: currentCond.value });
    }
    currentCond = null;
  };

  for (const rawLine of lines) {
    const line = stripYamlComment(rawLine);
    if (!line.trim() || /^\s*#/.test(rawLine)) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (indent === 0) {
      flushCond();
      inWhen = false;
      inAll = false;
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!m) continue;
      const key = m[1]!;
      const rest = m[2]!.trim();
      if (key === "when" && !rest) {
        inWhen = true;
      } else {
        root[key] = parseScalarValue(rest);
      }
      continue;
    }

    if (inWhen && indent >= 2) {
      if (/^all\s*:\s*$/.test(trimmed)) {
        inAll = true;
        continue;
      }
      if (inAll) {
        if (trimmed.startsWith("- ")) {
          flushCond();
          currentCond = {};
          const itemRest = trimmed.slice(2).trim();
          const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(itemRest);
          if (kv) {
            if (kv[1] === "signal") currentCond.signal = String(parseScalarValue(kv[2]!));
            if (kv[1] === "value") currentCond.value = parseScalarValue(kv[2]!);
          }
          continue;
        }
        const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(trimmed);
        if (kv && currentCond) {
          if (kv[1] === "signal") currentCond.signal = String(parseScalarValue(kv[2]!));
          if (kv[1] === "value") currentCond.value = parseScalarValue(kv[2]!);
        }
      }
    }
  }
  flushCond();

  const tierNum = Number(root.tier ?? 1);
  const tier: HookTier = tierNum === 0 ? 0 : tierNum === 2 ? 2 : 1;
  const phase: HookPhase = root.phase === "agent_before_settle" ? "agent_before_settle" : "tool_result";
  const rawMode = String(root.mode ?? root.status ?? "active");
  const mode: StrategyMode =
    rawMode === "shadow_log" ? "shadow_log" : rawMode === "disabled" ? "disabled" : "active";

  return {
    id: String(root.id ?? "").trim(),
    version: Number(root.version ?? 1),
    mode,
    phase,
    tier,
    confidence: Number(root.confidence ?? (tier === 2 ? 0.9 : 0.85)),
    priority: Number(root.priority ?? (tier === 2 ? 20 : 10)),
    dedupe_key: String(root.dedupe_key ?? root.id ?? "").trim(),
    when: { all: conditions },
    payload: String(root.payload ?? "").trim(),
    positive_signal: String(root.positive_signal ?? "").trim(),
    degradation_signal: String(root.degradation_signal ?? "").trim(),
    resolve_signal: typeof root.resolve_signal === "string" ? root.resolve_signal.trim() : undefined,
    ...(sourceFile ? { sourceFile } : {}),
  };
}

export function loadStrategyYamlDir(dirPath: string): StrategyDefinition[] {
  if (!existsSync(dirPath)) return [];
  const files = readdirSync(dirPath)
    .filter((f) => /\.ya?ml$/i.test(f))
    .sort();
  return files.map((file) => {
    const full = join(dirPath, file);
    return parseStrategyYaml(readFileSync(full, "utf8"), file);
  });
}

export function resolveDefaultCompiledStrategiesPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "compiled-strategies.json");
}

export function resolveDefaultStrategiesYamlDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../config/strategies");
}

export function loadCompiledStrategies(opts: {
  compiledPath?: string;
  yamlDir?: string;
} = {}): StrategyDefinition[] {
  const compiledPath = opts.compiledPath ?? resolveDefaultCompiledStrategiesPath();
  if (existsSync(compiledPath)) {
    try {
      const parsed = JSON.parse(readFileSync(compiledPath, "utf8")) as CompiledStrategiesArtifact;
      if (Array.isArray(parsed?.strategies) && parsed.strategies.length > 0) {
        return parsed.strategies;
      }
    } catch {
      // Fall back to YAML directory below if compiled JSON is malformed.
    }
  }
  return loadStrategyYamlDir(opts.yamlDir ?? resolveDefaultStrategiesYamlDir());
}

/**
 * Evaluate one conjunctive condition against a SignalSnapshot.
 */
export function evaluateCondition(cond: StrategyCondition, snap: SignalSnapshot): boolean {
  const sig = cond.signal;
  const val = cond.value;

  switch (sig) {
    case "script_lines_gte":
      return (snap.lastScriptTool === "codemode" || snap.lastScriptTool === "bash")
        && snap.lastScriptLines >= Number(val);
    case "script_jaccard_gte":
      return snap.lastScriptMaxJaccard >= Number(val);
    case "used_patch_or_saved_id":
      return snap.lastScriptUsedPatchOrId === Boolean(val);
    case "codemode_cell_lines_gte":
      return snap.lastToolName === "codemode" && snap.lastCodemodeCellLines >= Number(val);
    case "early_line_failure_streak_gte":
      return snap.lastToolName === "codemode"
        && snap.lastToolIsError
        && snap.earlyLineFailureStreak >= Number(val);
    case "large_mutation_sloc_gte": {
      const writeThreshold = Number(val);
      const editDeltaThreshold = Math.max(100, writeThreshold - 30);
      return (
        (snap.lastToolName === "write" && snap.lastMutationLines >= writeThreshold)
        || (snap.lastToolName === "edit" && snap.lastEditDeltaSloc >= editDeltaThreshold)
      );
    }
    case "saved_probes_eq":
      return snap.savedProbesCount === Number(val);
    case "thinking_chars_with_fork_gte":
      return snap.lastThinkingHasFork && snap.lastThinkingChars >= Number(val);
    case "thinking_chars_gte":
      return snap.lastThinkingChars >= Number(val);
    case "runtime_probes_before_tool_eq":
      return snap.runtimeProbesBeforeTool === Number(val);
    case "runtime_probes_run_eq":
      return snap.runtimeProbesRun === Number(val);
    case "multi_section_spec_in_context":
      return snap.multiSectionSpecInContext === Boolean(val);
    case "has_mutated_files":
      return (snap.mutatedFileCount > 0) === Boolean(val);
    case "unprobed_thinking_fork_before_closeout":
      return snap.unprobedThinkingForkBeforeCloseout === Boolean(val);
    case "probes_since_fork_eq":
      return snap.probesSinceFork === Number(val);
    case "non_test_mutation":
      return (snap.lastToolName === "edit" || snap.lastToolName === "write")
        && snap.lastMutationIsNonTest === Boolean(val);
    case "keyhole_ratio_lt":
      return snap.lastMutatedFileKeyholeRatio < Number(val);
    case "rising_complexity_or_clone_edits_gte":
      return (
        snap.lastToolName === "edit"
        && snap.lastMutatedFileEditCount >= Number(val)
        && (snap.lastMutatedFileComplexityDelta >= 6 || snap.lastMutatedFileCloneBlocks >= 2)
      );
    default:
      return false;
  }
}

export function evaluateStrategyMatch(strategy: StrategyDefinition, snap: SignalSnapshot): boolean {
  if (!strategy.when?.all || strategy.when.all.length < 2) return false;
  return strategy.when.all.every((c) => evaluateCondition(c, snap));
}

export function renderStrategyPayload(template: string, snap: SignalSnapshot): string {
  const vars: Record<string, string> = {
    jaccard_pct: String(Math.round(snap.lastScriptMaxJaccard * 100)),
    matched_cell: snap.lastScriptMatchedCell || (snap.lastScriptTool === "bash" ? "sh-1" : "cm-1"),
    script_lines: String(snap.lastScriptLines),
    early_line_failure_streak: String(snap.earlyLineFailureStreak),
    last_error_line: String(snap.lastCodemodeErrorLine),
    cell_lines: String(snap.lastCodemodeCellLines),
    mutation_sloc: String(Math.max(snap.lastMutationLines, snap.lastEditDeltaSloc)),
    thinking_k: (snap.lastThinkingChars / 1000).toFixed(1),
    mutated_summary: snap.mutatedFilesList.slice(0, 3).join(", ") || "mutated files",
    target_file: snap.lastToolTargetPath || "target file",
    file_edit_count: String(snap.lastMutatedFileEditCount),
    keyhole_pct: String(Math.round(snap.lastMutatedFileKeyholeRatio * 100)),
    complexity_delta: String(snap.lastMutatedFileComplexityDelta),
    clone_blocks: String(snap.lastMutatedFileCloneBlocks),
  };
  const rendered = String(template ?? "").replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, k) => vars[k] ?? "");
  return clampCueText(rendered);
}

// ---------------------------------------------------------------------------
// Out-of-Context Live Circuit Breaker
// ---------------------------------------------------------------------------

export function resolveTelemetryDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim()) return resolve(overrideDir.trim());
  const navHome = process.env.JEITO_NAVIGATION_HOME?.trim() || join(homedir(), ".pi", "navigation");
  return join(navHome, "telemetry");
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
}

export function computeNetCausalLift(pActedAndResolved: number, pDegraded: number): number {
  return Number((pActedAndResolved - 3.0 * pDegraded).toFixed(4));
}

export function recomputeCircuitBreakerState(
  eventsPath: string,
  statePath: string,
  declaredStrategies: readonly StrategyDefinition[],
): CircuitBreakerState {
  const counts = new Map<
    string,
    { fires: number; outcomes: number; actedOn: number; actedAndResolved: number; degraded: number }
  >();

  for (const s of declaredStrategies) {
    counts.set(s.id, { fires: 0, outcomes: 0, actedOn: 0, actedAndResolved: 0, degraded: 0 });
  }

  if (existsSync(eventsPath)) {
    const rawLines = readFileSync(eventsPath, "utf8").split(/\r?\n/).filter(Boolean);
    // Rolling window of last 500 telemetry events
    const recentLines = rawLines.slice(-500);
    for (const line of recentLines) {
      let ev: StrategyTelemetryEvent;
      try {
        ev = JSON.parse(line) as StrategyTelemetryEvent;
      } catch {
        continue;
      }
      if (!ev?.strategyId) continue;
      let acc = counts.get(ev.strategyId);
      if (!acc) {
        acc = { fires: 0, outcomes: 0, actedOn: 0, actedAndResolved: 0, degraded: 0 };
        counts.set(ev.strategyId, acc);
      }
      if (ev.kind === "fired") {
        acc.fires += 1;
      } else if (ev.kind === "outcome") {
        acc.outcomes += 1;
        if (ev.actedOn) acc.actedOn += 1;
        if (ev.actedOn && ev.resolved) acc.actedAndResolved += 1;
        if (ev.degraded) acc.degraded += 1;
      }
    }
  }

  const now = new Date().toISOString();
  const entries: Record<string, StrategyCircuitEntry> = {};
  let activeUsed = 0;

  for (const s of declaredStrategies) {
    const acc = counts.get(s.id) ?? { fires: 0, outcomes: 0, actedOn: 0, actedAndResolved: 0, degraded: 0 };
    const denom = Math.max(acc.fires, acc.outcomes);
    const pActedOn = denom > 0 ? Number((acc.actedOn / denom).toFixed(4)) : 1;
    const pActedAndResolved = denom > 0 ? Number((acc.actedAndResolved / denom).toFixed(4)) : 1;
    const pDegraded = denom > 0 ? Number((acc.degraded / denom).toFixed(4)) : 0;
    const netCausalLift = computeNetCausalLift(pActedAndResolved, pDegraded);

    let mode: StrategyMode = s.mode;
    let trippedReason: string | undefined;

    if (mode === "active") {
      if (denom >= CIRCUIT_DEGRADED_MIN_FIRES && pDegraded > CIRCUIT_DEGRADED_MAX_RATE) {
        mode = "shadow_log";
        trippedReason = `P(degraded)=${pDegraded} > ${CIRCUIT_DEGRADED_MAX_RATE} over ${denom} fires`;
      } else if (denom >= CIRCUIT_ACTED_MIN_FIRES && pActedOn < CIRCUIT_ACTED_MIN_RATE) {
        mode = "shadow_log";
        trippedReason = `P(actedOn)=${pActedOn} < ${CIRCUIT_ACTED_MIN_RATE} over ${denom} fires`;
      } else if (activeUsed >= MAX_ACTIVE_BEHAVIORAL_HOOKS) {
        mode = "shadow_log";
        trippedReason = `exceeded hard active behavioral hook cap (${MAX_ACTIVE_BEHAVIORAL_HOOKS})`;
      } else {
        activeUsed += 1;
      }
    }

    entries[s.id] = {
      strategyId: s.id,
      mode,
      fires: acc.fires,
      outcomes: acc.outcomes,
      actedOnCount: acc.actedOn,
      actedAndResolvedCount: acc.actedAndResolved,
      degradedCount: acc.degraded,
      pActedOn,
      pActedAndResolved,
      pDegraded,
      netCausalLift,
      ...(trippedReason ? { trippedReason } : {}),
      updatedAt: now,
    };
  }

  const state: CircuitBreakerState = {
    schemaVersion: 1,
    updatedAt: now,
    activeCap: MAX_ACTIVE_BEHAVIORAL_HOOKS,
    strategies: entries,
  };
  try {
    atomicWriteJson(statePath, state);
  } catch {
    // Telemetry persistence must never break live tool flow.
  }
  return state;
}

export interface StrategyEvaluationResult {
  fired: Array<{
    strategyId: string;
    tier: HookTier;
    mode: StrategyMode;
    text: string;
    targetHash: string;
    customType: string;
  }>;
  shadowFired: string[];
  suppressed: Array<{ strategyId: string; reason: string }>;
}

export interface StrategyRuntime {
  getStrategies(): readonly StrategyDefinition[];
  getCircuitState(): CircuitBreakerState;
  getEffectiveMode(strategyId: string): StrategyMode;
  evaluateToolResult(
    snap: SignalSnapshot,
    arbiter: HookArbiter,
    opts?: {
      sessionId?: string;
      rawEvent?: Record<string, unknown> | null;
      rawCtx?: Record<string, unknown> | null;
    },
  ): StrategyEvaluationResult;
  evaluateBeforeSettle(
    snap: SignalSnapshot,
    arbiter: HookArbiter,
    opts?: {
      sessionId?: string;
      rawEvent?: Record<string, unknown> | null;
      rawCtx?: Record<string, unknown> | null;
    },
  ): StrategyEvaluationResult;
  recordOutcome(
    strategyId: string,
    outcome: { actedOn: boolean; resolved: boolean; degraded: boolean; sessionId?: string },
  ): CircuitBreakerState;
  observeResolution(snap: SignalSnapshot): void;
  isStrategyResolved(strategyId: string): boolean;
  isResolvedStrategyMessage(msg: any): boolean;
  resetSession(): void;
}

const FILE_LEVEL_STRATEGY_SIGNALS = new Set([
  "non_test_mutation",
  "keyhole_ratio_lt",
  "rising_complexity_or_clone_edits_gte",
  "large_mutation_sloc_gte",
]);

function canonicalLatchFilePath(rawPath: string): string {
  return String(rawPath ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/");
}

function isFileLevelStrategy(def: StrategyDefinition, snap: SignalSnapshot): boolean {
  if (def.when.all.some((c) => FILE_LEVEL_STRATEGY_SIGNALS.has(c.signal))) return true;
  if (def.phase === "tool_result" && (snap.lastToolName === "edit" || snap.lastToolName === "write") && Boolean(snap.lastToolTargetPath)) {
    return true;
  }
  return false;
}

export function createStrategyRuntime(opts: {
  strategies?: readonly StrategyDefinition[];
  compiledPath?: string;
  yamlDir?: string;
  telemetryDir?: string;
  disableDiskTelemetry?: boolean;
} = {}): StrategyRuntime {
  const strategies = opts.strategies ? [...opts.strategies] : loadCompiledStrategies({
    compiledPath: opts.compiledPath,
    yamlDir: opts.yamlDir,
  });
  const disableDisk = opts.disableDiskTelemetry === true;
  const telemetryDir = resolveTelemetryDir(opts.telemetryDir);
  const eventsPath = join(telemetryDir, "strategy-events.jsonl");
  const statePath = join(telemetryDir, "strategy-circuit-state.json");

  let circuitState: CircuitBreakerState = disableDisk
    ? recomputeInMemoryState(strategies)
    : loadOrInitCircuitState(eventsPath, statePath, strategies);

  const firedInSession = new Set<string>();
  const resolvedInSession = new Set<string>();

  const appendTelemetry = (ev: StrategyTelemetryEvent) => {
    if (disableDisk) return;
    try {
      mkdirSync(telemetryDir, { recursive: true });
      appendFileSync(eventsPath, `${JSON.stringify(ev)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {}
  };

  const getEffectiveMode = (strategyId: string): StrategyMode => {
    const entry = circuitState.strategies[strategyId];
    if (entry) return entry.mode;
    const def = strategies.find((s) => s.id === strategyId);
    return def?.mode ?? "disabled";
  };

  const evaluatePhase = (
    phase: HookPhase,
    snap: SignalSnapshot,
    arbiter: HookArbiter,
    evalOpts: {
      sessionId?: string;
      rawEvent?: Record<string, unknown> | null;
      rawCtx?: Record<string, unknown> | null;
    } = {},
  ): StrategyEvaluationResult => {
    const fired: StrategyEvaluationResult["fired"] = [];
    const shadowFired: string[] = [];
    const suppressed: StrategyEvaluationResult["suppressed"] = [];

    const candidates: Array<{ def: StrategyDefinition; cand: HookCandidate }> = [];
    for (const def of strategies) {
      if (def.phase !== phase) continue;
      const mode = getEffectiveMode(def.id);
      if (mode === "disabled") continue;
      if (!evaluateStrategyMatch(def, snap)) continue;

      const text = renderStrategyPayload(def.payload, snap);
      if (!text) continue;
      const fileLevel = isFileLevelStrategy(def, snap);
      const canonicalFile = fileLevel ? canonicalLatchFilePath(snap.lastToolTargetPath) : "";
      const targetHash =
        phase === "agent_before_settle" && snap.lastThinkingForkExcerpt
          ? `${def.id}:${snap.lastThinkingForkExcerpt.slice(0, 96)}`
          : def.id === "batch-prefix-split"
            ? `${snap.lastCodemodeCellLines}:L${snap.lastCodemodeErrorLine}`
            : fileLevel && canonicalFile
              ? canonicalFile
            : snap.lastToolTargetHash || `${def.id}:${snap.turn}`;
      const dedupeKey = fileLevel ? def.id : (def.dedupe_key || def.id);
      const latchScope: "session" | "wave" = fileLevel ? "wave" : "session";

      if (mode === "shadow_log") {
        shadowFired.push(def.id);
        appendTelemetry({
          ts: Date.now(),
          sessionId: evalOpts.sessionId ?? "default",
          strategyId: def.id,
          phase,
          mode: "shadow_log",
          kind: "shadow_fired",
          targetHash,
        });
        continue;
      }

      candidates.push({
        def,
        cand: {
          id: def.id,
          tier: def.tier,
          phase: def.phase,
          confidence: def.confidence,
          priority: def.priority,
          dedupeKey,
          targetHash,
          latchScope,
          text,
          customType: STRATEGY_CUSTOM_TYPE,
        },
      });
    }

    if (candidates.length === 0) {
      return { fired, shadowFired, suppressed };
    }

    if (phase === "tool_result") {
      const selection = arbiter.selectToolResultWinner(
        candidates.map((c) => c.cand),
        snap.immunity,
        evalOpts.sessionId,
        evalOpts.rawEvent,
        evalOpts.rawCtx,
      );
      for (const d of selection.decisions) {
        if (d.decision.accepted && selection.winner && selection.winner.id === d.id && selection.renderedText) {
          firedInSession.add(d.id);
          resolvedInSession.delete(d.id);
          fired.push({
            strategyId: d.id,
            tier: selection.winner.tier,
            mode: "active",
            text: selection.renderedText,
            targetHash: selection.winner.targetHash,
            customType: STRATEGY_CUSTOM_TYPE,
          });
          appendTelemetry({
            ts: Date.now(),
            sessionId: evalOpts.sessionId ?? "default",
            strategyId: d.id,
            phase,
            mode: "active",
            kind: "fired",
            targetHash: selection.winner.targetHash,
          });
        } else {
          suppressed.push({ strategyId: d.id, reason: d.decision.reason });
        }
      }
      return { fired, shadowFired, suppressed };
    }

    // phase === "agent_before_settle"
    const sorted = [...candidates].sort((a, b) => (b.cand.priority ?? 0) - (a.cand.priority ?? 0));
    for (const item of sorted) {
      const dec = arbiter.claimSettleSlot(
        item.cand,
        snap.immunity,
        evalOpts.sessionId,
        evalOpts.rawEvent,
        evalOpts.rawCtx,
      );
      if (dec.accepted && dec.renderedText) {
        firedInSession.add(item.def.id);
        resolvedInSession.delete(item.def.id);
        fired.push({
          strategyId: item.def.id,
          tier: item.def.tier,
          mode: "active",
          text: dec.renderedText,
          targetHash: item.cand.targetHash,
          customType: STRATEGY_CUSTOM_TYPE,
        });
        appendTelemetry({
          ts: Date.now(),
          sessionId: evalOpts.sessionId ?? "default",
          strategyId: item.def.id,
          phase,
          mode: "active",
          kind: "fired",
          targetHash: item.cand.targetHash,
        });
      } else {
        suppressed.push({ strategyId: item.def.id, reason: dec.reason });
      }
    }
    return { fired, shadowFired, suppressed };
  };

  return {
    getStrategies(): readonly StrategyDefinition[] {
      return strategies;
    },

    getCircuitState(): CircuitBreakerState {
      return circuitState;
    },

    getEffectiveMode,

    evaluateToolResult(snap, arbiter, evalOpts) {
      return evaluatePhase("tool_result", snap, arbiter, evalOpts);
    },

    evaluateBeforeSettle(snap, arbiter, evalOpts) {
      return evaluatePhase("agent_before_settle", snap, arbiter, evalOpts);
    },

    recordOutcome(strategyId, outcome) {
      appendTelemetry({
        ts: Date.now(),
        sessionId: outcome.sessionId ?? "default",
        strategyId,
        phase: strategies.find((s) => s.id === strategyId)?.phase ?? "tool_result",
        mode: getEffectiveMode(strategyId),
        kind: "outcome",
        actedOn: outcome.actedOn,
        resolved: outcome.resolved,
        degraded: outcome.degraded,
      });
      if (!disableDisk) {
        circuitState = recomputeCircuitBreakerState(eventsPath, statePath, strategies);
      }
      return circuitState;
    },

    observeResolution(snap: SignalSnapshot): void {
      if (firedInSession.size === 0) return;
      for (const sId of firedInSession) {
        if (resolvedInSession.has(sId)) continue;
        const def = strategies.find((s) => s.id === sId);
        const rs = def?.resolve_signal;
        if (!rs) continue;
        const resolved =
          (rs === "used_patch_or_saved_id" && snap.lastScriptUsedPatchOrId)
          || (rs === "codemode_success" && snap.lastToolName === "codemode" && !snap.lastToolIsError)
          || (rs === "probe_or_test_passed" && (snap.lastToolName === "codemode" || snap.lastToolName === "bash") && !snap.lastToolIsError && snap.runtimeProbesRun > 0)
          || (rs === "runtime_probe_executed" && snap.runtimeProbesRun > 0)
          || (rs === "verification_run_after_fork" && snap.probesSinceFork > 0)
          || (rs === "broad_read_or_refactor_executed" && snap.lastToolName === "read" && snap.lastMutatedFileKeyholeRatio >= 0.30);
        if (resolved) {
          resolvedInSession.add(sId);
        }
      }
    },

    isStrategyResolved(strategyId: string): boolean {
      return resolvedInSession.has(strategyId);
    },

    isResolvedStrategyMessage(msg: any): boolean {
      if (!msg || typeof msg !== "object") return false;
      const customType = msg.customType ?? msg.message?.customType;
      if (customType !== STRATEGY_CUSTOM_TYPE) return false;
      const sid = msg.strategyId ?? msg.details?.strategyId ?? msg.message?.strategyId ?? msg.message?.details?.strategyId;
      if (typeof sid === "string" && resolvedInSession.has(sid)) return true;
      if (msg.resolved === true || msg.message?.resolved === true) return true;
      return false;
    },

    resetSession(): void {
      firedInSession.clear();
      resolvedInSession.clear();
    },
  };
}

function recomputeInMemoryState(strategies: readonly StrategyDefinition[]): CircuitBreakerState {
  const now = new Date().toISOString();
  const entries: Record<string, StrategyCircuitEntry> = {};
  let activeUsed = 0;
  for (const s of strategies) {
    let mode: StrategyMode = s.mode;
    let trippedReason: string | undefined;
    if (mode === "active") {
      if (activeUsed >= MAX_ACTIVE_BEHAVIORAL_HOOKS) {
        mode = "shadow_log";
        trippedReason = `exceeded hard active behavioral hook cap (${MAX_ACTIVE_BEHAVIORAL_HOOKS})`;
      } else {
        activeUsed += 1;
      }
    }
    entries[s.id] = {
      strategyId: s.id,
      mode,
      fires: 0,
      outcomes: 0,
      actedOnCount: 0,
      actedAndResolvedCount: 0,
      degradedCount: 0,
      pActedOn: 1,
      pActedAndResolved: 1,
      pDegraded: 0,
      netCausalLift: 1,
      ...(trippedReason ? { trippedReason } : {}),
      updatedAt: now,
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: now,
    activeCap: MAX_ACTIVE_BEHAVIORAL_HOOKS,
    strategies: entries,
  };
}

function loadOrInitCircuitState(
  eventsPath: string,
  statePath: string,
  strategies: readonly StrategyDefinition[],
): CircuitBreakerState {
  if (existsSync(eventsPath)) {
    return recomputeCircuitBreakerState(eventsPath, statePath, strategies);
  }
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, "utf8")) as CircuitBreakerState;
      if (parsed && typeof parsed === "object" && parsed.strategies) {
        // Ensure all declared strategies exist and respect hard active cap
        let activeUsed = 0;
        for (const s of strategies) {
          if (!parsed.strategies[s.id]) {
            const mode: StrategyMode =
              s.mode === "active" && activeUsed >= MAX_ACTIVE_BEHAVIORAL_HOOKS ? "shadow_log" : s.mode;
            parsed.strategies[s.id] = {
              strategyId: s.id,
              mode,
              fires: 0,
              outcomes: 0,
              actedOnCount: 0,
              actedAndResolvedCount: 0,
              degradedCount: 0,
              pActedOn: 1,
              pActedAndResolved: 1,
              pDegraded: 0,
              netCausalLift: 1,
              updatedAt: new Date().toISOString(),
            };
          }
          if (parsed.strategies[s.id]!.mode === "active") {
            if (activeUsed >= MAX_ACTIVE_BEHAVIORAL_HOOKS) {
              parsed.strategies[s.id]!.mode = "shadow_log";
            } else {
              activeUsed += 1;
            }
          }
        }
        return parsed;
      }
    } catch {}
  }
  return recomputeInMemoryState(strategies);
}
