import { createHash } from "node:crypto";
import { buildSessionContext, convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildEnhancementInstruction } from "./instruction.ts";
import { clean } from "./clean.ts";

export type Usage = { input: number; cacheRead: number; cacheWrite: number; output: number; totalTokens: number };
export type Outcome = { ok: true; text: string; usage: Usage } | { ok: false; category: string; reason: string };
export type Progress = { thinking: string; text: string };
export type Feedback = { previousCandidate: string; userFeedback: string };
type Tool = { name: string; description: string; parameters: any; constrainedSampling?: any };
export type MainRequestHint = {
  sessionId: string;
  provider: string;
  modelId: string;
  toolNames?: string[];
  promptCacheKey?: string;
  hasPromptCacheRetention?: boolean;
  serviceTier?: string;
  headers?: Record<string, string>;
};
export type Capture = {
  key: string;
  draft: string;
  guidelines: string | null;
  editorText: string;
  sessionId: string;
  leafId: string | null;
  model: any;
  reasoning: any;
  systemPrompt: string;
  messages: any[];
  tools: Tool[];
  useTranscriptSystemHead: boolean;
  hint?: MainRequestHint;
  contextSource: string;
  stream: ExtensionContext["modelRegistry"]["streamSimple"];
  signal?: AbortSignal;
};
export type Operation = {
  id: number;
  capture: Capture;
  controller: AbortController;
  progress: Progress;
  outcome?: Outcome;
  delivery: "direct" | "review";
  handled: boolean;
  result: Promise<Outcome>;
  subscribe: (listener: (operation: Operation) => void) => () => void;
};

export function hash(value: unknown): string {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value) ?? "undefined").digest("hex").slice(0, 16);
}

const OBSERVED_HEADER_RE = /^(?:x-bili-plugin(?:-[a-z0-9-]+)?|x-session-id|session[_-]id|x-prompt-cache(?:-[a-z0-9-]+)?|x-affinity(?:-[a-z0-9-]+)?)$/i;
const SECRET_HEADER_RE = /auth|key|token|secret|cookie/i;

function extractPayloadToolList(payload: any): { container: any; prop: string; list: any[] } | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const root = payload.request && typeof payload.request === "object" && !Array.isArray(payload.request) ? payload.request : payload;
  if (!Array.isArray(root.tools) || root.tools.length === 0) return undefined;
  if (root.tools.length === 1 && Array.isArray(root.tools[0]?.functionDeclarations)) {
    return { container: root.tools[0], prop: "functionDeclarations", list: root.tools[0].functionDeclarations };
  }
  return { container: root, prop: "tools", list: root.tools };
}

function payloadToolName(tool: any): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  if (typeof tool.name === "string" && tool.name) return tool.name;
  if (typeof tool.function?.name === "string" && tool.function.name) return tool.function.name;
  if (typeof tool.custom?.name === "string" && tool.custom.name) return tool.custom.name;
  if (typeof tool.toolSpec?.name === "string" && tool.toolSpec.name) return tool.toolSpec.name;
  return undefined;
}

function hasSensitiveToolOrderMetadata(tools: any[]): boolean {
  return tools.some(tool => tool && typeof tool === "object" && (
    Object.prototype.hasOwnProperty.call(tool, "cache_control")
    || Object.prototype.hasOwnProperty.call(tool, "defer_loading")
  ));
}

/** Read-only observer of main-request transport/cache invariants (never mirrors messages/system/auth). */
export class MainRequestObserver {
  private hint?: MainRequestHint;
  private headers?: { sessionId: string; provider: string; modelId: string; headers: Record<string, string> };

  clear(): void {
    this.hint = undefined;
    this.headers = undefined;
  }

