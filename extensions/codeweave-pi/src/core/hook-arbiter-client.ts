// Anti-Stacking Arbiter Client for inline bonus cues across tools (`edit`, `read`, `write`, `ls`, `find`).
// Consults `globalThis[Symbol.for("pi.jeito.hookArbiter.v1")]` when installed by the suite
// and enforces a local per-toolCallId ceiling so inline footers never stack >1 bonus cue.

export const HOOK_ARBITER_SYMBOL = Symbol.for("pi.jeito.hookArbiter.v1");

export interface HookArbiterClaimRequest {
  kind: string;
  sessionId?: string;
  toolCallId?: string;
  priority?: number;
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
 * Attempt to claim an inline bonus-cue slot for the current tool invocation.
 * Returns `true` if allowed, `false` if suppressed by the suite hook arbiter or
 * because this tool call already emitted a bonus cue (`maxPerCall`, default 1).
 */
export function tryClaimInlineBonusCue(
  req: HookArbiterClaimRequest,
  maxPerCall = 1,
): boolean {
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
