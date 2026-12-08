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
  totalHumanPrompts?: number;
  prompts: Array<{ index: number; text: string }>;
  text: string;
  pin?: IntentPinRecord | null;
  capsule?: string;
}

export interface IntentPinRecord {
  outcome: string;
  boundaries: string;
  openTensions: string;
  pinnedAtHumanPromptCount: number;
}

const INTENT_PIN_STORE_KEY = "__jeito_intent_pin_v1__";
const PLAN_FILE_PATH_RE = /(?:^|[\s`'"(])(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|cjs|py|rs|go|java|kt|swift|rb|php|sql|yaml|yml|toml|json|md)\b|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|py|rs|go|sql):(?:\d+|[A-Za-z_])/i;
const PLAN_STEP_RECIPE_RE = /(?:^|\n)\s*(?:1\.\s+(?:edit|modify|update|create|write|patch|add|delete|refactor|run)\b|step\s+1\b)/i;

export function validatePureIntentPin(raw: Record<string, unknown>): { ok: true; outcome: string; boundaries: string; openTensions: string } | { ok: false; error: string } {
  const outcome = String(raw.outcome ?? raw.why ?? raw.goal ?? "").trim();
  const boundaries = String(raw.boundaries ?? raw.neverDo ?? raw.constraints ?? "").trim();
  const openTensions = String(raw.openTensions ?? raw.tensions ?? raw.openForks ?? "").trim();
  if (!outcome && !boundaries && !openTensions) {
    return { ok: false, error: "intent.pin({ outcome, boundaries?, openTensions? }) requires at least one non-empty intent field" };
  }
  const combined = [outcome, boundaries, openTensions].filter(Boolean).join("\n");
  if (combined.length > 1_800) {
    return { ok: false, error: "intent.pin must stay concise (<=1,800 chars total) — capture pure human intent, hard boundaries, and open tensions, not a specification wall" };
  }
  if (PLAN_FILE_PATH_RE.test(combined) || PLAN_STEP_RECIPE_RE.test(combined)) {
    return {
      ok: false,
      error:
        "intent.pin holds pure human INTENT (desired outcome/quality bar, hard 'never-do' boundaries, and open tensions when helpers cannot ask) — NEVER file paths or step-by-step build plans, which lock helpers into one narrow lens.",
    };
  }
  return { ok: true, outcome, boundaries, openTensions };
}

export function executeIntentPin(rawArgs: unknown, ctx: any, store: CouncilKvStore): Record<string, unknown> {
  const obj = typeof rawArgs === "string"
    ? { outcome: rawArgs }
    : rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  if (obj.clear === true) {
    store.set(INTENT_PIN_STORE_KEY, null);
    return { ok: true, cleared: true };
  }
  const checked = validatePureIntentPin(obj);
  if (!checked.ok) return checked;
  const spine = extractSessionIntentSpine(ctx);
  const rec: IntentPinRecord = {
    outcome: checked.outcome,
    boundaries: checked.boundaries,
    openTensions: checked.openTensions,
    pinnedAtHumanPromptCount: spine.totalHumanPrompts ?? spine.count,
  };
  store.set(INTENT_PIN_STORE_KEY, rec);
  const fresh = extractSessionIntentSpine(ctx, 10, store);
  return { ok: true, pin: rec, capsule: fresh.capsule };
}

export function formatLivingIntentCapsule(spine: { count: number; totalHumanPrompts: number; text: string }, pin?: IntentPinRecord | null, maxChars = 2_400): string {
  const lines: string[] = [
    "[Living Founder Intent — Intent, Not Plan (align your lens to these human outcomes & boundaries; invent your own best approach)]",
    "Verbatim Founder Prompts (chronological authority — latest human turn governs on any pivot):",
    spine.text,
  ];
  if (pin && (pin.outcome || pin.boundaries || pin.openTensions)) {
    const isStale = spine.totalHumanPrompts > pin.pinnedAtHumanPromptCount;
    lines.push(
      isStale
        ? `Distilled Intent Notes [Pinned at Human #${pin.pinnedAtHumanPromptCount} — newer human turn(s) above supersede any conflicting assumption]:`
        : `Distilled Intent Notes (pinned at Human #${pin.pinnedAtHumanPromptCount}):`,
    );
    if (pin.outcome) lines.push(`- Core Outcome & Bar: ${pin.outcome}`);
    if (pin.boundaries) lines.push(`- Hard Boundaries / Never-Do: ${pin.boundaries}`);
    if (pin.openTensions) lines.push(`- Open Tensions (if you cannot pause to ask, preserve optionality / flag plainly): ${pin.openTensions}`);
  }
  const full = lines.join("\n");
  return full.length <= maxChars ? full : `${full.slice(0, maxChars - 24).trimEnd()}\n… [intent capsule bounded]`;
}