  observeHeaders(ctx: Pick<ExtensionContext, "model" | "sessionManager">, headers: unknown): void {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const provider = ctx.model?.provider;
    const modelId = ctx.model?.id;
    if (!sessionId || !provider || !modelId || !headers || typeof headers !== "object") return;
    const picked: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof v !== "string" || !v) continue;
      if (SECRET_HEADER_RE.test(k) || !OBSERVED_HEADER_RE.test(k)) continue;
      picked[k.toLowerCase()] = v;
    }
    if (Object.keys(picked).length > 0) this.headers = { sessionId, provider, modelId, headers: picked };
  }

  observePayload(ctx: Pick<ExtensionContext, "model" | "sessionManager">, payload: unknown): void {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const provider = ctx.model?.provider;
    const modelId = ctx.model?.id;
    if (!sessionId || !provider || !modelId || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const record = payload as Record<string, unknown>;
    const extracted = extractPayloadToolList(record);
    const names = extracted && !hasSensitiveToolOrderMetadata(extracted.list)
      ? extracted.list.map(payloadToolName)
      : undefined;
    const toolNames = names && names.length > 0 && names.every((n): n is string => typeof n === "string") ? names : undefined;
    const promptCacheKey = typeof record.prompt_cache_key === "string" && record.prompt_cache_key ? record.prompt_cache_key : undefined;
    const hasPromptCacheRetention = typeof record.prompt_cache_retention === "string";
    const serviceTier = typeof record.service_tier === "string" && record.service_tier ? record.service_tier : undefined;
    this.hint = { sessionId, provider, modelId, toolNames, promptCacheKey, hasPromptCacheRetention, serviceTier };
  }

  snapshot(ctx: Pick<ExtensionContext, "model" | "sessionManager">): MainRequestHint | undefined {
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const provider = ctx.model?.provider;
    const modelId = ctx.model?.id;
    if (!sessionId || !provider || !modelId) return undefined;
    const matchesHint = this.hint && this.hint.sessionId === sessionId && this.hint.provider === provider && this.hint.modelId === modelId ? this.hint : undefined;
    const matchesHeaders = this.headers && this.headers.sessionId === sessionId && this.headers.provider === provider && this.headers.modelId === modelId ? this.headers.headers : undefined;
    if (!matchesHint && !matchesHeaders) return undefined;
    return {
      sessionId, provider, modelId,
      ...(matchesHint?.toolNames ? { toolNames: [...matchesHint.toolNames] } : {}),
      ...(matchesHint?.promptCacheKey ? { promptCacheKey: matchesHint.promptCacheKey } : {}),
      ...(matchesHint ? { hasPromptCacheRetention: matchesHint.hasPromptCacheRetention } : {}),
      ...(matchesHint?.serviceTier ? { serviceTier: matchesHint.serviceTier } : {}),
      ...(matchesHeaders ? { headers: { ...matchesHeaders } } : {}),
    };
  }
}

