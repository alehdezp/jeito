// Anti-Stacking Arbiter Client for inline bonus cues across tools (`edit`, `read`, `write`, `ls`, `find`).
// Consults `globalThis[Symbol.for("pi.jeito.hookArbiter.v1")]` when installed by the suite
// and enforces a local per-toolCallId ceiling strictly for Tier-2 behavioral/strategy nudges
// so Tier-1 deterministic workspace facts never suppress each other or consume the Tier-2 slot.

export const HOOK_ARBITER_SYMBOL = Symbol.for("pi.jeito.hookArbiter.v1");

export interface HookArbiterClaimRequest {
  kind: string;
  sessionId?: string;
  toolCallId?: string;
  priority?: number;
  /** Tier 1 = deterministic workspace fact (passes through without consuming the Tier-2 nudge slot). Tier 2 (default) = behavioral/strategy nudge subject to single-slot cap. */
  tier?: 1 | 2;
}

interface ExternalHookArbiter {
  claim?: (req: HookArbiterClaimRequest) => boolean | { allowed?: boolean; ok?: boolean };
  tryAcquire?: (req: HookArbiterClaimRequest) => boolean | { allowed?: boolean; ok?: boolean };
  canEmit?: (req: HookArbiterClaimRequest) => boolean;
  recordEmit?: (req: HookArbiterClaimRequest) => void;
}

const MAX_TRACKED_CALLS = 256;
const localClaimedByCall = new Map<string, number>();

function recordLocalClaim(callKey: string): void {
  if (localClaimedByCall.size >= MAX_TRACKED_CALLS && !localClaimedByCall.has(callKey)) {
    const oldest = localClaimedByCall.keys().next().value;
    if (oldest !== undefined) localClaimedByCall.delete(oldest);
  }
  localClaimedByCall.set(callKey, (localClaimedByCall.get(callKey) ?? 0) + 1);
}

/**
 * Attempt to claim an inline behavioral-nudge slot for the current tool invocation.
 * Tier-1 deterministic workspace facts (`tier === 1`) always pass through (`true`) without
 * consuming the Tier-2 behavioral nudge slot. Tier-2 nudges (`tier === 2` or omitted) are
 * gated by the suite hook arbiter and local per-toolCallId ceiling (`maxPerCall`, default 1).
 */
export function tryClaimInlineBonusCue(
  req: HookArbiterClaimRequest,
  maxPerCall = 1,
): boolean {
  if (req.tier === 1) {
    return true;
  }
  const callKey = req.toolCallId ? `${req.sessionId ?? "default"}\0${req.toolCallId}` : undefined;
  if (callKey && (localClaimedByCall.get(callKey) ?? 0) >= maxPerCall) {
    return false;
  }

  const external = (globalThis as Record<PropertyKey, unknown>)[HOOK_ARBITER_SYMBOL] as ExternalHookArbiter | undefined;
  if (external && typeof external === "object") {
    try {
      if (typeof external.claim === "function") {
        const res = external.claim(req);
        const allowed = typeof res === "boolean" ? res : Boolean(res?.allowed ?? res?.ok ?? false);
        if (!allowed) return false;
      } else if (typeof external.tryAcquire === "function") {
        const res = external.tryAcquire(req);
        const allowed = typeof res === "boolean" ? res : Boolean(res?.allowed ?? res?.ok ?? false);
        if (!allowed) return false;
      } else if (typeof external.canEmit === "function") {
        if (!external.canEmit(req)) return false;
        external.recordEmit?.(req);
      }
    } catch {
      // Fail open on broken external hook arbiter so core tools never crash.
    }
  }

  if (callKey) recordLocalClaim(callKey);
  return true;
}

export function resetLocalHookArbiterClaims(): void {
  localClaimedByCall.clear();
}
