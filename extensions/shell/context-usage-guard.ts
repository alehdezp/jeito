/**
 * Self-expiring in-memory guard for Pi's `estimateProjectedContextTokens` bug
 * where post-usage `{ type: "context_edit", replacement: null }` omission entries
 * (written by retry/overflow recovery) invalidate the last real assistant usage
 * anchor and cause `getContextUsage()`, `_exceedsCompactionThreshold()`, and
 * `_checkCompaction()` / `_runAutoCompaction("threshold")` to fall back to raw
 * uncompressed `.jsonl` character estimates.
 *
 * Zero files inside `node_modules/` are mutated. On startup, a <0.1ms synthetic
 * probe verifies whether the running Pi SDK still exhibits the bug; once upstream
 * Pi ships the fix, this guard automatically becomes a permanent no-op.
 */

export const CONTEXT_USAGE_GUARD_KEY = Symbol.for("pi.jeito.contextUsageGuard.v1");

export interface ContextUsageGuardStatus {
  installed: boolean;
  reason: "installed" | "already-installed" | "upstream-fixed" | "missing-agent-session";
}

type Native = any;

function calcUsageTokens(usage: Native): number {
  if (!usage || typeof usage !== "object") return 0;
  if (typeof usage.totalTokens === "number" && usage.totalTokens > 0) {
    return usage.totalTokens;
  }
  const sum =
    (typeof usage.input === "number" ? usage.input : 0)
    + (typeof usage.output === "number" ? usage.output : 0)
    + (typeof usage.cacheRead === "number" ? usage.cacheRead : 0)
    + (typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0);
  return sum > 0 ? sum : 0;
}

function isValidAssistantUsageMessage(message: Native): boolean {
  if (!message || message.role !== "assistant") return false;
  if (message.stopReason === "aborted" || message.stopReason === "error") return false;
  return calcUsageTokens(message.usage) > 0;
}

/**
 * Return a filtered branch view omitting ONLY `{ type: "context_edit", replacement: null }`
 * entries whose position AND target both lie strictly after the last valid assistant
 * usage entry. Never omits `compaction`, non-null replacements, edits targeting entries
 * at/before the usage anchor, or unresolved targets.
 */
export function filterPostUsageContextEdits(
  branch: readonly Native[],
  projection?: { entries?: readonly Native[]; messages?: readonly Native[] },
): readonly Native[] {
  if (!Array.isArray(branch) || branch.length === 0) return branch;

  let hasNullContextEdit = false;
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (entry?.type === "context_edit" && entry.replacement === null) {
      hasNullContextEdit = true;
      break;
    }
  }
  if (!hasNullContextEdit) return branch;

  const idToIndex = new Map<string, number>();
  for (let i = 0; i < branch.length; i++) {
    const id = branch[i]?.id;
    if (typeof id === "string" && id.length > 0) {
      idToIndex.set(id, i);
    }
  }

  let usageEntryIndex = -1;
  if (Array.isArray(projection?.entries)) {
    for (let i = projection.entries.length - 1; i >= 0; i--) {
      const pEntry = projection.entries[i];
      const msgs = Array.isArray(pEntry?.messages) ? pEntry.messages : [];
      if (msgs.some(isValidAssistantUsageMessage)) {
        const sourceId = pEntry?.sourceEntry?.id;
        if (typeof sourceId === "string" && idToIndex.has(sourceId)) {
          usageEntryIndex = idToIndex.get(sourceId)!;
          break;
        }
      }
    }
  } else {
    const omittedTargets = new Set<string>();
    for (let i = 0; i < branch.length; i++) {
      const entry = branch[i];
      if (entry?.type === "context_edit" && entry.replacement === null && typeof entry.targetId === "string") {
        omittedTargets.add(entry.targetId);
      }
    }
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type !== "message") continue;
      if (typeof entry.id === "string" && omittedTargets.has(entry.id)) continue;
      if (isValidAssistantUsageMessage(entry.message)) {
        usageEntryIndex = i;
        break;
      }
    }
  }

  if (usageEntryIndex < 0) return branch;

  // Never interfere if a compaction occurred after the usage anchor.
  for (let i = branch.length - 1; i > usageEntryIndex; i--) {
    if (branch[i]?.type === "compaction") return branch;
  }

  let omittedAny = false;
  const filtered: Native[] = [];
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i];
    if (entry?.type === "context_edit" && entry.replacement === null && i > usageEntryIndex) {
      const targetIdx = typeof entry.targetId === "string" ? (idToIndex.get(entry.targetId) ?? -1) : -1;
      if (targetIdx > usageEntryIndex) {
        omittedAny = true;
        continue;
      }
    }
    filtered.push(entry);
  }

  return omittedAny ? filtered : branch;
}