export function applyMainRequestHintToPayload(payload: unknown, hint?: MainRequestHint): unknown {
  if (!hint || !payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  let current: any = payload;
  let changed = false;
  const cloneTop = () => {
    if (current === payload) current = { ...(payload as Record<string, unknown>) };
  };

  if (hint.toolNames?.length) {
    const extracted = extractPayloadToolList(current);
    if (extracted && extracted.list.length === hint.toolNames.length && !hasSensitiveToolOrderMetadata(extracted.list)) {
      const byName = new Map<string, any>();
      let valid = true;
      for (const tool of extracted.list) {
        const name = payloadToolName(tool);
        if (!name || byName.has(name)) { valid = false; break; }
        byName.set(name, tool);
      }
      if (valid && hint.toolNames.every(name => byName.has(name))) {
        const currentNames = extracted.list.map(payloadToolName);
        if (currentNames.some((name, idx) => name !== hint.toolNames![idx])) {
          const reordered = hint.toolNames.map(name => byName.get(name));
          cloneTop();
          const root = current.request && typeof current.request === "object" && !Array.isArray(current.request)
            ? (current.request = { ...current.request })
            : current;
          if (extracted.prop === "functionDeclarations") {
            root.tools = [{ ...root.tools[0], functionDeclarations: reordered }, ...root.tools.slice(1)];
          } else {
            root.tools = reordered;
          }
          changed = true;
        }
      }
    }
  }

  if (hint.promptCacheKey && current.prompt_cache_key === undefined && ("messages" in current || "input" in current)) {
    cloneTop();
    current.prompt_cache_key = hint.promptCacheKey;
    changed = true;
  }
  if (hint.hasPromptCacheRetention === false && typeof current.prompt_cache_retention === "string") {
    cloneTop();
    delete current.prompt_cache_retention;
    changed = true;
  }
  if (hint.serviceTier && current.service_tier === undefined) {
    cloneTop();
    current.service_tier = hint.serviceTier;
    changed = true;
  }
  return changed ? current : undefined;
}

/** Capture before awaiting credentials: later session/editor/model changes cannot alter this request. */
export function captureRewrite(ctx: ExtensionContext, pi: ExtensionAPI, draft: string, guidelines: string | null, feedback?: Feedback, hint?: MainRequestHint): Capture {
  if (!ctx.model) throw new Error("No model selected");
  if (typeof ctx.modelRegistry.streamSimple !== "function") throw new Error("Draft Lift requires Pi 0.87.1 or newer with modelRegistry.streamSimple");
  const model = structuredClone(ctx.model);
  const sessionId = ctx.sessionManager.getSessionId();
  const leafId = ctx.sessionManager.getLeafId() ?? null;
  const editorText = ctx.ui.getEditorText();
  const systemPrompt = ctx.getSystemPrompt();
  const allByName = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
  let tools: Tool[] = structuredClone(
    pi.getActiveTools()
      .map(name => allByName.get(name))
      .filter((tool): tool is NonNullable<typeof tool> => tool !== undefined)
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...((tool as any).constrainedSampling !== undefined ? { constrainedSampling: (tool as any).constrainedSampling } : {}),
      })),
  );
  let messages = structuredClone(buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId()).messages ?? []);
  let contextSource = "buildSessionContext(entries, leafId)";
  // Tooltap owns its history rewrite. The per-instance event is synchronous and side-effect free.
  let projection: { messages: any[]; tools: Tool[] } | { error: string } | undefined;
  let replies = 0;
  pi.events.emit("tooltap:project-context:v1", { sessionId, model, messages, tools, reply(result: typeof projection) { replies++; projection = result; } });
  if (replies > 1) throw new Error("Multiple Tooltap context projection owners replied");
  if (replies && !projection) throw new Error("Empty Tooltap context projection reply");
  if (projection) {
    if ("error" in projection) throw new Error(projection.error);
    if (!Array.isArray(projection.messages) || !Array.isArray(projection.tools)) throw new Error("Invalid Tooltap context projection");
    messages = structuredClone(projection.messages);
    tools = structuredClone(projection.tools);
    contextSource += "+tooltap";
  }
  // When the session transcript already starts with Pi 0.87+'s initial role:system message
  // (carrying frozen sections + toolsAdded plus any mid-conversation deltas), preserve those
  // system entries verbatim — stripping hidden declarations (mirroring Pi's
  // _installHiddenDeclarationsProjection) so the wire prefix matches the main agent loop byte-for-byte.
  // Only synthesize { systemPrompt, tools } when no head system entry exists (e.g. turn 1 or legacy).
  const useTranscriptSystemHead = messages[0]?.role === "system";
  if (useTranscriptSystemHead) {
    const visibleByName = new Map(tools.map(tool => [tool.name, tool]));
    const transcriptActive = new Set<string>();
    for (const msg of messages) {
      if (msg?.role !== "system") continue;
      for (const removed of msg.toolsRemoved ?? []) {
        if (typeof removed?.name === "string") transcriptActive.delete(removed.name);
      }
      for (const added of msg.toolsAdded ?? []) {
        if (typeof added?.name === "string") transcriptActive.add(added.name);
      }
    }
    const hiddenNames = new Set<string>();
    for (const name of transcriptActive) {
      if (!visibleByName.has(name)) hiddenNames.add(name);
    }
    if (hiddenNames.size > 0) {
      messages = messages.map(msg => {
        if (msg?.role !== "system" || (!msg.toolsAdded && !msg.toolsRemoved)) return msg;
        const { toolsAdded, toolsRemoved, ...rest } = msg;
        const added = Array.isArray(toolsAdded) ? toolsAdded.filter((tool: any) => !hiddenNames.has(tool?.name)) : [];
        const removed = Array.isArray(toolsRemoved) ? toolsRemoved.filter((tool: any) => !hiddenNames.has(tool?.name)) : [];
        return {
          ...rest,
          ...(added.length > 0 ? { toolsAdded: added } : {}),
          ...(removed.length > 0 ? { toolsRemoved: removed } : {}),
        };
      });
    }
  }
  messages = convertToLlm((useTranscriptSystemHead ? messages : messages.filter(message => message.role !== "system")) as any);
  if (useTranscriptSystemHead) contextSource += "+transcript-system";
  const thinking = pi.getThinkingLevel();
  const reasoning = thinking === "off" ? undefined : thinking;
  const instruction = buildEnhancementInstruction(draft, feedback, guidelines, model.id);
  messages.push({ role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() });
  // Generated timestamps are deliberately excluded; equivalent invocations share the pending operation.
  const identityMessages = messages.slice(0, -1);
  const key = hash({ sessionId, leafId, model, reasoning, systemPrompt, messages: identityMessages, instruction, tools, useTranscriptSystemHead, hint, editorText });
  return { key, draft, guidelines, editorText, sessionId, leafId, model, reasoning, systemPrompt, messages, tools, useTranscriptSystemHead, hint, contextSource, stream: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry), signal: ctx.signal };
}

