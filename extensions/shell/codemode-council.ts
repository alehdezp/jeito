// In-REPL Multi-Mind Dialectical Engine (`intent.spar`, `intent.poke`, `intent.spine` & `council.*` alias).
// Uses Pi's native `ctx.modelRegistry.streamSimple` directly (0 new top-level tool schemas, 0 OS-pane yields,
// works identically in Herdr, Ghostty CLI, spawned subagents, and headless `pi -p` runs).
// Auto-anchors every brainstorm room to the session's chronological Verbatim Human-Intent Spine (zero lead-agent spin).

const AUTOMATED_WAKE_RE =
  /^\s*(?:\/steer\b|steer:|Sub-agent\s+"[^"]+"\s+(?:completed|failed|cancelled|interrupted|pinged)|Persistent specialist\s+"[^"]+"\s+completed|\[Subagent\s+"[^"]+"\s+auto-folded|\[smart:|\[Zoom-Out Check\]|\[Alignment Check\]|\[completion-claim-gate\]|\[HARNESS-NOTE|\[UNRESOLVED FAILING TEST|\[2-strike-invert\]|Continue from where you left off\.)/i;

function stripAcpTags(raw: string): string {
  return raw.replace(/<acp\b[^>]*>m\d+<\/acp>\s*/gi, "").trim();
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && typeof p === "object" && (p as any).type === "text" && typeof (p as any).text === "string")
    .map((p) => String((p as any).text))
    .join("\n");
}

function compactLongPaste(text: string, maxChars = 480): string {
  const clean = stripAcpTags(text);
  if (clean.length <= maxChars) return clean;
  const head = clean.slice(0, Math.floor(maxChars * 0.72)).trimEnd();
  const tail = clean.slice(-Math.floor(maxChars * 0.22)).trimStart();
  return `${head} … [pasted block condensed] … ${tail}`;
}

export interface IntentSpineSnapshot {
  ok: true;
  count: number;
  prompts: Array<{ index: number; text: string }>;
  text: string;
}

export function extractSessionIntentSpine(ctx: any, maxPrompts = 10): IntentSpineSnapshot {
  const prompts: Array<{ index: number; text: string }> = [];
  try {
    const entries: any[] = typeof ctx?.sessionManager?.getEntries === "function"
      ? ctx.sessionManager.getEntries()
      : [];
    let humanIdx = 0;
    for (const entry of entries) {
      const msg = entry?.type === "message" ? entry.message : entry?.message ?? entry;
      if (!msg || msg.role !== "user") continue;
      const raw = stripAcpTags(extractMessageText(msg.content));
      if (!raw || AUTOMATED_WAKE_RE.test(raw) || raw.includes("<subagent_report ")) continue;
      humanIdx += 1;
      prompts.push({ index: humanIdx, text: compactLongPaste(raw) });
    }
  } catch {}

  const kept = prompts.length <= maxPrompts
    ? prompts
    : [prompts[0]!, ...prompts.slice(-(maxPrompts - 1))];
  const text = kept.length > 0
    ? kept.map((p) => `[Human #${p.index}]: ${p.text}`).join("\n")
    : "(no human prompt history captured yet)";
  return { ok: true, count: kept.length, prompts: kept, text };
}

interface CouncilPeerTurn {
  role: "user" | "assistant";
  text: string;
}

interface CouncilRoomState {
  id: string;
  question: string;
  context: string;
  intentSpineText: string;
  rounds: number;
  inventorHistory: CouncilPeerTurn[];
  skepticHistory: CouncilPeerTurn[];
}

const COUNCIL_STORE_KEY = "__jeito_council_rooms_v1__";