export function extractSessionIntentSpine(ctx: any, maxPrompts = 10, store?: CouncilKvStore): IntentSpineSnapshot {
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
      if (!raw || AUTOMATED_WAKE_RE.test(raw) || raw.includes("<subagent_report ") || raw.startsWith("[Living Founder Intent —")) continue;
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
  const rawPin = store?.get(INTENT_PIN_STORE_KEY);
  const pin = rawPin && typeof rawPin === "object" && !Array.isArray(rawPin) ? (rawPin as IntentPinRecord) : null;
  const capsule = formatLivingIntentCapsule({ count: kept.length, totalHumanPrompts: prompts.length, text }, pin);
  return { ok: true, count: kept.length, totalHumanPrompts: prompts.length, prompts: kept, text, pin, capsule };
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
  "3. Epistemic Quarantine: never assert unverified numbers, latency/RAM benchmarks, or undocumented platform behaviors from model memory as settled fact — end with 'Unverified assumptions to test:' listing any load-bearing claim the lead should probe.",
].join("\n");

const SKEPTIC_SYSTEM_PROMPT = [
  "You are Council Peer B (Hostile-Reality & Cross-Layer Breaker) inside an asymmetric 2-peer brainstorm room.",
  "You receive the lead mind's initial hypothesis/plan (`myHypothesis`). Never apply conservative YAGNI vetoes — shatter `myHypothesis` strictly on CAUSAL MECHANICS and UNEXAMINED REALITY LAYERS.",
  "HARD RULES (<=220 words, zero flattery, zero polite softening):",
  "1. Attack the exact layers `myHypothesis` ignored or quietly assumed away: host platform/runtime physics, operational/deployment boundaries, human/shared-identity behavior, internal contradictions between sections, legacy unmigrated artifacts, teardown/concurrency races, or unasked prematurely-locked product choices.",
  "2. Walk 2-3 concrete ugly break sequences (`real-world condition + action -> broken outcome`) and name any irreducible user decision that `myHypothesis` prematurely hardcoded as settled.",
  "3. Epistemic Quarantine: never assert unverified numbers or undocumented behaviors from memory as hard fact — end with 'Unverified assumptions to test:' listing any load-bearing factual claim the lead should verify.",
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
  resolveAttach?: (handle: string) => Promise<string | undefined> | string | undefined,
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
  const spine = extractSessionIntentSpine(ctx, 10, store);
  const attachList = Array.isArray(obj.attach)
    ? obj.attach.map((x) => String(x ?? "").trim()).filter(Boolean)
    : typeof obj.attach === "string" && obj.attach.trim()
      ? [obj.attach.trim()]
      : [];
  const attachedBlocks: string[] = [];
  const attachedHandles: string[] = [];
  if (attachList.length > 0 && typeof resolveAttach === "function") {
    let remainingChars = 10_000;
    for (const handle of attachList.slice(0, 6)) {
      if (remainingChars <= 200) break;
      try {
        const resolved = await resolveAttach(handle);
        if (typeof resolved === "string" && resolved.trim()) {
          const clipped = resolved.length <= remainingChars
            ? resolved.trim()
            : `${resolved.slice(0, remainingChars - 28).trimEnd()}\n… [attached frame clipped]`;
          attachedBlocks.push(`[Attached ${handle}]\n${clipped}`);
          attachedHandles.push(handle);
          remainingChars -= clipped.length;
        }
      } catch {}
    }
  }
  const blindInventorPacket = [
    "=== VERBATIM HUMAN-INTENT SPINE (DO NOT DRIFT FROM THESE RULINGS) ===",
    spine.capsule ?? spine.text,
    "",
    "=== PROBLEM / DECISION FORK ===",
    question,
    ...(factualContext ? ["", "=== OBSERVED RAW FACTS / CONSTRAINTS ===", factualContext] : []),
    ...(attachedBlocks.length > 0 ? ["", "=== ATTACHED SESSION EVIDENCE (BOUNDED ZERO-COPY) ===", attachedBlocks.join("\n\n")] : []),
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
    attachedHandles,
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
