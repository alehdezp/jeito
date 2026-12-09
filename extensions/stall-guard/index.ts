import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/**
 * Keeps a session alive when a provider stream stalls.
 *
 * A stall watchdog aborts a stream that has gone silent and rewrites the resulting
 * aborted message into a retryable provider error tagged `[stall-watchdog-retry]`.
 * That tag buys no retry: the watchdog aborts through the session, and every Pi retry
 * path stands down while an abort is requested (`_agentRunAbortRequested` in
 * agent-session), so an aborted turn is never retried at any layer. The run settles
 * with the tagged error as the last message and the session waits for a human to type
 * something.
 *
 * This guard takes over at exactly that point. `agent_settled` is the only event
 * guaranteed to fire after no automatic retry, compaction, or queued continuation
 * will run, so a resume issued there cannot interleave with Pi's own retry.
 *
 * Bounds: at most MAX_CONSECUTIVE_RESUMES resumes in a row. Any completed turn, or
 * input that did not come from an extension, resets the bound, so a session that
 * makes any progress keeps recovering instead of dying.
 */
export const MAX_CONSECUTIVE_RESUMES = 10;

/**
 * The subset of a finalized assistant message this guard reads.
 *
 * Deliberately structural: a monorepo install can resolve two copies of
 * `@earendil-works/pi-ai` (hoisted, and nested under pi-coding-agent), and harness
 * events carry the nested instance's types. Matching only primitive fields keeps
 * both copies assignable instead of forcing a cast.
 */
export interface FinalAssistantMessage {
  stopReason?: string;
  errorMessage?: string;
  content?: readonly { type?: string }[];
  timestamp: number;
}

/** Tag written by the stall watchdog when it aborts a silent provider stream. */
const STALL_TAG_PATTERN = /\[stall-watchdog-retry\]/;

/** Error emitted when an upstream provider terminates a turn at its CONTINUATION limit or malformed call boundary. */
const CONTINUATION_STOP_PATTERN = /\b(?:Provider stopped with:\s*CONTINUATION|MALFORMED_(?:RESPONSE|FUNCTION_CALL))\b/i;

export const SALVAGED_THINKING_MIN_CHARS = 400;
export const SALVAGED_THINKING_HEAD_CHARS = 1_100;
export const SALVAGED_THINKING_TAIL_CHARS = 2_500;

export const MAX_CONSECUTIVE_LENGTH_SPIRALS = 2;
export const MAX_CONSECUTIVE_CONTINUATIONS = 2;
export const MAX_CONSECUTIVE_PARTIAL_LENGTH = 3;
export const MAX_CONSECUTIVE_EMPTY_THINKING_STOPS = 1;
export const THINKING_SPIRAL_RUNAWAY_CHARS = 96_000;
export const THINKING_SPIRAL_RUNAWAY_MS = 240_000;
export const THINKING_SPIRAL_TAIL_WINDOW = 4_000;
export const THINKING_DEGENERATE_CLAUSE_MIN_CHARS = 45;
export const THINKING_DEGENERATE_CLAUSE_MIN_WORDS = 7;
export const THINKING_DEGENERATE_CLAUSE_MIN_REPEATS = 5;
export const STALL_CONTINUE_PROMPT =
  "Continue from where you left off. The previous attempt was cut off by a stalled provider stream; do not repeat work that is already complete.";

export const LENGTH_SPIRAL_CONTINUE_PROMPT =
  "[stall-guard: output-limit recovery] Your previous attempt exhausted maxTokens inside reasoning before emitting output. Conclude current reasoning step and proceed with your next concrete observation, decision fork, or verification.";

export const THINKING_SPIRAL_CONTINUE_PROMPT =
  "[stall-guard: thinking-spiral breaker] Conclude current reasoning step and proceed with your next concrete observation, decision fork, or verification.";