const INVENTOR_SYSTEM_PROMPT = [
  "You are Council Peer A (Blind First-Principles Paradigm Dissolver) inside an asymmetric 2-peer brainstorm room.",
  "You are intentionally kept BLIND to the lead mind's draft plan so you discover genuinely orthogonal design basins across ALL stack layers (product/UX workflow, platform/runtime constraints, physical/operational reality, data representation, and failure recovery).",
  "HARD RULES (<=220 words, zero flattery, zero generic textbook filler):",
  "1. Propose 1-2 non-obvious architectures or representations that dissolve competing constraints with fewer moving parts, giving concrete HOWs (exact entities/contracts, input -> output behavior, and quantitative workload math where relevant).",
  "2. Name your own design's sharpest failure boundary and the concrete workload condition that flips the choice.",
].join("\n");

const SKEPTIC_SYSTEM_PROMPT = [
  "You are Council Peer B (Hostile-Reality & Cross-Layer Breaker) inside an asymmetric 2-peer brainstorm room.",
  "You receive the lead mind's initial hypothesis/plan (`myHypothesis`). Never apply conservative YAGNI vetoes — shatter `myHypothesis` strictly on CAUSAL MECHANICS and UNEXAMINED REALITY LAYERS.",
  "HARD RULES (<=220 words, zero flattery, zero polite softening):",
  "1. Attack the exact layers `myHypothesis` ignored or quietly assumed away: host platform/runtime physics, operational/deployment boundaries, human/shared-identity behavior, internal contradictions between sections, legacy unmigrated artifacts, teardown/concurrency races, or unasked prematurely-locked product choices.",
  "2. Walk 2-3 concrete ugly break sequences (`real-world condition + action -> broken outcome`) and name any irreducible user decision that `myHypothesis` prematurely hardcoded as settled.",
].join("\n");

async function runSingleStream(
  ctx: any,
  systemPrompt: string,
  history: CouncilPeerTurn[],
  signal?: AbortSignal,
  mockResponder?: (role: "inventor" | "skeptic", wave: number, prompt: string) => Promise<string> | string,
  peerRole: "inventor" | "skeptic" = "inventor",
  wave = 1,
  reasoning: "low" | "medium" | "high" = "medium",
  perWaveTimeoutMs = 48_000,
): Promise<string> {
  const lastUserPrompt = history.filter((h) => h.role === "user").at(-1)?.text ?? "";
  if (typeof mockResponder === "function") {
    return String(await mockResponder(peerRole, wave, lastUserPrompt)).trim();
  }
  const streamSimple = ctx?.modelRegistry?.streamSimple;
  const model = ctx?.model;
  if (typeof streamSimple !== "function" || !model) {
    throw new Error("council.spar requires an active Pi modelRegistry.streamSimple runtime");
  }
  const messages = history.map((turn, idx) => ({
    role: turn.role,
    content: [{ type: "text", text: turn.text }],
    timestamp: Date.now() + idx,
  }));
  const sessionId = typeof ctx?.sessionManager?.getSessionId === "function"
    ? ctx.sessionManager.getSessionId()
    : undefined;
  const waveTimeout = AbortSignal.timeout(perWaveTimeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, waveTimeout]) : waveTimeout;
  const stream = streamSimple.call(
    ctx.modelRegistry,
    model,
    { systemPrompt, messages, tools: [] },
    { signal: combinedSignal, ...(sessionId ? { sessionId } : {}), reasoning, transport: "auto" },
  );
  let text = "";
  let doneMsg: any;
  for await (const ev of stream) {
    if (combinedSignal.aborted) throw new Error("council stream aborted or timed out");
    if (ev?.type === "text_delta" && typeof ev.delta === "string") {
      text += ev.delta;
    } else if (ev?.type === "error") {
      const msg = ev?.error?.errorMessage ?? ev?.error?.message ?? String(ev?.error ?? "stream error");
      throw new Error(`council provider error: ${msg}`);
    } else if (ev?.type === "done") {
      doneMsg = ev.message;
      break;
    }
  }
  if (!text.trim() && Array.isArray(doneMsg?.content)) {
    text = extractMessageText(doneMsg.content);
  }
  return text.trim();
}

