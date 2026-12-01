import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
  diffPromptSections,
  formatPromptDiff,
  formatPromptStatus,
} from "./prompt-sections.ts";
import {
  DUPLICATE_SPIN_ENTRY_TYPE,
  DUPLICATE_SPIN_REMINDER,
  INPUT_REMINDER,
  INVERT_ENTRY_TYPE,
  REFRESH_ENTRY_TYPE,
  TOKEN_INTERVAL,
  TWO_STRIKE_INVERT_REMINDER,
  buildReminderCapsule,
  collectSessionMetrics,
  createDuplicateSpinTracker,
  createTwoStrikeTracker,
  formatCount,
  latestRefreshBucket,
  reminderSourceHash,
  tokenBucket,
} from "./append-salience.ts";
import {
  COMPLETION_CLAIM_GATE_ENTRY_TYPE,
  COMPLETION_CLAIM_GATE_TAG,
  createCompletionClaimGate,
  type AssistantMessageLike,
  type CompletionGateEvaluation,
} from "./completion-claim-gate.ts";

// Reminders enter once at Pi's persistent conversation boundary. Rewriting
// the latest user item in each provider request moves the reminder when a new
// user/custom message arrives; changing system instructions invalidates an
// even earlier prefix. Neither mechanism belongs in a payload hook.

export const LENS_ENTRY_TYPE = "harness-partner-lens";

const TOTEM_MARKER = "⟡ Partner — not executor.";

export function partnerMarkerLabel(customType: string): string {
  if (customType === REFRESH_ENTRY_TYPE) return "⟡ Partner refresh";
  if (customType === INVERT_ENTRY_TYPE) return "⟡ 2-strike invert";
  if (customType === DUPLICATE_SPIN_ENTRY_TYPE) return "⟡ Duplicate-spin guard";
  if (customType === COMPLETION_CLAIM_GATE_ENTRY_TYPE) return "⟡ Completion-claim gate";
  return "⟡ Partner lens";
}

// Bright purple via ANSI bright-magenta; theme palettes have no stable
// "purple" style name. Single line, no padding — Text(label, 0, 0).
const ANSI_BRIGHT_PURPLE = "\x1b[95m";
const ANSI_RESET = "\x1b[0m";

export function partnerMarkerLine(customType: string): string {
  return `${ANSI_BRIGHT_PURPLE}${partnerMarkerLabel(customType)}${ANSI_RESET}`;
}

export function isSteerOrAutomatedWakeText(text: string): boolean {
  return (
    /^\s*\/steer\b/i.test(text) ||
    /^\s*steer:/i.test(text) ||
    /^\s*Sub-agent\s+"[^"]+"\s+(?:completed|failed|cancelled|interrupted|pinged)\b/.test(text) ||
    /^\s*Continue from where you left off\.\s+The previous attempt was cut off by a stalled provider stream\b/.test(text) ||
    text.includes("<subagent_report ") ||
    text.trimStart().startsWith(COMPLETION_CLAIM_GATE_TAG)
  );
}
function isAutomatedBeforeAgentStart(event: any, ctx: any, awaitingGateCorrection: boolean): boolean {
  const ev = event && typeof event === "object" ? event : {};
  const prompt = typeof ev.prompt === "string" ? ev.prompt : undefined;
  if (prompt !== undefined && isSteerOrAutomatedWakeText(prompt)) return true;
  const messageType = typeof ev.messageType === "string" ? ev.messageType.toLowerCase() : "";
  if (messageType && messageType !== "user") return true;
  const msg = ev.message && typeof ev.message === "object" ? ev.message : undefined;
  if (msg) {
    if (typeof msg.customType === "string" && msg.customType.length > 0) return true;
    if (typeof msg.role === "string" && msg.role !== "user") return true;
    if (typeof msg.content === "string" && isSteerOrAutomatedWakeText(msg.content)) return true;
  }
  if (typeof ev.customType === "string" && ev.customType.length > 0) return true;
  if (prompt === undefined || !prompt.trim()) {
    if (awaitingGateCorrection) return true;
    const entries = branchEntries(ctx);
    const lastEntry = entries[entries.length - 1];
    if (
      lastEntry
      && (
        lastEntry.type === "custom"
        || lastEntry.customType === COMPLETION_CLAIM_GATE_ENTRY_TYPE
        || (lastEntry.type === "message" && lastEntry.message?.role !== "user")
      )
    ) {
      return true;
    }
  }
  return false;
}