export const CONTINUATION_CONTINUE_PROMPT =
  "[stall-guard: continuation-limit recovery] Upstream stream hit CONTINUATION limit mid-thought — emit your concrete tool call or probe now rather than restarting derivation from scratch.";

export const PARTIAL_LENGTH_CONTINUE_PROMPT =
  "Continue exactly from where your previous response was cut off at the output token limit. Do not repeat text that has already been emitted.";

export const EMPTY_THINKING_CONTINUE_PROMPT =
  "[stall-guard: empty-thinking recovery] Your previous turn ended with reasoning only and no visible response or tool call. Emit your concrete answer or next tool call now.";

export const MANUAL_RETRY_CONTINUE_PROMPT =
  "Continue from the last interrupted or failed step without repeating work that is already complete.";

export interface StallGuardOptions {
  now?: () => number;
}

/**
 * Counts the maximum number of exact verbatim repeats of any normalized sentence/clause
 * (>=45 chars and >=7 words) within the trailing window. Analytical self-correction phrases
 * ("let me recalculate", "on second thought", "wait, no") are healthy deep thinking and
 * are NEVER counted as degenerate loops.
 */
export function countDegenerateClauseRepeats(text: string): number {
  if (!text) return 0;
  const windowText =
    text.length > THINKING_SPIRAL_TAIL_WINDOW ? text.slice(-THINKING_SPIRAL_TAIL_WINDOW) : text;
  const clauseCounts = new Map<string, number>();
  let maxRepeats = 0;
  for (const rawClause of windowText.split(/[\r\n]+|[.!?]+(?:\s+|$)|[;—]+(?:\s+|$)/)) {
    const norm = rawClause.replace(/\s+/g, " ").trim().toLowerCase();
    if (norm.length < THINKING_DEGENERATE_CLAUSE_MIN_CHARS) continue;
    if (norm.split(" ").length < THINKING_DEGENERATE_CLAUSE_MIN_WORDS) continue;
    const count = (clauseCounts.get(norm) ?? 0) + 1;
    clauseCounts.set(norm, count);
    if (count > maxRepeats) maxRepeats = count;
  }
  return maxRepeats;
}

/**
 * Salvages non-degenerate `<thinking>` reasoning from an interrupted/wiped turn so retries
 * continue from established conclusions rather than restarting a 20K–65K derivation from zero.
 * Returns empty string on short (<400 ch) traces or degenerate repeating loops.
 */
export function extractSalvagedThinkingCheckpoint(
  message: FinalAssistantMessage | undefined,
  streamedHead = "",
  streamedTail = "",
  streamedChars = 0,
): string {
  let full = "";
  const blocks = Array.isArray(message?.content) ? message.content : [];
  for (const b of blocks) {
    if (b?.type === "thinking" && typeof (b as { thinking?: unknown }).thinking === "string") {
      full += (full ? "\n" : "") + (b as { thinking: string }).thinking;
    }
  }
  full = full.trim();
  const totalLen = full.length || streamedChars;
  if (totalLen < SALVAGED_THINKING_MIN_CHARS) return "";
  const tailSample = full ? full.slice(-THINKING_SPIRAL_TAIL_WINDOW) : streamedTail.slice(-THINKING_SPIRAL_TAIL_WINDOW);
  if (tailSample.trim().split(/\s+/).filter(Boolean).length < 12) return "";
  if (countDegenerateClauseRepeats(tailSample) >= THINKING_DEGENERATE_CLAUSE_MIN_REPEATS) {
    return "";
  }
  let excerpt = "";
  if (full) {
    if (full.length <= SALVAGED_THINKING_HEAD_CHARS + SALVAGED_THINKING_TAIL_CHARS + 80) {
      excerpt = full;
    } else {
      excerpt = `${full.slice(0, SALVAGED_THINKING_HEAD_CHARS).trimEnd()}\n… [middle reasoning elided] …\n${full.slice(-SALVAGED_THINKING_TAIL_CHARS).trimStart()}`;
    }
  } else {
    const h = streamedHead.trim();
    const t = streamedTail.trim();
    if (!h && !t) return "";
    excerpt = h && t && t !== h && !t.startsWith(h)
      ? `${h.slice(0, SALVAGED_THINKING_HEAD_CHARS)}\n… [middle reasoning elided] …\n${t.slice(-SALVAGED_THINKING_TAIL_CHARS)}`
      : (t || h).slice(-(SALVAGED_THINKING_HEAD_CHARS + SALVAGED_THINKING_TAIL_CHARS));
  }
  return `\n\n[Salvaged reasoning from interrupted turn — do NOT restart derivation from zero; continue directly from these established conclusions]:\n${excerpt}`;
}