function buildSyntheticProbeFixture() {
  const userMsg = {
    role: "user",
    content: "x".repeat(400_000),
    timestamp: 1_000,
  };
  const validAssistantMsg = {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    usage: { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1_200 },
    timestamp: 2_000,
  };
  const erroredAssistantMsg = {
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: "503 Service Unavailable",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    timestamp: 3_000,
  };
  const e1 = { id: "probe-u1", parentId: null, type: "message", message: userMsg };
  const e2 = { id: "probe-a1", parentId: "probe-u1", type: "message", message: validAssistantMsg };
  const e3 = { id: "probe-a2", parentId: "probe-a1", type: "message", message: erroredAssistantMsg };
  const e4 = { id: "probe-ce1", parentId: "probe-a2", type: "context_edit", targetId: "probe-a2", replacement: null };

  const branch = [e1, e2, e3, e4];
  const projection = {
    entries: [
      { sourceEntry: e1, messages: [userMsg] },
      { sourceEntry: e2, messages: [validAssistantMsg] },
      { sourceEntry: e3, messages: [] },
      { sourceEntry: e4, messages: [] },
    ],
    messages: [userMsg, validAssistantMsg],
  };
  return { branch, projection, expectedUsageTokens: 1_200 };
}

/**
 * Self-probe the loaded Pi SDK on a tiny synthetic projection containing a
 * post-`usageEntryIndex` `{ type: "context_edit", replacement: null }` entry.
 * Returns `false` if upstream Pi already preserves accurate `usageTokens`,
 * or `true` if the in-memory guard is needed.
 */