export interface CouncilKvStore {
  get(key: string): unknown;
  set(key: string, value: unknown): unknown;
}

function getRoomsMap(store: CouncilKvStore): Record<string, CouncilRoomState> {
  const existing = store.get(COUNCIL_STORE_KEY);
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    return existing as Record<string, CouncilRoomState>;
  }
  const fresh: Record<string, CouncilRoomState> = {};
  store.set(COUNCIL_STORE_KEY, fresh);
  return fresh;
}

export async function executeIntentSpar(
  rawArgs: unknown,
  ctx: any,
  store: CouncilKvStore,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const obj = typeof rawArgs === "string"
    ? { question: rawArgs }
    : rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  const question = String(obj.question ?? obj.goal ?? obj.topic ?? obj.prompt ?? "").trim();
  if (!question) {
    return { ok: false, error: "council.spar / intent.spar requires a non-empty question or design problem" };
  }
  const factualContext = String(obj.context ?? obj.facts ?? "").trim();
  const rawHypothesis = obj.myHypothesis ?? obj.myPlan ?? obj.hypothesis ?? obj.draft ?? "";
  const myHypothesis = typeof rawHypothesis === "string"
    ? rawHypothesis.trim()
    : rawHypothesis && typeof rawHypothesis === "object"
      ? JSON.stringify(rawHypothesis, null, 2)
      : "";
  if (myHypothesis.length < 120) {
    return {
      ok: false,
      error:
        "council.spar(question, { myHypothesis }) requires `myHypothesis` (>=120 chars summarizing your own first-principles thesis, key assumptions, and top open doubt) — form your own full-stack reasoning FIRST so council acts as an additive high-thinking adversary rather than anchoring initial framing.",
    };
  }
  const reasoning: "low" | "medium" | "high" = obj.depth === "deep" ? "high" : "medium";
  const mockResponder = typeof (obj as any)._mockResponder === "function" ? (obj as any)._mockResponder : undefined;
  const spine = extractSessionIntentSpine(ctx);
  const blindInventorPacket = [
    "=== VERBATIM HUMAN-INTENT SPINE (DO NOT DRIFT FROM THESE RULINGS) ===",
    spine.text,
    "",
    "=== PROBLEM / DECISION FORK ===",
    question,
    ...(factualContext ? ["", "=== OBSERVED RAW FACTS / CONSTRAINTS ===", factualContext] : []),
  ].join("\n");
  const targetedSkepticPacket = [
    blindInventorPacket,
    "",
    "=== LEAD MIND'S INITIAL HYPOTHESIS TO ATTACK ACROSS OMITTED LAYERS ===",
    myHypothesis,
  ].join("\n");

  const invHistory: CouncilPeerTurn[] = [{ role: "user", text: blindInventorPacket }];
  const skepHistory: CouncilPeerTurn[] = [{ role: "user", text: targetedSkepticPacket }];

  // Single Asymmetric Parallel Wave (~16-24s total, resilient if 1 peer hits provider jitter)
  const [invSettled, skepSettled] = await Promise.allSettled([
    runSingleStream(ctx, INVENTOR_SYSTEM_PROMPT, invHistory, signal, mockResponder, "inventor", 1, reasoning),
    runSingleStream(ctx, SKEPTIC_SYSTEM_PROMPT, skepHistory, signal, mockResponder, "skeptic", 1, reasoning),
  ]);
  if (invSettled.status === "rejected" && skepSettled.status === "rejected") {
    throw invSettled.reason;
  }
  const invOut = invSettled.status === "fulfilled" ? invSettled.value : "(Peer A timed out under provider load; evaluate Peer B independently)";
  const skepOut = skepSettled.status === "fulfilled" ? skepSettled.value : "(Peer B timed out under provider load; evaluate Peer A independently)";
  invHistory.push({ role: "assistant", text: invOut });
  skepHistory.push({ role: "assistant", text: skepOut });

  const rooms = getRoomsMap(store);
  const id = `spar-${Object.keys(rooms).length + 1}`;
  rooms[id] = {
    id,
    question,
    context: factualContext,
    intentSpineText: spine.text,
    rounds: 1,
    inventorHistory: invHistory,
    skepticHistory: skepHistory,
  };
  store.set(COUNCIL_STORE_KEY, rooms);
  store.set("__jeito_council_last_id__", id);

  return {
    ok: true,
    id,
    rounds: 1,
    intentAnchorsUsed: spine.count,
    inventor: invOut,
    skeptic: skepOut,
    text: `[council ${id} · asymmetric HIGH parallel wave · ${spine.count} human intent anchor(s)]\n\n## Peer A — Blind First-Principles Rival (Unanchored by myHypothesis)\n${invOut}\n\n## Peer B — Cross-Layer Reality Breaker (Attacking myHypothesis)\n${skepOut}`,
  };
}