const MUTATING_OR_EXECUTING_TOOLS = new Set(["edit", "write", "bash"]);

function extractToolNames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      names.push(item.trim().toLowerCase());
    } else if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const name = ((item as { name: string }).name).trim().toLowerCase();
      if (name) names.push(name);
    }
  }
  return names;
}

export function isReadOnlyToolProfile(toolNames: readonly string[] | undefined): boolean {
  if (!toolNames || toolNames.length === 0) return false;
  return !toolNames.some((name) => MUTATING_OR_EXECUTING_TOOLS.has(name.trim().toLowerCase()));
}
/**
 * Classifies the final assistant message of a run.
 *
 * - `stall` — the run was cut off by the stalled-stream watchdog.
 * - `length_spiral` — the turn hit `stopReason === "length"` without emitting any `toolCall`
 *   (e.g. a 65K-token runaway `<thinking>` spiral).
 * - `progress` — anything else, including a completed turn and a user-initiated
 *   abort. A user abort carries no watchdog tag, so it is never resumed.
 * - `none` — not an assistant message.
 */
export function classifyStalledTurn(
  message: FinalAssistantMessage | undefined,
): "stall" | "length_spiral" | "length_partial" | "empty_thinking_stop" | "continuation" | "progress" | "none" {
  if (!message) return "none";
  const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : "";
  if (message.stopReason === "error" && STALL_TAG_PATTERN.test(errorMessage)) return "stall";
  if (
    (message.stopReason === "error" || message.stopReason === "stop")
    && CONTINUATION_STOP_PATTERN.test(errorMessage)
  ) {
    if (message.stopReason === "error") return "continuation";
    const blocks = Array.isArray(message.content) ? message.content : [];
    const hasToolCall = blocks.some((b) => b?.type === "toolCall");
    const hasVisibleText = blocks.some(
      (b) => b?.type === "text" && typeof (b as { text?: unknown }).text === "string" && /\S/.test((b as { text: string }).text),
    );
    if (!hasToolCall && !hasVisibleText) return "continuation";
  }
  if (message.stopReason === "length") {
    const blocks = Array.isArray(message.content) ? message.content : [];
    const hasToolCall = blocks.some((b) => b?.type === "toolCall");
    const hasVisibleText = blocks.some(
      (b) => b?.type === "text" && typeof (b as { text?: unknown }).text === "string" && /\S/.test((b as { text: string }).text),
    );
    if (!hasToolCall && !hasVisibleText) return "length_spiral";
    if (!hasToolCall && hasVisibleText) return "length_partial";
  }
  if (message.stopReason === "stop") {
    const blocks = Array.isArray(message.content) ? message.content : [];
    const hasToolCall = blocks.some((b) => b?.type === "toolCall");
    const hasVisibleText = blocks.some(
      (b) => b?.type === "text" && typeof (b as { text?: unknown }).text === "string" && /\S/.test((b as { text: string }).text),
    );
    const hasThinking = blocks.some((b) => b?.type === "thinking");
    if (!hasToolCall && !hasVisibleText && hasThinking) return "empty_thinking_stop";
  }
  return "progress";
}

