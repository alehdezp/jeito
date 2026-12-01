import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSessionContext, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

interface DumpPayload {
  timestamp: string;
  modelName?: string;
  contextWindow?: number;
  tokenUsage?: { tokens: number | null; percent: number | null };
  systemPrompt: string;
  systemPromptOptions: Record<string, unknown>;
  toolDefinitions: Array<Record<string, unknown>>;
  toolCapture: { status: "available" | "unavailable"; error?: string };
  messages: unknown[] | null;
  messageCapture: { source: "active-session-context" | "context-event" | "agent-end-event"; status: "available" | "unavailable"; error?: string };
}

function automaticCaptureEnabled(): boolean {
  return ["1", "true", "yes", "on"].includes(String(process.env.PI_CONTEXT_DIAGNOSTICS_AUTO ?? "").toLowerCase());
}

function safeLabel(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 60) || "manual";
}

export default function contextDiagnostics(pi: ExtensionAPI) {
  const dumpDirectory = join(getAgentDir(), "context-dumps");

  function collectFullDump(ctx: ExtensionContext, source: DumpPayload["messageCapture"]["source"] = "active-session-context", eventMessages?: unknown[]): DumpPayload {
    const usage = ctx.getContextUsage?.();
    let systemPromptOptions: Record<string, unknown> = {};
    try { systemPromptOptions = (ctx as any).getSystemPromptOptions?.() ?? {}; } catch {}

    let toolDefinitions: Array<Record<string, unknown>> = [];
    const toolCapture: DumpPayload["toolCapture"] = { status: "unavailable" };
    try {
      toolDefinitions = pi.getAllTools().map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        promptGuidelines: tool.promptGuidelines,
        sourceInfo: tool.sourceInfo,
      }));
      toolCapture.status = "available";
    } catch (error) {
      toolCapture.error = error instanceof Error ? error.message : String(error);
    }

    let messages: unknown[] | null = null;
    const messageCapture: DumpPayload["messageCapture"] = { source, status: "unavailable" };
    try {
      if (source === "active-session-context") {
        // The extension context exposes the read-only manager methods, not a
        // messages property or its mutable class's convenience methods.
        messages = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages;
      } else {
        if (!Array.isArray(eventMessages)) throw new Error("Event did not supply a message array");
        messages = [...eventMessages]; // An empty event array is a real empty capture.
      }
      messageCapture.status = "available";
    } catch (error) {
      messageCapture.error = error instanceof Error ? error.message : String(error);
    }

    return {
      timestamp: new Date().toISOString(),
      modelName: ctx.model?.id,
      contextWindow: (ctx.model as any)?.contextWindow,
      tokenUsage: usage ? { tokens: usage.tokens, percent: usage.percent } : undefined,
      systemPrompt: ctx.getSystemPrompt(),
      systemPromptOptions,
      toolDefinitions,
      toolCapture,
      messages,
      messageCapture,
    };
  }

  function writeDump(label: string, dump: DumpPayload): string {
    mkdirSync(dumpDirectory, { recursive: true, mode: 0o700 });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = join(dumpDirectory, `${timestamp}_${randomUUID()}_${safeLabel(label)}.json`);
    writeFileSync(path, JSON.stringify(dump, null, 2), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return path;
  }

  pi.registerCommand("dump-context", {
    description: "Write one private diagnostic dump containing the current prompt, tool schemas, and messages",
    handler: async (args, ctx) => {
      const dump = collectFullDump(ctx);
      const path = writeDump(args, dump);
      const unavailable = [
        dump.messageCapture.status === "unavailable" ? "message capture unavailable; see messageCapture.error" : "",
        dump.toolCapture.status === "unavailable" ? "tool capture unavailable; see toolCapture.error" : "",
      ].filter(Boolean).join("; ");
      ctx.ui.notify(`Sensitive context dump: ${path}${unavailable ? ` (${unavailable})` : ""}`, "warning");
    },
  });

  if (!automaticCaptureEnabled()) return;

  pi.on("context", (event: any, ctx: ExtensionContext) => {
    try { writeDump("pre-llm", collectFullDump(ctx, "context-event", event.messages)); } catch {}
  });
  pi.on("agent_end", (event: any, ctx: ExtensionContext) => {
    try { writeDump("post-turn", collectFullDump(ctx, "agent-end-event", event.messages)); } catch {}
  });
  pi.on("before_agent_start", (event: any, ctx: ExtensionContext) => {
    try {
      const dump = collectFullDump(ctx);
      dump.systemPrompt = event.systemPrompt;
      dump.systemPromptOptions = event.systemPromptOptions ?? dump.systemPromptOptions;
      writeDump("pre-agent", dump);
    } catch {}
  });
}