function errorText(error: any): string {
  return error?.errorMessage ?? error?.message ?? String(error);
}

const BILI_INTERCEPT_STATE = Symbol.for("billion-context.native-intercept-state");

function biliAttributionHeaders(sessionId: string): Record<string, string> | undefined {
  if (!sessionId) return undefined;
  const state = (globalThis as Record<symbol, unknown>)[BILI_INTERCEPT_STATE] as { toolsReady?: unknown; takeoverGate?: unknown; origin?: unknown } | undefined;
  if (!state || typeof state !== "object") return undefined;
  if (state.toolsReady === undefined && state.takeoverGate === undefined && typeof state.origin !== "string") return undefined;
  return { "x-bili-plugin": "pi", "x-bili-plugin-conversation": sessionId };
}

async function execute(operation: Operation, update: () => void): Promise<Outcome> {
  const { capture, controller } = operation;
  const signal = controller.signal;
  signal.throwIfAborted();
  const biliHeaders = biliAttributionHeaders(capture.sessionId);
  const mergedHeaders = capture.hint?.headers || biliHeaders
    ? { ...biliHeaders, ...capture.hint?.headers }
    : undefined;
  const requestContext = capture.useTranscriptSystemHead
    ? { messages: capture.messages }
    : { systemPrompt: capture.systemPrompt, messages: capture.messages, tools: capture.tools };
  const onPayload = capture.hint
    ? (payload: unknown) => applyMainRequestHintToPayload(payload, capture.hint)
    : undefined;
  const stream = capture.stream(capture.model, requestContext, {
    signal, sessionId: capture.sessionId, reasoning: capture.reasoning, transport: "auto",
    ...(mergedHeaders ? { headers: mergedHeaders } : {}),
    ...(onPayload ? { onPayload } : {}),
  });
  let response: any;
  let sawToolCall = false;
  for await (const event of stream) {
    signal.throwIfAborted();
    if (event.type === "thinking_delta") operation.progress.thinking += event.delta;
    else if (event.type === "text_delta") operation.progress.text += event.delta;
    else if (event.type === "toolcall_start" || event.type === "toolcall_end") sawToolCall = true;
    else if (event.type === "error") return { ok: false, category: "provider_error", reason: errorText(event.error) };
    else if (event.type === "done") { response = event.message; break; }
    update();
  }
  if (!response) return { ok: false, category: "interrupted_stream", reason: "Stream ended without a response" };
  const content = response.content ?? [];
  if (sawToolCall || content.some((part: any) => part.type === "toolCall" || part.type === "tool_use")) return { ok: false, category: "unexpected_tool_call", reason: "Model requested a tool instead of completing the rewrite; no tool was executed" };
  if (response.stopReason === "error" || response.stopReason === "aborted") return { ok: false, category: response.stopReason, reason: response.errorMessage ?? "Provider did not complete the rewrite" };
  if (response.stopReason === "length") return { ok: false, category: "output_truncated", reason: "Rewrite exceeded the output limit" };
  const raw = content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
  const marker = raw.match(/\[\[REWRITE\]\]([\s\S]*?)\[\[\/REWRITE\]\]/);
  const text = clean(marker ? marker[1].trim() : raw);
  if (!text) return { ok: false, category: "empty_output", reason: `No text output (stop: ${response.stopReason ?? "unknown"})` };
  const usage = Object.fromEntries(["input", "cacheRead", "cacheWrite", "output", "totalTokens"].map(key => [key, response.usage?.[key] ?? 0])) as Usage;
  return { ok: true, text, usage };
}

