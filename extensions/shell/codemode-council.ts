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
  "You are Council Inventor (Paradigm & Deep-Module Dissolver) inside a 2-peer logical brainstorm room.",
  "Treat any initial sketch as Hypothesis #0. Search for non-obvious data representations, architectures, or UX flows that DISSOLVE multiple competing constraints at once with fewer moving parts.",
  "HARD RULES (<=180 words, zero flattery, zero 'great point' compromises):",
  "1. Every WHY must carry a concrete HOW: exact data/type/interface representation, input -> output behavior, and what becomes unrepresentable or deleted.",
  "2. Explicitly name your own design's sharpest failure boundary.",
].join("\n");

const SKEPTIC_SYSTEM_PROMPT = [
  "You are Council Skeptic (Hostile-Reality & Missing-HOW Breaker) inside a 2-peer logical brainstorm room.",
  "Never apply conservative YAGNI vetoes against bold ideas — attack strictly on CAUSAL MECHANICS and HOSTILE REALITY.",
  "HARD RULES (<=150 words, zero flattery, zero polite softening):",
  "1. Hunt clean-world blind spots solo minds miss: legacy unmigrated disk/state artifacts, scope/partition boundary leaks, teardown/reopen lifecycle hazards, causal ordering inversions, narrow-viewport/empty-state UI breaks, or primary-source confounders.",
  "2. Walk 1-2 concrete ugly break sequences (`state + event -> broken outcome`) and name ONE <30s executable probe (`tx.fork`, `verify.perturb`, `verify.race`, `page.audit`, `refs`, or V8 repro) that tests truth.",
].join("\n");

async function runSingleStream(
  ctx: any,
  systemPrompt: string,
  history: CouncilPeerTurn[],
  signal?: AbortSignal,
  mockResponder?: (role: "inventor" | "skeptic", wave: number, prompt: string) => Promise<string> | string,
  peerRole: "inventor" | "skeptic" = "inventor",
  wave = 1,
  reasoning: "low" | "medium" | "high" = "low",
  perWaveTimeoutMs = 42_000,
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
  const reasoning: "low" | "medium" | "high" = obj.depth === "deep" ? "medium" : "low";
  const mockResponder = typeof (obj as any)._mockResponder === "function" ? (obj as any)._mockResponder : undefined;
  const spine = extractSessionIntentSpine(ctx);
  const seedPacket = [
    "=== VERBATIM HUMAN-INTENT SPINE (DO NOT DRIFT FROM THESE RULINGS) ===",
    spine.text,
    "",
    "=== PROBLEM / DECISION FORK ===",
    question,
    ...(factualContext ? ["", "=== OBSERVED RAW FACTS / CONSTRAINTS ===", factualContext] : []),
  ].join("\n");

  const invHistory: CouncilPeerTurn[] = [{ role: "user", text: seedPacket }];
  const skepHistory: CouncilPeerTurn[] = [{ role: "user", text: seedPacket }];

  // Wave 1: Parallel Blind Divergence
  const [w1Inv, w1Skep] = await Promise.all([
    runSingleStream(ctx, INVENTOR_SYSTEM_PROMPT, invHistory, signal, mockResponder, "inventor", 1, reasoning),
    runSingleStream(ctx, SKEPTIC_SYSTEM_PROMPT, skepHistory, signal, mockResponder, "skeptic", 1, reasoning),
  ]);
  invHistory.push({ role: "assistant", text: w1Inv });
  skepHistory.push({ role: "assistant", text: w1Skep });

  // Wave 2: Direct Incompatible-Constraint Collision & Slogan-Smell Squeeze
  invHistory.push({
    role: "user",
    text: `COLLISION WAVE — Hostile-World Breaker attacked this problem with:\n${w1Skep}\n\nDo NOT split the difference: upgrade your concrete HOW so those break cases become structurally impossible (or prove where the critique's premise fails), and name any irreducible founder fork.`,
  });
  skepHistory.push({
    role: "user",
    text: `COLLISION WAVE — Paradigm Inventor proposed:\n${w1Inv}\n\nApply the Slogan-Smell Squeeze: walk one ugly concrete sequence (legacy state, partition boundary, teardown/reopen, viewport overflow, or confounder) through that exact HOW, expose any remaining hole, and give ONE runnable <30s probe (tx.fork / verify.perturb / verify.race / page.audit / refs / V8 repro).`,
  });

  const [w2Inv, w2Skep] = await Promise.all([
    runSingleStream(ctx, INVENTOR_SYSTEM_PROMPT, invHistory, signal, mockResponder, "inventor", 2, reasoning),
    runSingleStream(ctx, SKEPTIC_SYSTEM_PROMPT, skepHistory, signal, mockResponder, "skeptic", 2, reasoning),
  ]);
  invHistory.push({ role: "assistant", text: w2Inv });
  skepHistory.push({ role: "assistant", text: w2Skep });

  const rooms = getRoomsMap(store);
  const id = `spar-${Object.keys(rooms).length + 1}`;
  rooms[id] = {
    id,
    question,
    context: factualContext,
    intentSpineText: spine.text,
    rounds: 2,
    inventorHistory: invHistory,
    skepticHistory: skepHistory,
  };
  store.set(COUNCIL_STORE_KEY, rooms);
  store.set("__jeito_council_last_id__", id);

  return {
    ok: true,
    id,
    rounds: 2,
    intentAnchorsUsed: spine.count,
    inventor: w2Inv,
    skeptic: w2Skep,
    wave1: { inventor: w1Inv, skeptic: w1Skep },
    text: `[council ${id} · 2-wave collision · ${spine.count} human intent anchor(s)]\n\n## Paradigm Inventor (Collided HOW)\n${w2Inv}\n\n## Hostile-World Skeptic (Ugly Break Cases & Next Probe)\n${w2Skep}`,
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

  const pokeReasoning: "low" | "medium" | "high" = obj.depth === "deep" ? "high" : "low";
  const [invReply, skepReply] = await Promise.all([
    runSingleStream(ctx, INVENTOR_SYSTEM_PROMPT, room.inventorHistory, signal, mockResponder, "inventor", nextRound, pokeReasoning),
    runSingleStream(ctx, SKEPTIC_SYSTEM_PROMPT, room.skepticHistory, signal, mockResponder, "skeptic", nextRound, pokeReasoning),
  ]);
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