export function probeUpstreamNeedsContextUsageGuard(sdk: Native): boolean {
  const { branch, projection, expectedUsageTokens } = buildSyntheticProbeFixture();

  if (typeof sdk?.estimateProjectedContextTokens === "function") {
    try {
      const est = sdk.estimateProjectedContextTokens(projection, branch);
      if (est && typeof est.usageTokens === "number" && est.usageTokens === expectedUsageTokens && est.tokens === expectedUsageTokens) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  const getContextUsage = sdk?.AgentSession?.prototype?.getContextUsage;
  if (typeof getContextUsage === "function") {
    try {
      const fakeModel = { contextWindow: 1_000_000 };
      const fakeSession = {
        model: fakeModel,
        _limitsModel: () => fakeModel,
        sessionManager: {
          buildSessionProjection: () => projection,
          getBranch: () => branch,
        },
      };
      const usage = getContextUsage.call(fakeSession);
      if (usage && typeof usage.tokens === "number") {
        // Accurate usage is ~1,200; unpatched raw char fallback is ~100,000+.
        return !(usage.tokens > 0 && usage.tokens < 10_000);
      }
    } catch {
      return true;
    }
  }

  return true;
}

function withFilteredBranch<T>(
  session: Native,
  providedProjection: Native,
  fn: () => T,
): T {
  const sm = session?.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") {
    return fn();
  }
  const rawBranch = sm.getBranch();
  if (!Array.isArray(rawBranch) || !rawBranch.some((e: Native) => e?.type === "context_edit" && e.replacement === null)) {
    return fn();
  }
  const projection =
    providedProjection !== undefined
      ? providedProjection
      : typeof sm.buildSessionProjection === "function"
        ? sm.buildSessionProjection()
        : undefined;
  const filtered = filterPostUsageContextEdits(rawBranch, projection);
  if (filtered === rawBranch) {
    return fn();
  }

  const hasOwnGetBranch = Object.prototype.hasOwnProperty.call(sm, "getBranch");
  const prevGetBranch = sm.getBranch;
  const shouldMemoizeProjection =
    providedProjection === undefined
    && projection !== undefined
    && typeof sm.buildSessionProjection === "function";
  const hasOwnBuildProjection = shouldMemoizeProjection
    ? Object.prototype.hasOwnProperty.call(sm, "buildSessionProjection")
    : false;
  const prevBuildProjection = shouldMemoizeProjection ? sm.buildSessionProjection : undefined;

  sm.getBranch = () => filtered;
  if (shouldMemoizeProjection) {
    sm.buildSessionProjection = () => projection;
  }
  try {
    return fn();
  } finally {
    if (hasOwnGetBranch) {
      sm.getBranch = prevGetBranch;
    } else {
      delete sm.getBranch;
    }
    if (shouldMemoizeProjection) {
      if (hasOwnBuildProjection) {
        sm.buildSessionProjection = prevBuildProjection;
      } else {
        delete sm.buildSessionProjection;
      }
    }
  }
}

export function getContextUsageGuardStatus(sdk: Native): ContextUsageGuardStatus | undefined {
  return sdk?.AgentSession?.prototype?.[CONTEXT_USAGE_GUARD_KEY] as ContextUsageGuardStatus | undefined;
}

/**
 * Idempotently install the 3-hook projected context usage guard on `sdk.AgentSession.prototype`.
 * Auto-expires (no-op) in <0.1ms when upstream Pi already preserves usage tokens.
 */
export function installProjectedContextUsageGuard(sdk: Native): ContextUsageGuardStatus {
  const sessionPrototype = sdk?.AgentSession?.prototype;
  if (!sessionPrototype) {
    return { installed: false, reason: "missing-agent-session" };
  }
  const hasAnyHookTarget =
    typeof sessionPrototype.getContextUsage === "function"
    || typeof sessionPrototype._exceedsCompactionThreshold === "function"
    || typeof sessionPrototype._runAutoCompaction === "function";
  if (!hasAnyHookTarget) {
    return { installed: false, reason: "missing-agent-session" };
  }

  const existing = sessionPrototype[CONTEXT_USAGE_GUARD_KEY] as ContextUsageGuardStatus | undefined;
  if (existing) {
    return existing.installed
      ? { installed: true, reason: "already-installed" }
      : existing;
  }

  if (!probeUpstreamNeedsContextUsageGuard(sdk)) {
    const status: ContextUsageGuardStatus = { installed: false, reason: "upstream-fixed" };
    Object.defineProperty(sessionPrototype, CONTEXT_USAGE_GUARD_KEY, {
      value: status,
      configurable: true,
    });
    return status;
  }

  // Hook 1: AgentSession.prototype.getContextUsage()
  const nativeGetContextUsage = sessionPrototype.getContextUsage;
  if (typeof nativeGetContextUsage === "function") {
    sessionPrototype.getContextUsage = function (...args: Native[]) {
      return withFilteredBranch(this, undefined, () => nativeGetContextUsage.apply(this, args));
    };
  }

  // Hook 2: AgentSession.prototype._exceedsCompactionThreshold(model, projection)
  const nativeExceedsThreshold = sessionPrototype._exceedsCompactionThreshold;
  if (typeof nativeExceedsThreshold === "function") {
    sessionPrototype._exceedsCompactionThreshold = function (model: Native, projection: Native, ...rest: Native[]) {
      return withFilteredBranch(this, projection, () => nativeExceedsThreshold.call(this, model, projection, ...rest));
    };
  }

  // Hook 3: AgentSession.prototype._runAutoCompaction(reason, willRetry)
  // Guards `_checkCompaction` Case 3 (`_runAutoCompaction("threshold", false)`) without
  // mutating `sessionManager.getBranch()` across async boundaries.
  const nativeRunAutoCompaction = sessionPrototype._runAutoCompaction;
  if (typeof nativeRunAutoCompaction === "function") {
    sessionPrototype._runAutoCompaction = async function (reason: Native, willRetry: Native, ...rest: Native[]) {
      if (reason === "threshold") {
        const model = typeof this._limitsModel === "function" ? this._limitsModel() : this.model;
        const settings = this.settingsManager?.getCompactionSettings?.(this.model ?? model);
        const usage = typeof this.getContextUsage === "function" ? this.getContextUsage() : undefined;
        if (
          settings
          && usage
          && typeof usage.tokens === "number"
          && typeof usage.contextWindow === "number"
          && usage.contextWindow > 0
        ) {
          const shouldCompactFn =
            typeof sdk.shouldCompact === "function"
              ? sdk.shouldCompact
              : (tokens: number, window: number, cfg: { enabled?: boolean; reserveTokens?: number }) =>
                  Boolean(cfg?.enabled) && tokens > window - (cfg?.reserveTokens ?? 0);
          if (!shouldCompactFn(usage.tokens, usage.contextWindow, settings)) {
            return false;
          }
        }
      }
      return nativeRunAutoCompaction.call(this, reason, willRetry, ...rest);
    };
  }

  const status: ContextUsageGuardStatus = { installed: true, reason: "installed" };
  Object.defineProperty(sessionPrototype, CONTEXT_USAGE_GUARD_KEY, {
    value: status,
    configurable: true,
  });
  return status;
}
