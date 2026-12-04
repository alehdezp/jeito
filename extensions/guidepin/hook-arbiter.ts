// Central Single-Slot Hook Arbiter (`Symbol.for("pi.jeito.hookArbiter.v1")`)
// Enforces the 6 Hard Anti-Degradation Breakers fleet-wide across guidepin hooks & strategies:
//   1. Single-slot cap (Tier-2 behavioral/strategy nudges ONLY): <=1 Tier-2 behavioral nudge per
//      tool_result (<=4 lines, <=320 chars) and <=1 agent_before_settle continuation per user turn.
//      Tier-1 deterministic factual data passes through without consuming the Tier-2 slot.
//   2. Leverage Ladder: Tier 0 (silent) > Tier 1 (deterministic factual data, pass-through)
//      > Tier 2 (high-confidence mechanical witness >=0.90 required).
//   3. Golden-Turn & Mid-Batch Immunity: suppress Tier-2 cues when >=2 parallel tool calls are
//      in flight, mid-edit batch, or within 2 turns of refs/lsp_validate/verify.
//   4. 1-Shot Latch: (dedupeKey, targetHash) per session, or per wave (`latchScope: "wave"`) for
//      file-level strategies latched on (strategyId, canonicalFilePath).
//   5. Lineage Isolation: child events (JEITO_LINEAGE_PARENT_SESSION / dispatchedBy) never fire parent hooks.
//   6. Hard Active-Hook Cap & Clean Turn/Session Lifecycle Resets.

export const HOOK_ARBITER_SYMBOL = Symbol.for("pi.jeito.hookArbiter.v1");

export const MAX_CUE_LINES = 4;
export const MAX_CUE_CHARS = 320;
export const TIER2_MIN_CONFIDENCE = 0.9;
export const MAX_ACTIVE_BEHAVIORAL_HOOKS = 8;

export type HookTier = 0 | 1 | 2;
export type HookPhase = "tool_result" | "agent_before_settle";

export interface HookCandidate {
  id: string;
  tier: HookTier;
  phase: HookPhase;
  /** Confidence in [0, 1]. Tier 2 strictly requires >= 0.90 mechanical witness. */
  confidence: number;
  /** Priority tie-breaker when competing for the single visible slot (higher wins). */
  priority?: number;
  /** Deduplication namespace for the 1-shot (dedupeKey, targetHash) latch. */
  dedupeKey: string;
  /** Target hash / fingerprint (e.g. file hash, cell id, error fingerprint). */
  targetHash: string;
  /** Latch lifetime: "session" (default) or "wave" (resets on onUserTurn, used for file-level (strategyId, canonicalFilePath) latches). */
  latchScope?: "session" | "wave";
  /** Compact cue text (automatically normalized to <=4 lines, <=320 chars for tool_result). */
  text: string;
  /** True for hard mechanical gates (e.g. completion-claim-gate) that bypass golden-turn immunity on settle. */
  isMechanicalGate?: boolean;
  /** Optional customType when emitted as a custom_message (defaults to "jeito.strategy"). */
  customType?: string;
}

export interface HookImmunityContext {
  inFlightParallelCalls: number;
  midEditBatch: boolean;
  turnsSinceVerifyOrGraph: number;
  isChildLineage?: boolean;
}

export interface HookDecision {
  accepted: boolean;
  reason:
    | "accepted"
    | "tier0_silent"
    | "lineage_isolated"
    | "tier2_low_confidence"
    | "golden_turn_immune"
    | "latched_dedupe"
    | "slot_occupied"
    | "settle_budget_exhausted"
    | "empty_text";
  renderedText?: string;
}

export interface HookArbiterStats {
  acceptedToolCues: number;
  acceptedSettleContinuations: number;
  suppressedBySlotCap: number;
  suppressedByImmunity: number;
  suppressedByLatch: number;
  suppressedByLineage: number;
  suppressedByConfidence: number;
  suppressedTier0: number;
  latchedCount: number;
}