/**
 * Timestamp of the newest assistant message on the active branch, or undefined when
 * the newest message is something else (a user message, a tool result, a custom entry).
 *
 * `ReadonlySessionManager.getBranch()` returns path order root -> leaf, so the newest
 * entry is LAST. Scanning forward from the root reads the system prompt first, which is
 * why this helper must walk backwards: a forward scan never finds the stalled turn on a
 * real branch and silently disables the guard.
 */
export function newestAssistantTimestamp(branch: readonly SessionEntry[]): number | undefined {
  for (const entry of [...branch].reverse()) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "assistant") return undefined;
    return message.timestamp;
  }
  return undefined;
}

export default function stallGuard(pi: ExtensionAPI, options: StallGuardOptions = {}) {
  const now = options.now ?? (() => Date.now());
  let runActive = false;
  let stalledAt: number | undefined;
  let stalledKind:
    | "stall"
    | "length_spiral"
    | "length_partial"
    | "empty_thinking_stop"
    | "continuation"
    | "thinking_watchdog"
    | undefined;
  let pendingLengthSpiralSteer = false;
  let consecutiveResumes = 0;
  let consecutiveLengthSpirals = 0;
  let consecutiveContinuations = 0;
  let consecutivePartialLength = 0;
  let consecutiveEmptyThinkingStops = 0;
  let warnedExhausted = false;

  // Active mid-stream thinking-spiral watchdog state (O(1) per message_update).
  // Clock anchors strictly to the FIRST `thinking_delta`, never turn_start/prefill latency.
  let firstThinkingAt: number | undefined;
  let thinkingChars = 0;
  let thinkingHead = "";
  let thinkingTail = "";
  let pendingSalvagedThinking = "";
  let hasActionTokens = false;
  let abortDispatchedThisTurn = false;
  let lastLoopCheckChars = 0;
  let watchdogAbortPending = false;
  let lastSelectedToolNames: string[] | undefined;

  const resetStreamWatchdog = () => {
    firstThinkingAt = undefined;
    thinkingChars = 0;
    thinkingHead = "";
    thinkingTail = "";
    hasActionTokens = false;
    abortDispatchedThisTurn = false;
    lastLoopCheckChars = 0;
  };

  const withSalvagedThinking = (basePrompt: string): string => {
    const salvaged = pendingSalvagedThinking;
    pendingSalvagedThinking = "";
    return salvaged ? `${basePrompt}${salvaged}` : basePrompt;
  };
  const resolveActiveToolNames = (ctx: any): string[] | undefined => {
    if (typeof ctx?.getActiveTools === "function") {
      const fromCtxFn = extractToolNames(ctx.getActiveTools());
      if (fromCtxFn !== undefined) {
        if (fromCtxFn.length === 0) lastSelectedToolNames = undefined;
        return fromCtxFn;
      }
    }
    const fromCtxProp = extractToolNames(ctx?.activeTools);
    if (fromCtxProp !== undefined) {
      if (fromCtxProp.length === 0) lastSelectedToolNames = undefined;
      return fromCtxProp;
    }
    if (typeof (pi as { getActiveTools?: () => unknown }).getActiveTools === "function") {
      const fromPi = extractToolNames((pi as { getActiveTools: () => unknown }).getActiveTools());
      if (fromPi !== undefined) {
        if (fromPi.length === 0) lastSelectedToolNames = undefined;
        return fromPi;
      }
    }
    return lastSelectedToolNames;
  };
  const resetResumeBound = () => {
    consecutiveResumes = 0;
    consecutiveLengthSpirals = 0;
    consecutiveContinuations = 0;
    consecutivePartialLength = 0;
    consecutiveEmptyThinkingStops = 0;
    pendingLengthSpiralSteer = false;
    pendingSalvagedThinking = "";
    warnedExhausted = false;
  };

  pi.on("session_start", () => {
    runActive = false;
    stalledAt = undefined;
    stalledKind = undefined;
    watchdogAbortPending = false;
    lastSelectedToolNames = undefined;
    resetStreamWatchdog();
    resetResumeBound();
  });

  pi.on("session_shutdown", () => {
    watchdogAbortPending = false;
  });

  pi.on("agent_start", () => {
    runActive = true;
    watchdogAbortPending = false;
    resetStreamWatchdog();
  });

  pi.on("turn_start", () => {
    watchdogAbortPending = false;
    resetStreamWatchdog();
  });

  pi.on("message_start", (event: any) => {
    if (event?.message?.role === "assistant") {
      resetStreamWatchdog();
    }
  });

  pi.on("message_update", (event: any, ctx: any) => {
    const ame = event?.assistantMessageEvent;
    if (!ame || typeof ame.type !== "string") return;

    if (ame.type === "start" || ame.type === "thinking_start") {
      // Do NOT start the thinking clock here — prefill TTFT wait is not thinking time.
      return;
    }
    // Disarm immediately on any toolCall or visible non-empty text output.
    if (
      ame.type === "toolcall_start"
      || ame.type === "toolcall_delta"
      || ame.type === "toolcall_end"
    ) {
      hasActionTokens = true;
      return;
    }

    if (ame.type === "text_start") {
      const blk = Array.isArray(ame.partial?.content) ? ame.partial.content[ame.contentIndex] : undefined;
      if (typeof blk?.text === "string" && /\S/.test(blk.text)) {
        hasActionTokens = true;
      }
      return;
    }

    if (ame.type === "text_delta") {
      if (typeof ame.delta === "string" && /\S/.test(ame.delta)) {
        hasActionTokens = true;
      }
      return;
    }

    if (ame.type === "text_end") {
      if (typeof ame.content === "string" && /\S/.test(ame.content)) {
        hasActionTokens = true;
      }
      return;
    }

    if (ame.type !== "thinking_delta") return;
    if (hasActionTokens || abortDispatchedThisTurn) return;

    const delta = typeof ame.delta === "string" ? ame.delta : "";
    if (!delta) return;

    if (firstThinkingAt === undefined) firstThinkingAt = now();
    thinkingChars += delta.length;
    if (thinkingHead.length < SALVAGED_THINKING_HEAD_CHARS) {
      thinkingHead += delta.slice(0, SALVAGED_THINKING_HEAD_CHARS - thinkingHead.length);
    }
    thinkingTail += delta;
    if (thinkingTail.length > THINKING_SPIRAL_TAIL_WINDOW * 2) {
      thinkingTail = thinkingTail.slice(-THINKING_SPIRAL_TAIL_WINDOW);
    }

    if (consecutiveLengthSpirals >= MAX_CONSECUTIVE_LENGTH_SPIRALS) return;

    const thinkingElapsedMs = now() - firstThinkingAt;
    const eligibleForRunaway =
      thinkingChars >= THINKING_SPIRAL_RUNAWAY_CHARS && thinkingElapsedMs >= THINKING_SPIRAL_RUNAWAY_MS;

    if (!eligibleForRunaway) return;

    // Read-only / co-thinking sessions (no edit, write, or bash) are supposed to think deeply:
    // disable mid-stream thinking aborts completely.
    if (isReadOnlyToolProfile(resolveActiveToolNames(ctx))) return;

    const shouldCheckDegenerateLoop =
      lastLoopCheckChars < THINKING_SPIRAL_RUNAWAY_CHARS
      || thinkingChars - lastLoopCheckChars >= 512;

    if (!shouldCheckDegenerateLoop) return;

    lastLoopCheckChars = thinkingChars;
    const repeatCount = countDegenerateClauseRepeats(thinkingTail);
    const hitRunawayValve = repeatCount >= THINKING_DEGENERATE_CLAUSE_MIN_REPEATS;

    if (hitRunawayValve && typeof ctx?.abort === "function") {
      abortDispatchedThisTurn = true;
      watchdogAbortPending = true;
      ctx.abort();
    }
  });
  // When Pi's internal `isRecoverableLength` (`agent-session.js:2542`) omits a 65K
  // thinking-spiral turn (`context_edit` replacement: null) and calls `agent.continue()`,
  // Pi does NOT re-emit `before_agent_start` — it emits `context` (`runner.js:1020`).
  // Handling BOTH `context` and `before_agent_start` guarantees the recovery steer lands.
  pi.on("context", (event: any) => {
    if (!pendingLengthSpiralSteer || !Array.isArray(event?.messages)) return undefined;
    pendingLengthSpiralSteer = false;
    const recoveryPrompt = withSalvagedThinking(LENGTH_SPIRAL_CONTINUE_PROMPT);
    const msgs = event.messages.slice();
    const lastIdx = msgs.length - 1;
    const last = lastIdx >= 0 ? msgs[lastIdx] : undefined;
    if (last && last.role === "user") {
      const cloned = structuredClone(last);
      if (typeof cloned.content === "string") {
        cloned.content = `${cloned.content}\n\n${recoveryPrompt}`;
      } else if (Array.isArray(cloned.content)) {
        cloned.content.push({ type: "text", text: `\n\n${recoveryPrompt}` });
      }
      msgs[lastIdx] = cloned;
      return { messages: msgs };
    }
    msgs.push({
      role: "user",
      content: [{ type: "text", text: recoveryPrompt }],
      timestamp: Date.now(),
    });
    return { messages: msgs };
  });

  pi.on("before_agent_start", (event: any) => {
    const selected = extractToolNames(event?.systemPromptOptions?.selectedTools);
    if (selected !== undefined) lastSelectedToolNames = selected.length > 0 ? selected : undefined;
    if (!pendingLengthSpiralSteer) return undefined;
    pendingLengthSpiralSteer = false;
    return {
      message: {
        customType: "stall-guard-length-recovery",
        content: withSalvagedThinking(LENGTH_SPIRAL_CONTINUE_PROMPT),
        display: false,
      },
    };
  });

  pi.on("turn_end", (event: any) => {
    const msg = event?.message as FinalAssistantMessage | undefined;
    const kind = classifyStalledTurn(msg);
    if (kind === "length_spiral" || kind === "continuation" || kind === "stall" || kind === "empty_thinking_stop") {
      pendingSalvagedThinking = extractSalvagedThinkingCheckpoint(msg, thinkingHead, thinkingTail, thinkingChars);
    }
    if (kind === "length_spiral") {
      pendingLengthSpiralSteer = true;
    } else if (kind === "progress") {
      pendingLengthSpiralSteer = false;
      pendingSalvagedThinking = "";
      const blocks = Array.isArray(msg?.content) ? msg.content : [];
      const hasProgress =
        msg?.stopReason === "toolUse"
        || blocks.some(
          (b) =>
            b?.type === "toolCall"
            || (b?.type === "text" && typeof (b as { text?: unknown }).text === "string" && /\S/.test((b as { text: string }).text)),
        );
      if (hasProgress) {
        consecutiveContinuations = 0;
        consecutivePartialLength = 0;
        consecutiveEmptyThinkingStops = 0;
      }
    }
  });

  // A human, or an RPC client, taking over gives the session a fresh bound. Our own
  // continuations arrive as `extension` input and must not extend it.
  pi.on("input", (event) => {
    if (event.source !== "extension") {
      watchdogAbortPending = false;
      stalledAt = undefined;
      stalledKind = undefined;
      resetResumeBound();
    }
  });

  pi.on("agent_end", (event) => {
    runActive = false;
    const last = event.messages[event.messages.length - 1] as FinalAssistantMessage | undefined;
    if (!last || (event.messages[event.messages.length - 1] as any)?.role !== "assistant") {
      watchdogAbortPending = false;
      stalledAt = undefined;
      stalledKind = undefined;
      return;
    }
    if (watchdogAbortPending && last.stopReason === "aborted") {
      stalledAt = last.timestamp;
      stalledKind = "thinking_watchdog";
      return;
    }
    watchdogAbortPending = false;
    const kind = classifyStalledTurn(last);
    if (
      kind === "stall"
      || kind === "length_spiral"
      || kind === "length_partial"
      || kind === "empty_thinking_stop"
      || kind === "continuation"
    ) {
      if (!pendingSalvagedThinking) {
        pendingSalvagedThinking = extractSalvagedThinkingCheckpoint(last, thinkingHead, thinkingTail, thinkingChars);
      }
      stalledAt = last.timestamp;
      stalledKind = kind;
      return;
    }
    stalledAt = undefined;
    stalledKind = undefined;
    resetResumeBound();
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (runActive || stalledAt === undefined || !stalledKind) {
      if (!runActive && watchdogAbortPending) {
        watchdogAbortPending = false;
      }
      return;
    }
    const expected = stalledAt;
    const kind = stalledKind;
    const wasWatchdogAbort = watchdogAbortPending;
    stalledAt = undefined;
    stalledKind = undefined;
    watchdogAbortPending = false;

    // Anything appended after the stall (a user message, a tool result, another turn)
    // means the session already moved on and this stall is no longer the live failure.
    if (newestAssistantTimestamp(ctx.sessionManager.getBranch()) !== expected) {
      return;
    }

    if (kind === "thinking_watchdog") {
      if (!wasWatchdogAbort) return;
      pendingLengthSpiralSteer = false;
      if (consecutiveLengthSpirals >= MAX_CONSECUTIVE_LENGTH_SPIRALS) {
        if (!warnedExhausted) {
          warnedExhausted = true;
          ctx.ui.notify(
            `stall-guard: ${MAX_CONSECUTIVE_LENGTH_SPIRALS} thinking spirals in a row; waiting for your input`,
            "warning",
          );
        }
        return;
      }
      consecutiveLengthSpirals += 1;
      await pi.sendUserMessage(THINKING_SPIRAL_CONTINUE_PROMPT, { deliverAs: "followUp" });
      return;
    }

    if (kind === "continuation") {
      pendingLengthSpiralSteer = false;
      if (consecutiveContinuations >= MAX_CONSECUTIVE_CONTINUATIONS) {
        if (!warnedExhausted) {
          warnedExhausted = true;
          ctx.ui.notify(
            `stall-guard: ${MAX_CONSECUTIVE_CONTINUATIONS} provider CONTINUATION limits in a row; waiting for your input`,
            "warning",
          );
        }
        return;
      }
      consecutiveContinuations += 1;
      pi.sendUserMessage(withSalvagedThinking(CONTINUATION_CONTINUE_PROMPT), { deliverAs: "followUp" });
      return;
    }

    if (kind === "length_spiral") {
      pendingLengthSpiralSteer = false;
      if (consecutiveLengthSpirals >= MAX_CONSECUTIVE_LENGTH_SPIRALS) {
        if (!warnedExhausted) {
          warnedExhausted = true;
          ctx.ui.notify(
            `stall-guard: ${MAX_CONSECUTIVE_LENGTH_SPIRALS} maxTokens thinking spirals in a row; waiting for your input`,
            "warning",
          );
        }
        return;
      }
      consecutiveLengthSpirals += 1;
      pi.sendUserMessage(withSalvagedThinking(LENGTH_SPIRAL_CONTINUE_PROMPT), { deliverAs: "followUp" });
      return;
    }

    if (kind === "length_partial") {
      pendingLengthSpiralSteer = false;
      if (consecutivePartialLength >= MAX_CONSECUTIVE_PARTIAL_LENGTH) {
        if (!warnedExhausted) {
          warnedExhausted = true;
          ctx.ui.notify(
            `stall-guard: ${MAX_CONSECUTIVE_PARTIAL_LENGTH} output-length continuations in a row; waiting for your input`,
            "warning",
          );
        }
        return;
      }
      consecutivePartialLength += 1;
      pi.sendUserMessage(PARTIAL_LENGTH_CONTINUE_PROMPT, { deliverAs: "followUp" });
      return;
    }

    if (kind === "empty_thinking_stop") {
      pendingLengthSpiralSteer = false;
      if (consecutiveEmptyThinkingStops >= MAX_CONSECUTIVE_EMPTY_THINKING_STOPS) {
        if (!warnedExhausted) {
          warnedExhausted = true;
          ctx.ui.notify(
            "stall-guard: empty thinking-only response persisted after recovery nudge; waiting for your input",
            "warning",
          );
        }
        return;
      }
      consecutiveEmptyThinkingStops += 1;
      pi.sendUserMessage(withSalvagedThinking(EMPTY_THINKING_CONTINUE_PROMPT), { deliverAs: "followUp" });
      return;
    }

    if (consecutiveResumes >= MAX_CONSECUTIVE_RESUMES) {
      if (!warnedExhausted) {
        warnedExhausted = true;
        ctx.ui.notify(
          `stall-guard: ${MAX_CONSECUTIVE_RESUMES} resumes in a row made no progress; waiting for your input`,
          "warning",
        );
      }
      return;
    }

    consecutiveResumes += 1;
    pi.sendUserMessage(withSalvagedThinking(STALL_CONTINUE_PROMPT), { deliverAs: "followUp" });
  });

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("retry", {
      description: "Retry or continue the session when the last turn errored, stalled, or hit an output limit",
      handler: async (args, ctx) => {
        if (runActive || (typeof ctx?.isIdle === "function" && !ctx.isIdle())) {
          ctx.ui.notify("stall-guard: session is currently active; wait for it to finish before /retry", "warning");
          return;
        }
        const branch = ctx?.sessionManager?.getBranch?.() ?? [];
        let newestMsg: { role?: string } & FinalAssistantMessage | undefined;
        for (let i = branch.length - 1; i >= 0; i -= 1) {
          const entry = branch[i];
          if (entry?.type === "message" && entry.message) {
            newestMsg = entry.message as { role?: string } & FinalAssistantMessage;
            break;
          }
        }
        const note = typeof args === "string" ? args.trim() : "";
        const canRetry =
          newestMsg?.role === "user"
          || (newestMsg?.role === "assistant" && (
            newestMsg.stopReason === "error"
            || newestMsg.stopReason === "aborted"
            || classifyStalledTurn(newestMsg) !== "progress"
          ));
        if (!canRetry && !note) {
          ctx.ui.notify(
            "stall-guard: last turn completed cleanly; nothing to retry (pass a note like '/retry <instruction>' to continue anyway)",
            "info",
          );
          return;
        }
        stalledAt = undefined;
        stalledKind = undefined;
        watchdogAbortPending = false;
        resetResumeBound();
        const kind = newestMsg?.role === "assistant" ? classifyStalledTurn(newestMsg) : "none";
        const prompt =
          note
          || (kind === "length_partial"
            ? PARTIAL_LENGTH_CONTINUE_PROMPT
            : kind === "empty_thinking_stop"
              ? EMPTY_THINKING_CONTINUE_PROMPT
              : kind === "length_spiral"
                ? LENGTH_SPIRAL_CONTINUE_PROMPT
                : kind === "continuation"
                  ? CONTINUATION_CONTINUE_PROMPT
                  : MANUAL_RETRY_CONTINUE_PROMPT);
        ctx.ui.notify("stall-guard: retrying last turn", "info");
        await pi.sendUserMessage(prompt, { deliverAs: "followUp" });
      },
    });
  }
}