function isGenuineHumanUserStart(event: any, ctx: any, awaitingGateCorrection: boolean): boolean {
  if (isAutomatedBeforeAgentStart(event, ctx, awaitingGateCorrection)) return false;
  const ev = event && typeof event === "object" ? event : {};
  if (typeof ev.prompt === "string" && ev.prompt.trim().length > 0) return true;
  if (ev.message && typeof ev.message === "object" && ev.message.role === "user") return true;
  return false;
}

function branchEntries(ctx: any): any[] {
  return ctx?.sessionManager?.getBranch?.() ?? ctx?.sessionManager?.getEntries?.() ?? [];
}

export function isPerTurnTotemEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JEITO_PER_TURN_TOTEM === "1";
}

export function isPeriodicRefreshEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JEITO_PERIODIC_REFRESH === "1";
}

export function resolveAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".pi", "agent");
}

export function resolveUpstreamAppendPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../config/APPEND_SYSTEM.md");
}

export function resolveActiveAppendPath(cwd?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (typeof cwd === "string" && cwd.trim()) {
    const projectLocal = join(resolve(cwd), ".pi", "APPEND_SYSTEM.md");
    if (existsSync(projectLocal)) return projectLocal;
  }
  return join(resolveAgentDir(env), "APPEND_SYSTEM.md");
}

function atomicWriteFile(targetPath: string, content: string, mode?: number): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmpPath, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
  renameSync(tmpPath, targetPath);
}

function statPromptFile(filePath: string): { exists: boolean; mtimeMs: number; size: number } {
  try {
    const st = statSync(filePath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: -1, size: -1 };
  }
}