/**
 * Clamp a tool_result strategy/advisory cue to <=4 lines and <=320 characters.
 */
export function clampCueText(raw: string, maxLines = MAX_CUE_LINES, maxChars = MAX_CUE_CHARS): string {
  const normalized = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!normalized) return "";
  const lines = normalized
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l, i, arr) => l.length > 0 || (i > 0 && i < arr.length - 1))
    .slice(0, maxLines);
  let joined = lines.join("\n").trim();
  if (joined.length > maxChars) {
    joined = `${joined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  }
  return joined;
}

/**
 * Detect whether an event originates from a child subagent lineage rather than the active parent session.
 */
export function isChildLineageEvent(
  event?: Record<string, unknown> | null,
  ctx?: Record<string, unknown> | null,
  currentSessionId?: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const ev = event && typeof event === "object" ? event : {};
  const c = ctx && typeof ctx === "object" ? ctx : {};

  // Explicit child attribution tags on the event
  const dispatchedBy = typeof ev.dispatchedBy === "string" ? ev.dispatchedBy.trim() : "";
  if (dispatchedBy && currentSessionId && dispatchedBy !== currentSessionId) return true;
  if (dispatchedBy && !currentSessionId) return true;

  const childSessionId = typeof ev.childSessionId === "string" ? ev.childSessionId.trim() : "";
  if (childSessionId && (!currentSessionId || childSessionId !== currentSessionId)) return true;

  const eventParent = typeof ev.lineageParentSession === "string" ? ev.lineageParentSession.trim() : "";
  if (eventParent && currentSessionId && eventParent === currentSessionId) {
    // Child event referencing this parent session must NEVER fire parent hooks.
    return true;
  }

  // Context/env lineage check: if JEITO_LINEAGE_PARENT_SESSION is set on an event/env
  // and matches the current parent session, suppress parent-side firing.
  const ctxParent = typeof c.lineageParentSession === "string" ? c.lineageParentSession.trim() : "";
  if (ctxParent && currentSessionId && ctxParent === currentSessionId) return true;

  const envParent = typeof env.JEITO_LINEAGE_PARENT_SESSION === "string"
    ? env.JEITO_LINEAGE_PARENT_SESSION.trim()
    : "";
  if (envParent && currentSessionId && envParent === currentSessionId) return true;

  if (ev.isChildEvent === true || ev.fromSubagent === true) return true;
  return false;
}

export interface HookArbiter {
  readonly symbol: typeof HOOK_ARBITER_SYMBOL;
  reset(sessionId?: string): void;
  onUserTurn(sessionId?: string): void;
  beginToolResult(toolCallId?: string, sessionId?: string): void;
  evaluateToolCandidate(
    candidate: HookCandidate,
    immunity: HookImmunityContext,
    currentSessionId?: string,
    rawEvent?: Record<string, unknown> | null,
    rawCtx?: Record<string, unknown> | null,
  ): HookDecision;
  selectToolResultWinner(
    candidates: readonly HookCandidate[],
    immunity: HookImmunityContext,
    currentSessionId?: string,
    rawEvent?: Record<string, unknown> | null,
    rawCtx?: Record<string, unknown> | null,
  ): { winner: HookCandidate | null; renderedText: string | null; decisions: Array<{ id: string; decision: HookDecision }> };
  claimSettleSlot(
    candidate: HookCandidate,
    immunity: HookImmunityContext,
    currentSessionId?: string,
    rawEvent?: Record<string, unknown> | null,
    rawCtx?: Record<string, unknown> | null,
  ): HookDecision;
  hasSettledThisTurn(sessionId?: string): boolean;
  hasToolSlotUsed(sessionId?: string): boolean;
  isLatched(dedupeKey: string, targetHash: string, sessionId?: string): boolean;
  clearLatch(dedupeKey: string, targetHash?: string, sessionId?: string): void;
  getStats(): HookArbiterStats;
}

const DEFAULT_ARBITER_SESSION = "__default__";

function normalizeArbiterSessionId(sessionId?: string): string {
  return typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : DEFAULT_ARBITER_SESSION;
}

export function createHookArbiter(opts: { env?: NodeJS.ProcessEnv } = {}): HookArbiter {
  const env = opts.env ?? process.env;
  const latched = new Set<string>();
  const waveLatched = new Set<string>();
  const settleUsedBySession = new Set<string>();
  const toolSlotUsedBySession = new Set<string>();
  let currentToolCallKey = "";

  const stats: HookArbiterStats = {
    acceptedToolCues: 0,
    acceptedSettleContinuations: 0,
    suppressedBySlotCap: 0,
    suppressedByImmunity: 0,
    suppressedByLatch: 0,
    suppressedByLineage: 0,
    suppressedByConfidence: 0,
    suppressedTier0: 0,
    latchedCount: 0,
  };

  const latchKey = (dedupeKey: string, targetHash: string, sessionId?: string) =>
    `${normalizeArbiterSessionId(sessionId)}::${String(dedupeKey).trim()}::${String(targetHash || "_").trim()}`;

  const isGoldenTurnImmune = (candidate: HookCandidate, immunity: HookImmunityContext): boolean => {
    if (candidate.tier !== 2) return false;
    if (candidate.isMechanicalGate) return false;
    // Golden-Turn & Mid-Batch Immunity protects active in-flight tool_result bursts;
    // at agent_before_settle the agent has already stopped calling tools.
    if (candidate.phase === "agent_before_settle") return false;
    if (immunity.inFlightParallelCalls >= 2) return true;
    if (immunity.midEditBatch) return true;
    if (
      typeof immunity.turnsSinceVerifyOrGraph === "number"
      && Number.isFinite(immunity.turnsSinceVerifyOrGraph)
      && immunity.turnsSinceVerifyOrGraph >= 0
      && immunity.turnsSinceVerifyOrGraph <= 2
    ) {
      return true;
    }
    return false;
  };

  const checkCommonBreakers = (
    candidate: HookCandidate,
    immunity: HookImmunityContext,
    currentSessionId?: string,
    rawEvent?: Record<string, unknown> | null,
    rawCtx?: Record<string, unknown> | null,
  ): HookDecision | null => {
    if (immunity.isChildLineage || isChildLineageEvent(rawEvent, rawCtx, currentSessionId, env)) {
      stats.suppressedByLineage += 1;
      return { accepted: false, reason: "lineage_isolated" };
    }
    if (candidate.tier === 0) {
      stats.suppressedTier0 += 1;
      return { accepted: false, reason: "tier0_silent" };
    }
    if (candidate.tier === 2 && (!Number.isFinite(candidate.confidence) || candidate.confidence < TIER2_MIN_CONFIDENCE)) {
      stats.suppressedByConfidence += 1;
      return { accepted: false, reason: "tier2_low_confidence" };
    }
    if (isGoldenTurnImmune(candidate, immunity)) {
      stats.suppressedByImmunity += 1;
      return { accepted: false, reason: "golden_turn_immune" };
    }
    const lk = latchKey(candidate.dedupeKey, candidate.targetHash, currentSessionId);
    if (latched.has(lk) || waveLatched.has(lk)) {
      stats.suppressedByLatch += 1;
      return { accepted: false, reason: "latched_dedupe" };
    }
    return null;
  };

  return {
    symbol: HOOK_ARBITER_SYMBOL,

    reset(sessionId?: string): void {
      if (typeof sessionId === "string" && sessionId.trim()) {
        const sk = normalizeArbiterSessionId(sessionId);
        const prefix = `${sk}::`;
        for (const k of Array.from(latched)) {
          if (k.startsWith(prefix)) latched.delete(k);
        }
        for (const k of Array.from(waveLatched)) {
          if (k.startsWith(prefix)) waveLatched.delete(k);
        }
        settleUsedBySession.delete(sk);
        toolSlotUsedBySession.delete(sk);
        stats.latchedCount = latched.size + waveLatched.size;
        return;
      }
      latched.clear();
      waveLatched.clear();
      settleUsedBySession.clear();
      toolSlotUsedBySession.clear();
      currentToolCallKey = "";
      stats.acceptedToolCues = 0;
      stats.acceptedSettleContinuations = 0;
      stats.suppressedBySlotCap = 0;
      stats.suppressedByImmunity = 0;
      stats.suppressedByLatch = 0;
      stats.suppressedByLineage = 0;
      stats.suppressedByConfidence = 0;
      stats.suppressedTier0 = 0;
      stats.latchedCount = 0;
    },

    onUserTurn(sessionId?: string): void {
      if (typeof sessionId === "string" && sessionId.trim()) {
        const sk = normalizeArbiterSessionId(sessionId);
        const prefix = `${sk}::`;
        for (const k of Array.from(waveLatched)) {
          if (k.startsWith(prefix)) waveLatched.delete(k);
        }
        settleUsedBySession.delete(sk);
        toolSlotUsedBySession.delete(sk);
        stats.latchedCount = latched.size + waveLatched.size;
        return;
      }
      waveLatched.clear();
      stats.latchedCount = latched.size + waveLatched.size;
      settleUsedBySession.clear();
      toolSlotUsedBySession.clear();
      currentToolCallKey = "";
    },

    beginToolResult(toolCallId?: string, sessionId?: string): void {
      const sk = normalizeArbiterSessionId(sessionId);
      toolSlotUsedBySession.delete(sk);
      currentToolCallKey = String(toolCallId ?? "");
    },

    evaluateToolCandidate(
      candidate: HookCandidate,
      immunity: HookImmunityContext,
      currentSessionId?: string,
      rawEvent?: Record<string, unknown> | null,
      rawCtx?: Record<string, unknown> | null,
    ): HookDecision {
      const sk = normalizeArbiterSessionId(currentSessionId);
      // Reserve single-slot arbitration strictly for Tier-2 behavioral/strategy nudges.
      // Tier-1 deterministic factual data passes through without consuming the Tier-2 slot.
      if (candidate.tier === 2 && toolSlotUsedBySession.has(sk)) {
        stats.suppressedBySlotCap += 1;
        return { accepted: false, reason: "slot_occupied" };
      }
      const blocked = checkCommonBreakers(candidate, immunity, currentSessionId, rawEvent, rawCtx);
      if (blocked) return blocked;
      const renderedText = clampCueText(candidate.text);
      if (!renderedText) return { accepted: false, reason: "empty_text" };

      if (candidate.tier === 2) {
        toolSlotUsedBySession.add(sk);
      }
      const lk = latchKey(candidate.dedupeKey, candidate.targetHash, currentSessionId);
      if (candidate.latchScope === "wave") {
        waveLatched.add(lk);
      } else {
        latched.add(lk);
      }
      stats.latchedCount = latched.size + waveLatched.size;
      stats.acceptedToolCues += 1;
      void currentToolCallKey;
      return { accepted: true, reason: "accepted", renderedText };
    },

    selectToolResultWinner(
      candidates: readonly HookCandidate[],
      immunity: HookImmunityContext,
      currentSessionId?: string,
      rawEvent?: Record<string, unknown> | null,
      rawCtx?: Record<string, unknown> | null,
    ): { winner: HookCandidate | null; renderedText: string | null; decisions: Array<{ id: string; decision: HookDecision }> } {
      // Order by Leverage Ladder & explicit priority:
      // Mechanical gates first, then higher priority, then Tier 1 factual vs Tier 2 witness by confidence.
      const ordered = [...candidates].sort((a, b) => {
        const aGate = a.isMechanicalGate ? 1 : 0;
        const bGate = b.isMechanicalGate ? 1 : 0;
        if (aGate !== bGate) return bGate - aGate;
        const aPrio = a.priority ?? (a.tier === 2 ? 20 : a.tier === 1 ? 10 : 0);
        const bPrio = b.priority ?? (b.tier === 2 ? 20 : b.tier === 1 ? 10 : 0);
        if (aPrio !== bPrio) return bPrio - aPrio;
        return (b.confidence ?? 0) - (a.confidence ?? 0);
      });

      const decisions: Array<{ id: string; decision: HookDecision }> = [];
      let winner: HookCandidate | null = null;
      let renderedText: string | null = null;

      for (const cand of ordered) {
        const decision = this.evaluateToolCandidate(cand, immunity, currentSessionId, rawEvent, rawCtx);
        decisions.push({ id: cand.id, decision });
        if (decision.accepted && !winner) {
          winner = cand;
          renderedText = decision.renderedText ?? null;
        }
      }

      return { winner, renderedText, decisions };
    },

    claimSettleSlot(
      candidate: HookCandidate,
      immunity: HookImmunityContext,
      currentSessionId?: string,
      rawEvent?: Record<string, unknown> | null,
      rawCtx?: Record<string, unknown> | null,
    ): HookDecision {
      const sk = normalizeArbiterSessionId(currentSessionId);
      if (settleUsedBySession.has(sk)) {
        stats.suppressedBySlotCap += 1;
        return { accepted: false, reason: "settle_budget_exhausted" };
      }
      const blocked = checkCommonBreakers(candidate, immunity, currentSessionId, rawEvent, rawCtx);
      if (blocked) return blocked;
      const renderedText = candidate.isMechanicalGate
        ? String(candidate.text ?? "").trim()
        : clampCueText(candidate.text);
      if (!renderedText) return { accepted: false, reason: "empty_text" };

      settleUsedBySession.add(sk);
      const lk = latchKey(candidate.dedupeKey, candidate.targetHash, currentSessionId);
      if (candidate.latchScope === "wave") {
        waveLatched.add(lk);
      } else {
        latched.add(lk);
      }
      stats.latchedCount = latched.size + waveLatched.size;
      stats.acceptedSettleContinuations += 1;
      return { accepted: true, reason: "accepted", renderedText };
    },

    hasSettledThisTurn(sessionId?: string): boolean {
      return settleUsedBySession.has(normalizeArbiterSessionId(sessionId));
    },

    hasToolSlotUsed(sessionId?: string): boolean {
      return toolSlotUsedBySession.has(normalizeArbiterSessionId(sessionId));
    },

    isLatched(dedupeKey: string, targetHash: string, sessionId?: string): boolean {
      const lk = latchKey(dedupeKey, targetHash, sessionId);
      return latched.has(lk) || waveLatched.has(lk);
    },

    clearLatch(dedupeKey: string, targetHash?: string, sessionId?: string): void {
      if (targetHash !== undefined) {
        const lk = latchKey(dedupeKey, targetHash, sessionId);
        latched.delete(lk);
        waveLatched.delete(lk);
      } else {
        const prefix = `${normalizeArbiterSessionId(sessionId)}::${String(dedupeKey).trim()}::`;
        for (const k of Array.from(latched)) {
          if (k.startsWith(prefix)) latched.delete(k);
        }
        for (const k of Array.from(waveLatched)) {
          if (k.startsWith(prefix)) waveLatched.delete(k);
        }
      }
      stats.latchedCount = latched.size + waveLatched.size;
    },

    getStats(): HookArbiterStats {
      return { ...stats };
    },
  };
}

export function installGlobalHookArbiter(arbiter: HookArbiter): HookArbiter {
  (globalThis as Record<PropertyKey, unknown>)[HOOK_ARBITER_SYMBOL] = arbiter;
  return arbiter;
}

export function getGlobalHookArbiter(): HookArbiter | undefined {
  const existing = (globalThis as Record<PropertyKey, unknown>)[HOOK_ARBITER_SYMBOL];
  if (existing && typeof existing === "object" && (existing as HookArbiter).symbol === HOOK_ARBITER_SYMBOL) {
    return existing as HookArbiter;
  }
  return undefined;
}