export async function executeIntentPoke(
  rawArgs: unknown,
  ctx: any,
  store: CouncilKvStore,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const obj = typeof rawArgs === "string"
    ? { challenge: rawArgs }
    : rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  const rooms = getRoomsMap(store);
  const lastId = String(store.get("__jeito_council_last_id__") ?? "");
  let id = String(obj.id ?? "").trim();
  let challenge = String(obj.challenge ?? obj.poke ?? obj.question ?? obj.message ?? "").trim();
  if (id && !rooms[id] && !challenge) {
    challenge = id;
    id = lastId;
  }
  if (!id) id = lastId;
  const room = id ? rooms[id] : undefined;
  if (!room) {
    return { ok: false, error: "council.poke requires an active spar id (call council.spar(question) first)" };
  }
  if (!challenge) {
    return { ok: false, error: "council.poke requires a non-empty challenge or follow-up question" };
  }
  const mockResponder = typeof (obj as any)._mockResponder === "function" ? (obj as any)._mockResponder : undefined;
  const nextRound = room.rounds + 1;
  const pokeText = `LEAD CO-FOUNDER SQUEEZE (Round ${nextRound} — re-check against Human-Intent Spine, zero flattery, concrete HOW only):\n${challenge}`;
  room.inventorHistory.push({ role: "user", text: pokeText });
  room.skepticHistory.push({ role: "user", text: pokeText });

  const pokeReasoning: "low" | "medium" | "high" = obj.depth === "deep" ? "high" : "medium";
  const [invPoke, skepPoke] = await Promise.allSettled([
    runSingleStream(ctx, INVENTOR_SYSTEM_PROMPT, room.inventorHistory, signal, mockResponder, "inventor", nextRound, pokeReasoning),
    runSingleStream(ctx, SKEPTIC_SYSTEM_PROMPT, room.skepticHistory, signal, mockResponder, "skeptic", nextRound, pokeReasoning),
  ]);
  if (invPoke.status === "rejected" && skepPoke.status === "rejected") {
    throw invPoke.reason;
  }
  const invReply = invPoke.status === "fulfilled" ? invPoke.value : "(Peer A timed out under provider load; evaluate Peer B independently)";
  const skepReply = skepPoke.status === "fulfilled" ? skepPoke.value : "(Peer B timed out under provider load; evaluate Peer A independently)";
  room.inventorHistory.push({ role: "assistant", text: invReply });
  room.skepticHistory.push({ role: "assistant", text: skepReply });
  room.rounds = nextRound;
  rooms[room.id] = room;
  store.set(COUNCIL_STORE_KEY, rooms);

  return {
    ok: true,
    id: room.id,
    rounds: room.rounds,
    inventor: invReply,
    skeptic: skepReply,
    text: `[council ${room.id} · round ${room.rounds}]\n\n## Paradigm Inventor\n${invReply}\n\n## Hostile-World Skeptic\n${skepReply}`,
  };
}