export default function promptRuntime(pi: ExtensionAPI) {
  const renderMarker = (entry: any, _view: any, _theme: any) => {
    // Bright purple, single line, zero padding.
    return new Text(partnerMarkerLine(entry?.customType ?? ""), 0, 0);
  };
  pi.registerEntryRenderer(LENS_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(REFRESH_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(INVERT_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(DUPLICATE_SPIN_ENTRY_TYPE, renderMarker as never);
  pi.registerEntryRenderer(COMPLETION_CLAIM_GATE_ENTRY_TYPE, renderMarker as never);

  const tracker = createTwoStrikeTracker();
  const spinTracker = createDuplicateSpinTracker();
  const completionGate = createCompletionClaimGate();
  let isCompacting = false;
  let nudgedForUserTurn = false;
  let pendingCompletionNudge: {
    evaluation: CompletionGateEvaluation;
    assistantTimestamp?: number;
  } | null = null;
  let startupPromptSnapshot: { path: string; exists: boolean; mtimeMs: number; size: number } | null = null;
  let hotReloadCache: { path: string; mtimeMs: number; size: number; text: string } | null = null;

  pi.on("session_start", async (_event, ctx) => {
    const activePath = resolveActiveAppendPath(ctx?.cwd);
    startupPromptSnapshot = { path: activePath, ...statPromptFile(activePath) };
    hotReloadCache = null;
    if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
      tracker.configure({ cwd: ctx.cwd });
    }
    completionGate.reset();
    nudgedForUserTurn = false;
    isCompacting = false;
    pendingCompletionNudge = null;
    try {
      const agentDir = resolveAgentDir();
      const hostAppendPath = join(agentDir, "APPEND_SYSTEM.md");
      const upstreamPath = resolveUpstreamAppendPath();
      if (!existsSync(hostAppendPath) || !existsSync(upstreamPath)) return;

      const upstreamMd = readFileSync(upstreamPath, "utf8");
      const userMd = readFileSync(hostAppendPath, "utf8");
      const diff = diffPromptSections(upstreamMd, userMd);
      if (!diff.hasUpstreamChanges) return;

      const seenPath = join(agentDir, "state", "guidepin-prompt-seen.json");
      let lastSeenRev: string | undefined;
      try {
        if (existsSync(seenPath)) {
          const parsed = JSON.parse(readFileSync(seenPath, "utf8"));
          if (parsed && typeof parsed.lastSeenRev === "string") {
            lastSeenRev = parsed.lastSeenRev;
          }
        }
      } catch {
        // Treat unreadable/corrupt state as unseen and replace atomically below.
      }

      if (lastSeenRev !== diff.upstreamRev) {
        atomicWriteFile(
          seenPath,
          `${JSON.stringify({ lastSeenRev: diff.upstreamRev, seenAt: new Date().toISOString() }, null, 2)}\n`,
          0o600,
        );
        ctx?.ui?.notify?.(
          `⟡ jeito APPEND_SYSTEM.md updated (rev ${diff.upstreamRev} · sections: ${diff.changedIds.join(", ")}). Run /prompt diff or ask your agent to adapt ~/.pi/agent/APPEND_SYSTEM.md if wanted — this notice won't repeat.`,
          "info",
        );
      }
    } catch {
      // Prompt update inspection must never block session startup.
    }
  });

  if (typeof (pi as any).registerCommand === "function") {
    (pi as any).registerCommand("prompt", {
      description: "Inspect, diff, or edit APPEND_SYSTEM.md sections against upstream jeito",
      handler: async (args: string, ctx: any) => {
        const sub = String(args ?? "").trim().split(/\s+/)[0]?.toLowerCase() || "status";
        const activePath = resolveActiveAppendPath(ctx?.cwd);
        const upstreamPath = resolveUpstreamAppendPath();
        const exists = existsSync(activePath);
        const upstreamMd = existsSync(upstreamPath) ? readFileSync(upstreamPath, "utf8") : "";
        const userMd = exists ? readFileSync(activePath, "utf8") : "";

        if (sub === "status") {
          const diff = diffPromptSections(upstreamMd, userMd);
          const message = formatPromptStatus({ activePath, exists, diff });
          ctx?.ui?.notify?.(message, "info");
          return { subcommand: "status", activePath, upstreamPath, exists, diff, message };
        }

        if (sub === "diff") {
          const diff = diffPromptSections(upstreamMd, userMd);
          const message = formatPromptDiff(diff, activePath);
          ctx?.ui?.notify?.(message, "info");
          return { subcommand: "diff", activePath, upstreamPath, exists, diff, message };
        }

        if (sub === "edit") {
          const current = exists ? userMd : upstreamMd;
          if (ctx?.hasUI && typeof ctx?.ui?.editor === "function") {
            const edited = await ctx.ui.editor("APPEND_SYSTEM.md", current);
            if (typeof edited === "string" && (edited !== current || !exists)) {
              atomicWriteFile(activePath, edited, 0o644);
              const message = `Saved ${activePath}. Changes apply on the next message.`;
              ctx?.ui?.notify?.(message, "info");
              return { subcommand: "edit", saved: true, activePath, message };
            }
            const message = `No changes saved to ${activePath}.`;
            ctx?.ui?.notify?.(message, "info");
            return { subcommand: "edit", saved: false, activePath, message };
          }
          const message = `Edit APPEND_SYSTEM.md directly: ${activePath}`;
          ctx?.ui?.notify?.(message, "info");
          return { subcommand: "edit", saved: false, interactive: false, activePath, message };
        }

        const usage = "Usage: /prompt [status | diff | edit]";
        ctx?.ui?.notify?.(usage, "warning");
        return { subcommand: sub, error: usage };
      },
    });
  }

  pi.on("before_agent_start", async (event, ctx) => {
    // Next-message hot-reload: zero cache churn unless active APPEND_SYSTEM.md path/state changed since startup.
    try {
      const activePath = resolveActiveAppendPath(ctx?.cwd);
      const current = statPromptFile(activePath);
      if (!startupPromptSnapshot) {
        startupPromptSnapshot = { path: activePath, ...current };
        hotReloadCache = null;
      } else {
        const pathChanged = startupPromptSnapshot.path !== activePath;
        const stateChanged = (
          pathChanged
          || current.exists !== startupPromptSnapshot.exists
          || (
            current.exists
            && (
              current.mtimeMs !== startupPromptSnapshot.mtimeMs
              || current.size !== startupPromptSnapshot.size
            )
          )
        );
        if (stateChanged) {
          const sysOpts = (event as unknown as { systemPromptOptions?: { appendSystemPrompt?: string } })?.systemPromptOptions;
          if (sysOpts && typeof sysOpts === "object" && !Array.isArray(sysOpts)) {
            if (!current.exists) {
              hotReloadCache = null;
              sysOpts.appendSystemPrompt = "";
            } else {
              if (
                !hotReloadCache
                || hotReloadCache.path !== activePath
                || hotReloadCache.mtimeMs !== current.mtimeMs
                || hotReloadCache.size !== current.size
              ) {
                hotReloadCache = {
                  path: activePath,
                  mtimeMs: current.mtimeMs,
                  size: current.size,
                  text: readFileSync(activePath, "utf8"),
                };
              }
              sysOpts.appendSystemPrompt = hotReloadCache.text;
            }
          }
        }
      }
    } catch {
      // Hot-reload filesystem errors must never break an agent turn.
    }

    const parts: string[] = [];
    const prompt = typeof (event as { prompt?: unknown }).prompt === "string"
      ? (event as { prompt: string }).prompt
      : "";
    if (typeof ctx?.cwd === "string" && ctx.cwd.trim()) {
      tracker.configure({ cwd: ctx.cwd });
    }
    const isAutoOrSteer = isAutomatedBeforeAgentStart(event, ctx, nudgedForUserTurn);
    const isGenuineUserTurn = isGenuineHumanUserStart(event, ctx, nudgedForUserTurn);
    if (isGenuineUserTurn) {
      // Never wipe fault-line history on human replies — preserve cross-turn cluster churn state.
      tracker.observeUserTurn(prompt);
      spinTracker.reset();
      completionGate.reset();
      nudgedForUserTurn = false;
      pendingCompletionNudge = null;
    }
    const addLens = isPerTurnTotemEnabled() && !isAutoOrSteer && !prompt.includes(TOTEM_MARKER);
    if (addLens) parts.push(INPUT_REMINDER);

    let refresh: Record<string, unknown> | undefined;
    if (isPeriodicRefreshEnabled()) {
      try {
        const entries = branchEntries(ctx);
        const session = collectSessionMetrics(entries);
        const usageTokens = ctx?.getContextUsage?.()?.tokens;
        const tokens = typeof usageTokens === "number" && Number.isFinite(usageTokens) && usageTokens >= 0
          ? usageTokens : session.rawTokens;
        const bucket = tokenBucket(tokens);
        if (bucket > latestRefreshBucket(entries, session.compactionId)) {
          const capsule = buildReminderCapsule();
          parts.push(capsule);
          refresh = {
            bucket,
            compactionId: session.compactionId,
            contextTokens: tokens,
            rawTokens: session.rawTokens,
            toolCalls: session.toolCalls,
            sourceHash: reminderSourceHash(capsule),
          };
        }
      } catch {
        // Refresh accounting failures must not suppress opt-in reminders.
      }
    }

    if (!parts.length) return undefined;
    const content = parts.join("\n\n");
    if (addLens) pi.appendEntry(LENS_ENTRY_TYPE, { at: Date.now() });
    if (refresh) {
      pi.appendEntry(REFRESH_ENTRY_TYPE, refresh);
      ctx?.ui?.notify?.(
        `⟡ StateHarness checkpoint · ${formatCount(refresh.contextTokens as number)} tok · bucket ${refresh.bucket} (${TOKEN_INTERVAL / 1000}k cadence)`,
        "info",
      );
    }
    // This diagnostic now contains only the newly persisted reminder, never
    // a provider payload or a copy of the user's message.
    if (process.env.GUIDEPIN_DEBUG) {
      try { writeFileSync(process.env.GUIDEPIN_DEBUG, content); } catch {}
    }
    return {
      message: {
        customType: refresh ? REFRESH_ENTRY_TYPE : LENS_ENTRY_TYPE,
        content,
        display: false,
      },
    };
  });
  pi.on("tool_result", (event, _ctx) => {
    const reminders: string[] = [];
    const gateObs = completionGate.observeToolResult(event as never);
    if (gateObs.warning) {
      reminders.push(gateObs.warning);
    }
    const trigger = tracker.observeToolResult(event as never);
    if (trigger) {
      pi.appendEntry(INVERT_ENTRY_TYPE, {
        at: Date.now(),
        reason: trigger.reason,
        detail: trigger.detail,
        attemptCount: trigger.attemptCount,
        clusterFiles: trigger.clusterFiles,
        lastCleanHeadSha: trigger.lastCleanHeadSha,
      });
      reminders.push(
        trigger.reason === "persistent-failure-fingerprint"
          ? `${TWO_STRIKE_INVERT_REMINDER}\n${trigger.message}`
          : trigger.message,
      );
    }
    const spin = spinTracker.observeToolResult(event as never);
    if (spin) {
      pi.appendEntry(DUPLICATE_SPIN_ENTRY_TYPE, {
        at: Date.now(),
        reason: spin.reason,
        toolName: spin.toolName,
        count: spin.count,
        detail: spin.detail,
      });
      reminders.push(DUPLICATE_SPIN_REMINDER);
    }
    if (!reminders.length) return undefined;
    const baseContent = Array.isArray(event.content) ? event.content : [];
    return {
      content: [...baseContent, { type: "text", text: `\n\n${reminders.join("\n\n")}` }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });

  pi.on("session_before_compact", () => {
    isCompacting = true;
    pendingCompletionNudge = null;
  });
  pi.on("session_compact", () => {
    isCompacting = false;
  });
  pi.on("session_compact_failed", () => {
    isCompacting = false;
  });

  pi.on("agent_end", (event: any, ctx: any) => {
    if (nudgedForUserTurn) {
      pendingCompletionNudge = null;
      return;
    }
    const messages = Array.isArray(event?.messages) ? event.messages : [];
    const last = messages[messages.length - 1] as AssistantMessageLike | undefined;
    const evaluation = completionGate.evaluateAssistantTurn({
      assistantMessage: last,
      isCompacting: isCompacting || Boolean(ctx?.isCompacting) || Boolean(event?.isCompacting),
      aborted: Boolean(event?.aborted),
    });
    if (evaluation.shouldNudge && evaluation.nudgeMessage) {
      pendingCompletionNudge = {
        evaluation,
        assistantTimestamp: typeof last?.timestamp === "number" ? last.timestamp : undefined,
      };
    } else {
      pendingCompletionNudge = null;
    }
  });

  pi.on("agent_settled", (event: any, ctx: any) => {
    if (!pendingCompletionNudge || nudgedForUserTurn) {
      pendingCompletionNudge = null;
      return;
    }
    const pending = pendingCompletionNudge;
    pendingCompletionNudge = null;
    if (isCompacting || Boolean(ctx?.isCompacting) || Boolean(event?.isCompacting)) return;
    if (typeof ctx?.hasPendingMessages === "function" && ctx.hasPendingMessages()) return;

    if (pending.assistantTimestamp !== undefined) {
      const entries = branchEntries(ctx);
      let latestMsg: any;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]?.type === "message") {
          latestMsg = entries[i].message;
          break;
        }
      }
      if (latestMsg && (latestMsg.role !== "assistant" || latestMsg.timestamp !== pending.assistantTimestamp)) {
        return;
      }
    }

    const msg = pending.evaluation.nudgeMessage;
    if (!msg) return;
    nudgedForUserTurn = true;
    completionGate.markNudged();
    pi.appendEntry(COMPLETION_CLAIM_GATE_ENTRY_TYPE, {
      at: Date.now(),
      matchedClaim: pending.evaluation.matchedClaim,
      lastMutationSeq: pending.evaluation.lastMutationSeq,
      lastVerifiedSeq: pending.evaluation.lastVerifiedSeq,
      unverifiedFiles: pending.evaluation.unverifiedFiles,
      unresolvedFailedTestFiles: pending.evaluation.unresolvedFailedTestFiles,
      retractedCount: pending.evaluation.retractedBeliefs.length,
    });
    if (typeof (pi as any).sendMessage === "function") {
      (pi as any).sendMessage(
        {
          customType: COMPLETION_CLAIM_GATE_ENTRY_TYPE,
          content: msg,
          display: false,
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } else if (typeof (pi as any).sendUserMessage === "function") {
      (pi as any).sendUserMessage(msg, { deliverAs: "followUp" });
    }
  });
}