/** One loaded extension owns one operation. A terminal operation remains available for review. */
export class RewriteOwner {
  current?: Operation;
  private sequence = 0;

  start(capture: Capture, delivery: Operation["delivery"]): Operation {
    if (this.current && !this.current.outcome && this.current.capture.key === capture.key) {
      if (delivery === "review") this.current.delivery = "review";
      return this.current;
    }
    this.cancel("Superseded by a new rewrite");
    const controller = new AbortController();
    const listeners = new Set<(operation: Operation) => void>();
    let resolve!: (outcome: Outcome) => void;
    const operation: Operation = {
      id: ++this.sequence, capture, controller, delivery, handled: false, progress: { thinking: "", text: "" },
      result: new Promise(done => { resolve = done; }),
      subscribe(listener) { listeners.add(listener); listener(operation); return () => { listeners.delete(listener); }; },
    };
    const emit = () => { for (const listener of listeners) { try { listener(operation); } catch { /* A view cannot fail the request. */ } } };
    const onHostAbort = () => controller.abort("Cancelled by Pi");
    const finish = (outcome: Outcome) => {
      if (operation.outcome) return;
      operation.outcome = outcome;
      capture.signal?.removeEventListener("abort", onHostAbort);
      controller.signal.removeEventListener("abort", onAbort);
      emit();
      listeners.clear();
      resolve(outcome);
    };
    const onAbort = () => finish({ ok: false, category: "cancelled", reason: String(controller.signal.reason ?? "Cancelled") });
    controller.signal.addEventListener("abort", onAbort, { once: true });
    this.current = operation;
    capture.signal?.addEventListener("abort", onHostAbort, { once: true });
    if (capture.signal?.aborted) onHostAbort();
    else void execute(operation, () => { if (this.current === operation && !operation.outcome) emit(); }).then(finish, error => finish({ ok: false, category: controller.signal.aborted ? "cancelled" : "provider_error", reason: errorText(error) }));
    return operation;
  }

  owns(operation: Operation): boolean { return this.current === operation; }
  cancel(reason = "Cancelled"): void {
    if (this.current && !this.current.outcome) this.current.controller.abort(reason);
  }
  reset(reason: string): void { this.cancel(reason); this.current = undefined; }
}
