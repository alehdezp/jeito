// Node 24 & Python 3 Unix-socket bridge, cross-interpreter shared store, and CapabilityLedger for jeito codemode.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodemodeBridgeHandler } from "./codemode-adapter.ts";
import { buildEgoSpaceMethodSource, buildEgoTabMethodSource } from "./codemode-ego.ts";
import { CodemodeSharedStore, getSharedCodemodeStore } from "./codemode-store.ts";
import type { SubCallLspCollector, SubCallVerifyCollector } from "./codemode-v8-host.ts";
import { buildLabChildEnv, findActiveLabForPath } from "./lab-workspace.ts";
import {
  buildLabClientJsSnippet,
  buildPythonOrganParitySnippet,
  isMutatingOrganOp,
} from "./organ-contracts.ts";

export { CodemodeSharedStore, getSharedCodemodeStore };

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsiSgr(text: string): string {
  return typeof text === "string" ? text.replace(ANSI_SGR_RE, "") : text;
}

/** Tracks per-call and per-session counts of inner tools.* and __jeito_rt/bridge capabilities. */
export class CapabilityLedger {
  private readonly perCall = new Map<string, Map<string, number>>();
  private readonly sessionTotals = new Map<string, number>();

  record(callKey: string, capability: string): void {
    const clean = String(capability || "").trim();
    if (!clean) return;
    if (callKey) {
      let callMap = this.perCall.get(callKey);
      if (!callMap) {
        callMap = new Map();
        this.perCall.set(callKey, callMap);
      }
      callMap.set(clean, (callMap.get(clean) ?? 0) + 1);
    }
    this.sessionTotals.set(clean, (this.sessionTotals.get(clean) ?? 0) + 1);
  }

  getCallCounts(callKey: string): Record<string, number> {
    const callMap = this.perCall.get(callKey);
    if (!callMap || callMap.size === 0) return {};
    return Object.fromEntries(callMap.entries());
  }

  getSessionCounts(): Record<string, number> {
    if (this.sessionTotals.size === 0) return {};
    return Object.fromEntries(this.sessionTotals.entries());
  }

  clearCall(callKey: string): void {
    this.perCall.delete(callKey);
  }

  reset(): void {
    this.perCall.clear();
    this.sessionTotals.clear();
  }
}

const APPROVED_BRIDGE_OPS = new Set([
  "git_query",
  "git.resolveConflict",
  "gh_query",
  "fs.read",
  "fs.readLines",
  "fs.readJson",
  "fs.readJsonl",
  "fs.statBatch",
  "fs.readdir",
  "fs.mkdir",
  "fs.copy",
  "fs.write",
  "fs.rm",
  "fs.writeJsonAtomic",
  "fs.writeBatchAtomic",
  "ws.saveTool",
  "tx.begin",
  "tx.capture",
  "tx.commit",
  "tx.rollback",
  "tx.normalizeEdit",
  "shadow.simulate",
  "shadow.fork",
  "shadow.commit",
  "s1.localFallback",
  "nav.find",
  "nav.ls",
  "nav.refs",
  "nav.docs_search",
  "tool.restoreStructured",
  "store.get",
  "store.set",
  "store.setMany",
  "store.keys",
  "store.setReturn",
  "nb.flush",
  "nb.hydrate",
  "shell.jobs",
  "patch.lsp",
]);

const APPROVED_BRIDGE_PREFIX_RE = /^(?:spill|frames|lib|graph|docs|verify|code|s1|nav|store|nb|probe|shadow|refactor|world|ego|visual|sessions|delta|intent|lab|trace)[._][A-Za-z0-9_]+$/;
export function isApprovedBridgeOp(op: string): boolean {
  return APPROVED_BRIDGE_OPS.has(op) || APPROVED_BRIDGE_PREFIX_RE.test(op);
}

function isMutatingBridgeOp(op: string, args?: unknown): boolean {
  return isMutatingOrganOp(op, args);
}
export function checkBridgeOpCapability(op: string, tools: unknown, args?: unknown): { ok: true } | { ok: false; error: string } {
  if (!isApprovedBridgeOp(op)) {
    return { ok: false, error: `Bridge op '${op}' is not in the approved codemode bridge allowlist` };
  }
  if (isMutatingBridgeOp(op, args) && Array.isArray(tools)) {
    const canMutate = tools.some((t: any) => {
      const name = typeof t === "string" ? t : t?.name;
      return name === "edit" || name === "write";
    });
    if (!canMutate) {
      return {
        ok: false,
        error: `Bridge op '${op}' requires 'edit' or 'write' tool permission (refused in read-only subagent profile).`,
      };
    }
  }
  return { ok: true };
}

function tokenEquals(expected: string, provided: unknown): boolean {
  if (typeof provided !== "string" || !provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export const LAST_STRUCTURED_BY_CALL_KEY = Symbol.for("pi.agent.jeito.lastStructuredByCall.v1");
const LAST_STRUCTURED_TTL_MS = 120_000;
const LAST_STRUCTURED_MAX_ENTRIES = 64;

export function recordLastStructuredPayload(toolName: string, args: unknown, structured: unknown): void {
  const name = String(toolName || "").trim();
  if (!name || !structured || typeof structured !== "object" || Array.isArray(structured)) return;
  const g = globalThis as any;
  let cache = g[LAST_STRUCTURED_BY_CALL_KEY] as Map<string, { id?: string; tool: string; structured: any; at: number }> | undefined;
  if (!(cache instanceof Map)) {
    cache = new Map();
    g[LAST_STRUCTURED_BY_CALL_KEY] = cache;
  }
  const key = `${name}:${stableStructuredArgsKey(args)}`;
  cache.delete(key);
  cache.set(key, { tool: name, structured, at: Date.now() });
  while (cache.size > LAST_STRUCTURED_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function stableStructuredArgsKey(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(norm);
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const item = (v as Record<string, unknown>)[k];
      if (item !== undefined) out[k] = norm(item);
    }
    return out;
  };
  try { return JSON.stringify(norm(value ?? {})); } catch { return "{}"; }
}

const STRUCTURED_DETAIL_INDICATORS: Record<string, readonly string[]> = {
  read: ["path", "hash", "files", "exists", "summarized", "full", "raw", "rawText", "edges"],
  refs: ["target", "imports", "callers", "docs", "coupled", "bridge", "comparison", "state", "reach"],
  grep: ["matches", "groups", "totalMatches", "targets", "mode"],
  find: ["entries", "items"],
  ls: ["entries", "items"],
  diff: ["files", "symbols", "impact", "seams", "behavior", "changed", "view"],
  docs_search: ["hits", "page", "totalPages"],
  web_search: ["results"],
  web_fetch: ["pages"],
  edit: ["files", "verify", "shadowId", "affectedTests"],
  write: ["path", "hash", "bytes"],
  bash: ["exitCode", "status", "jobId", "logPath", "output"],
  jobs: ["exitCode", "status", "jobId", "jobs", "logPath"],
};

/**
 * Restore structured tool output across QuickJS, Node 24, and Python 3 when an external hook
 * stripped `structuredContent`, checking `details.__codemodeStructuredId`, the session
 * `LAST_STRUCTURED_BY_CALL_KEY` cache, structured `details` fields, and `read` header fallback.
 */
export function restoreStructuredToolPayload(
  toolName: string,
  args: unknown,
  rawText: string,
  details?: Record<string, unknown>,
): { ok: true; value: Record<string, unknown> } | { ok: false } {
  const name = String(toolName || "").trim();
  if (!name) return { ok: false };

  if (details && typeof details === "object" && !Array.isArray(details)) {
    if (details.structuredContent && typeof details.structuredContent === "object" && !Array.isArray(details.structuredContent)) {
      return { ok: true, value: { ...(details.structuredContent as Record<string, unknown>) } };
    }
  }

  const cache = (globalThis as any)[LAST_STRUCTURED_BY_CALL_KEY] as Map<string, { id?: string; tool: string; structured: any; at: number }> | undefined;
  if (cache instanceof Map && cache.size > 0) {
    const now = Date.now();
    let matched: { id?: string; tool: string; structured: any; at: number } | undefined;
    const structuredId = details && typeof details.__codemodeStructuredId === "string"
      ? details.__codemodeStructuredId.trim()
      : "";
    if (structuredId) {
      const byKey = cache.get(structuredId) ?? cache.get(`${name}:${structuredId}`);
      if (byKey && now - byKey.at <= LAST_STRUCTURED_TTL_MS) {
        matched = byKey;
      } else {
        for (const entry of [...cache.values()].reverse()) {
          if (now - entry.at > LAST_STRUCTURED_TTL_MS) continue;
          if (entry.id === structuredId || entry.structured?.__codemodeStructuredId === structuredId) {
            matched = entry;
            break;
          }
        }
      }
    }
    if (!matched) {
      const exactKey = `${name}:${stableStructuredArgsKey(args)}`;
      const exact = cache.get(exactKey);
      if (exact && now - exact.at <= LAST_STRUCTURED_TTL_MS) matched = exact;
    }
    if (!matched && rawText) {
      const readHeader = name === "read" ? /^\[([^\n#\]]+)#([0-9A-F]{8})\]\n/.exec(rawText) : null;
      const prefix = rawText.slice(0, 120);
      for (const entry of [...cache.values()].reverse()) {
        if (entry.tool !== name || now - entry.at > LAST_STRUCTURED_TTL_MS) continue;
        const sc = entry.structured;
        if (!sc || typeof sc !== "object") continue;
        if (readHeader && sc.path === readHeader[1] && sc.hash === readHeader[2]) {
          matched = entry;
          break;
        }
        if (typeof sc.text === "string" && prefix.length >= 24 && sc.text.startsWith(prefix)) {
          matched = entry;
          break;
        }
      }
    }
    if (matched && matched.structured && typeof matched.structured === "object" && !Array.isArray(matched.structured)) {
      const restored = { ...matched.structured };
      delete restored.__codemodeStructuredId;
      if (rawText && rawText.includes("[ACP guardrail:")) {
        restored.text = rawText;
        restored.complete = false;
      }
      return { ok: true, value: restored };
    }
  }

  if (details && typeof details === "object" && !Array.isArray(details)) {
    const indicators = STRUCTURED_DETAIL_INDICATORS[name];
    if (indicators && indicators.some((k) => details[k] !== undefined)) {
      const clean: Record<string, unknown> = { ...details };
      delete clean.__codemodeStructuredId;
      if (clean.ok === undefined) clean.ok = clean.status !== "error";
      if (clean.status === undefined) clean.status = clean.ok ? "success" : "error";
      if (rawText && clean.text === undefined) clean.text = rawText;
      if (name === "bash" && rawText && clean.output === undefined) clean.output = rawText;
      return { ok: true, value: clean };
    }
  }

  if (name === "read" && rawText) {
    const m = /^\[([^\n#\]]+)#([0-9A-F]{8})\]\n/.exec(rawText);
    if (m) {
      return {
        ok: true,
        value: {
          ok: true,
          exists: true,
          status: "success",
          path: m[1],
          hash: m[2],
          text: rawText,
          raw: false,
          full: true,
          complete: !rawText.includes("[ACP guardrail:"),
        },
      };
    }
  }

  return { ok: false };
}

function unpackToolResult(res: any, op?: string, args?: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const outcome = res && typeof res === "object" && "result" in res && res.result && typeof res.result === "object"
    ? res
    : { result: res, isError: res?.isError };
  const inner = outcome.result ?? {};
  if (inner && typeof inner === "object" && "structuredContent" in inner && inner.structuredContent !== undefined) {
    return { ok: true, value: inner.structuredContent };
  }
  const textParts = Array.isArray(inner?.content)
    ? inner.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text)
    : [];
  const joinedText = textParts.join("\n");
  if (outcome.isError || inner?.isError) {
    return { ok: false, error: joinedText || "Tool call failed" };
  }
  if (op) {
    const detailsObj = inner?.details && typeof inner.details === "object" && !Array.isArray(inner.details)
      ? (inner.details as Record<string, unknown>)
      : undefined;
    const restored = restoreStructuredToolPayload(op, args, joinedText, detailsObj);
    if (restored.ok) {
      return { ok: true, value: restored.value };
    }
  }
  return { ok: true, value: joinedText };
}

function toModelInfo(model: any): Record<string, unknown> | undefined {
  if (!model || typeof model !== "object") return undefined;
  return {
    provider: model.provider,
    id: model.id ?? model.model,
    ...(model.name ? { name: model.name } : {}),
  };
}

export interface CodemodeSocketBridgeHandle {
  socketPath: string;
  socketDir: string;
  token: string;
  close(): Promise<void>;
}

export interface StartSocketBridgeOptions {
  ctx: any;
  signal?: AbortSignal;
  getBridge: () => Map<string, CodemodeBridgeHandler>;
  resolveBridgeOp?: (op: string) => CodemodeBridgeHandler | undefined;
  sharedStore: CodemodeSharedStore;
  capabilityLedger?: CapabilityLedger;
  lspCollector?: SubCallLspCollector;
  verifyCollector?: SubCallVerifyCollector;
  callKey?: string;
  getSelfJobId?: () => string | undefined;
  onEmitImage?: (block: { type: "image"; data: string; mimeType: string }) => void;
  replayBridgeCall?: (op: string, args: unknown, exec: () => Promise<unknown>) => Promise<unknown>;
}

/** Collect all candidate job IDs across id/jobId/job/ids/jobIds (both string and array forms) before arg normalization. */
export function collectJobTargetIds(jobArgs: unknown): string[] {
  if (!jobArgs || typeof jobArgs !== "object" || Array.isArray(jobArgs)) return [];
  const rec = jobArgs as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["id", "jobId", "job", "ids", "jobIds"] as const) {
    const val = rec[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        const s = String(item ?? "").trim();
        if (s) out.push(s);
      }
    } else if (typeof val === "string") {
      const s = val.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

/** Return a self-deadlock error string when jobArgs targets the currently running codemode job. */
export function selfJobDeadlockError(jobArgs: unknown, rawSelfJobId: unknown): string | null {
  const selfJobId = String(rawSelfJobId ?? "").trim();
  if (!selfJobId) return null;
  if (collectJobTargetIds(jobArgs).includes(selfJobId)) {
    return `Self-referential jobs wait on the currently running codemode job (${selfJobId}) is disallowed (prevents deadlock)`;
  }
  return null;
}

/** Spin up an ephemeral 0o600 Unix-domain NDJSON bridge server under /tmp (<55-byte sun_path for macOS). */
export async function startCodemodeSocketBridge(opts: StartSocketBridgeOptions): Promise<CodemodeSocketBridgeHandle> {
  const shortId = randomBytes(4).toString("hex");
  const baseTmp = process.platform === "win32" ? tmpdir() : "/tmp";
  const socketDir = join(baseTmp, `jeito-cm-${shortId}`);
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\jeito-cm-${shortId}`
    : join(socketDir, "rt.sock");
  const token = randomBytes(24).toString("hex");

  const inFlight = new Set<Promise<void>>();
  const sockets = new Set<Socket>();
  let closed = false;

  const recordCap = (name: string) => {
    if (opts.capabilityLedger && opts.callKey) {
      opts.capabilityLedger.record(opts.callKey, name);
    }
  };

  const handleRequest = async (req: any): Promise<{ ok: boolean; value?: unknown; error?: string }> => {
    if (!req || typeof req !== "object" || !tokenEquals(token, req.token)) {
      return { ok: false, error: "Unauthorized codemode bridge request" };
    }
    const kind = String(req.kind ?? "");
    const op = String(req.op ?? "");
    const args = req.args;

    const checkSelfJobDeadlock = (jobArgs: unknown): { ok: false; error: string } | null => {
      const errMsg = selfJobDeadlockError(jobArgs, opts.getSelfJobId?.());
      return errMsg ? { ok: false, error: errMsg } : null;
    };

    if (kind === "tool") {
      if (!op) return { ok: false, error: "Tool name must be non-empty" };
      if (op === "codemode" || op === "codemode-deferred") {
        return { ok: false, error: "Recursive codemode invocation is disallowed inside codemode bridge (prevents deadlock)" };
      }
      if (op === "__jeito_rt") {
        return { ok: false, error: "Direct __jeito_rt tool bypass is disallowed; use approved bridge ops instead" };
      }
      if (op === "jobs") {
        const selfErr = checkSelfJobDeadlock(args);
        if (selfErr) return selfErr;
      }
      if (typeof opts.ctx?.executeTool !== "function") {
        return { ok: false, error: `Host ctx.executeTool unavailable for tool '${op}'` };
      }
      recordCap(op);
      try {
        const raw = await opts.ctx.executeTool(op, args ?? {}, { signal: opts.signal, insideCodemode: true });
        const unpacked = unpackToolResult(raw, op, args);
        if (opts.lspCollector && op === "lsp_validate") {
          const outcome = raw && typeof raw === "object" && "result" in raw && raw.result && typeof raw.result === "object"
            ? raw
            : { result: raw, isError: raw?.isError };
          const isErr = Boolean(!unpacked.ok || outcome.isError || outcome.result?.isError);
          opts.lspCollector.record(
            args,
            unpacked.ok ? unpacked.value : outcome.result?.structuredContent,
            isErr,
            outcome.result?.details,
          );
        }
        if (opts.verifyCollector) {
          const outcome = raw && typeof raw === "object" && "result" in raw && raw.result && typeof raw.result === "object"
            ? raw
            : { result: raw, isError: raw?.isError };
          const isErr = Boolean(!unpacked.ok || outcome.isError || outcome.result?.isError);
          opts.verifyCollector.recordTool(
            op,
            args,
            unpacked.ok ? unpacked.value : outcome.result?.structuredContent,
            isErr,
          );
        }
        return unpacked;
      } catch (err) {
        if (opts.lspCollector && op === "lsp_validate") {
          opts.lspCollector.record(args, undefined, true);
        }
        if (op === "jobs") {
          const fallback = typeof opts.resolveBridgeOp === "function"
            ? opts.resolveBridgeOp("shell.jobs")
            : opts.getBridge().get("shell.jobs");
          if (typeof fallback === "function") {
            try {
              const value = await fallback(args ?? {}, opts.ctx, opts.signal);
              return { ok: true, value };
            } catch (fbErr) {
              return { ok: false, error: fbErr instanceof Error ? fbErr.message : String(fbErr) };
            }
          }
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (kind === "bridge") {
      if (op === "shell.jobs") {
        const selfErr = checkSelfJobDeadlock(args);
        if (selfErr) return selfErr;
      }
      const capCheck = checkBridgeOpCapability(op, opts.ctx?.tools, args);
      if (!capCheck.ok) {
        return capCheck;
      }
      const handler = typeof opts.resolveBridgeOp === "function"
        ? opts.resolveBridgeOp(op)
        : opts.getBridge().get(op);
      if (typeof handler !== "function") {
        return { ok: false, error: `Bridge op '${op}' unavailable` };
      }
      const capName = op === "git_query" && args?.action
        ? `git.${String(args.action).toLowerCase()}`
        : op === "gh_query" && args?.action
          ? `gh.${String(args.action).toLowerCase()}`
          : op;
      recordCap(capName);
      try {
        const run = () => handler(args ?? {}, opts.ctx, opts.signal);
        const value = opts.replayBridgeCall ? await opts.replayBridgeCall(op, args ?? {}, run) : await run();
        if (opts.lspCollector && op === "verify.lsp") {
          const rawErr = Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as any).ok === false);
          opts.lspCollector.record(args, value, rawErr);
        }
        if (opts.verifyCollector) {
          opts.verifyCollector.recordBridgeOp(op, args, value);
        }
        return { ok: true, value };
      } catch (err) {
        if (opts.lspCollector && op === "verify.lsp") {
          opts.lspCollector.record(args, undefined, true);
        }
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (kind === "store") {
      try {
        if (op === "get") return { ok: true, value: opts.sharedStore.get(String(args?.key ?? "")) };
        if (op === "set") {
          opts.sharedStore.set(String(args?.key ?? ""), args?.value);
          return { ok: true, value: true };
        }
        if (op === "setMany") {
          opts.sharedStore.setMany(args?.entries ?? {});
          return { ok: true, value: true };
        }
        if (op === "keys") return { ok: true, value: opts.sharedStore.keys() };
        return { ok: false, error: `Unknown store op '${op}'` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (kind === "models") {
      const models = opts.ctx?.modelRegistry ?? opts.ctx?.models;
      if (!models) {
        return { ok: false, error: "s1.* requires a configured classifier model (ctx.modelRegistry unavailable)" };
      }
      try {
        if (op === "getAvailableOfType") {
          const type = String(args?.type ?? "classifier");
          const avail = typeof models.getAvailableOfType === "function"
            ? await models.getAvailableOfType(type, args?.provider, { signal: opts.signal })
            : [];
          return { ok: true, value: Array.isArray(avail) ? avail.map(toModelInfo).filter(Boolean) : [] };
        }
        if (op === "getModelsOfType") {
          const type = String(args?.type ?? "classifier");
          const list = typeof models.getModelsOfType === "function"
            ? await models.getModelsOfType(type, args?.provider)
            : [];
          return { ok: true, value: Array.isArray(list) ? list.map(toModelInfo).filter(Boolean) : [] };
        }
        if (op === "getModelOfType") {
          const type = String(args?.type ?? "classifier");
          const model = typeof models.getModelOfType === "function"
            ? await models.getModelOfType(type, String(args?.provider ?? ""), String(args?.id ?? ""))
            : undefined;
          return { ok: true, value: toModelInfo(model) };
        }
        if (op === "classify") {
          if (typeof models.classify !== "function") {
            return { ok: false, error: "models.classify is unavailable on ctx.modelRegistry" };
          }
          const given = args?.model;
          const provider = typeof given?.provider === "string" ? given.provider : "";
          const id = typeof given?.id === "string" ? given.id : typeof given?.model === "string" ? given.model : "";
          if (!provider || !id) {
            return { ok: false, error: "models.classify requires a valid { provider, id } model reference" };
          }
          // Resolve strictly by provider/id on the host; never trust client-supplied baseUrl/headers.
          let resolved = typeof models.getModelOfType === "function"
            ? await models.getModelOfType("classifier", provider, id)
            : undefined;
          if (!resolved && typeof models.getAvailableOfType === "function") {
            const avail = await models.getAvailableOfType("classifier");
            if (Array.isArray(avail)) {
              resolved = avail.find((m: any) => m && m.provider === provider && (m.id === id || m.model === id));
            }
          }
          if (!resolved) {
            return { ok: false, error: `Unknown classifier model "${provider}/${id}"` };
          }
          const s1Tag = typeof args?.s1Op === "string" && args.s1Op ? args.s1Op : "models.classify";
          recordCap(s1Tag);
          const classifyOpts = {
            ...(args?.options && typeof args.options === "object" ? args.options : {}),
            signal: opts.signal,
          };
          const res = await models.classify(resolved, args?.context ?? {}, classifyOpts);
          return { ok: true, value: res };
        }
        return { ok: false, error: `Unsupported models op '${op}'` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    if (kind === "emit") {
      if (op === "image") {
        const blk = args;
        if (blk && typeof blk === "object" && blk.type === "image" && typeof blk.data === "string" && typeof blk.mimeType === "string") {
          opts.onEmitImage?.(blk);
          return { ok: true, value: true };
        }
        return { ok: false, error: "image() requires { type: 'image', data, mimeType }" };
      }
      return { ok: false, error: `Unsupported emit op '${op}'` };
    }

    return { ok: false, error: `Unsupported bridge request kind '${kind}'` };
  };

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    let buf = "";
    const writeLine = (obj: unknown) => {
      if (socket.destroyed || !socket.writable) return;
      try {
        socket.write(`${JSON.stringify(obj)}\n`);
      } catch {}
    };
    socket.on("data", (chunk: Buffer | string) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          let req: any;
          try {
            req = JSON.parse(line);
          } catch {
            writeLine({ id: null, ok: false, error: "Invalid JSON request" });
            nl = buf.indexOf("\n");
            continue;
          }
          const reqId = req?.id ?? null;
          const p = (async () => {
            const resp = await handleRequest(req);
            writeLine({ id: reqId, ...resp });
          })();
          inFlight.add(p);
          const done = () => { inFlight.delete(p); };
          p.then(done, done);
        }
        nl = buf.indexOf("\n");
      }
    });
    socket.on("error", () => { /* ignore client reset */ });
    socket.once("close", () => { sockets.delete(socket); });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(socketPath, () => {
      server.removeListener("error", rejectListen);
      if (process.platform !== "win32") {
        try { chmodSync(socketPath, 0o600); } catch {}
      }
      server.unref?.();
      resolveListen();
    });
  });

  return {
    socketPath,
    socketDir,
    token,
    async close() {
      if (closed) return;
      closed = true;
      // Wait for all in-flight socket RPCs to settle BEFORE releasing the tool-call lease.
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      sockets.clear();
      await new Promise<void>((res) => {
        try { server.close(() => res()); } catch { res(); }
      });
      try { rmSync(socketDir, { recursive: true, force: true }); } catch {}
    },
  };
}

/** Generate the zero-import Node 24 ambient preload module (--import <clientPath> <scriptPath>). */
const RESILIENT_LOADER_URL = new URL("./codemode-resilient-loader.ts", import.meta.url).href;
const SHELL_ANCHOR_PATH = join(dirname(fileURLToPath(import.meta.url)), "__node_bridge_anchor__.mjs");

function buildNodeBridgeClientSource(): string {
  return `// Auto-generated Node 24 ambient bridge client for jeito codemode.
// Note: tx.transaction wraps tools.edit/tools.write; direct node:fs writes are outside tx.
import { createConnection } from "node:net";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { installResilientLoader, evaluateProbe, normalizeProbeCallArgs, saveContinuousProbe, loadSavedProbes, removeContinuousProbe, runSavedProbes } from ${JSON.stringify(RESILIENT_LOADER_URL)};

const _jeitoShellReq = createRequire(${JSON.stringify(SHELL_ANCHOR_PATH)});
let _jeitoFuzzMod = null;
let _jeitoCstMod = null;
let _jeitoHtmlMod = null;
let _jeitoSqlMod = null;
const _loadFuzzMod = () => (_jeitoFuzzMod ??= _jeitoShellReq("./v8-fuzz-and-perturb.ts"));
const _loadCstMod = () => (_jeitoCstMod ??= _jeitoShellReq("./v8-config-cst.ts"));
const _loadHtmlMod = () => (_jeitoHtmlMod ??= _jeitoShellReq("./v8-tool-decorators.ts"));
const _loadSqlMod = () => (_jeitoSqlMod ??= _jeitoShellReq("./v8-sql-engine.ts"));
const _defineLazyGlobal = (name, loader) => {
  let overridden = false;
  let overrideVal;
  Object.defineProperty(globalThis, name, {
    get() { return overridden ? overrideVal : loader(); },
    set(v) { overridden = true; overrideVal = v; },
    enumerable: false,
    configurable: true,
  });
};
_defineLazyGlobal("fc", () => _loadFuzzMod().getLazyFastCheck());
_defineLazyGlobal("Decimal", () => _loadFuzzMod().getLazyDecimal());
_defineLazyGlobal("YAML", () => _loadCstMod().getLazyYaml());
_defineLazyGlobal("jsonc", () => _loadCstMod().getLazyJsonc());
const _parseHtmlFn = (htmlString) => _loadHtmlMod().createStandaloneHtmlHandle(htmlString);
_defineLazyGlobal("parseHTML", () => _parseHtmlFn);
_defineLazyGlobal("html", () => _parseHtmlFn);

const SOCK = process.env.JEITO_RT_SOCK || "";
const TOKEN = process.env.JEITO_RT_TOKEN || "";
const DATA_PATH = process.env.JEITO_DATA_PATH || "";
const STORE_PATH = process.env.JEITO_STORE_PATH || "";
const SCRIPT_PATH = process.env.JEITO_SCRIPT_PATH || "";
const NB_IN_PATH = process.env.JEITO_NB_IN_PATH || "";
const NB_OUT_PATH = process.env.JEITO_NB_OUT_PATH || "";
// 0a. Install <20ms resilient ESM loader (.tsx/.jsx, extensionless, tsconfig paths, CSS/asset stubs, ?__jeito_probe=)
// Registered BEFORE the cm-exec re-parenting hook so LIFO hook chaining runs re-parenting first, then resilient resolve/load!
try { installResilientLoader(process.cwd()); } catch {}
// 0b. Re-parent ESM module resolution for the ephemeral cm-exec-* script to ctx.cwd
// so relative ./imports, root node_modules, and subproject */node_modules packages resolve from cwd.
if (typeof registerHooks === "function" && SCRIPT_PATH) {
  const scriptUrls = new Set([pathToFileURL(SCRIPT_PATH).href]);
  try { scriptUrls.add(pathToFileURL(realpathSync(SCRIPT_PATH)).href); } catch {}
  const cwdAnchorUrl = pathToFileURL(join(process.cwd(), "__jeito_cwd_anchor__.mjs")).href;
  const isBareSpecifier = (s) =>
    typeof s === "string" &&
    s.length > 0 &&
    !s.startsWith("./") &&
    !s.startsWith("../") &&
    !s.startsWith("/") &&
    !s.startsWith("node:") &&
    !s.startsWith("file:") &&
    !s.startsWith("data:") &&
    !s.startsWith("#");
  let _subprojectAnchors = null;
  const getSubprojectAnchors = () => {
    if (_subprojectAnchors !== null) return _subprojectAnchors;
    const anchors = [];
    const seen = new Set();
    const addIfHasNodeModules = (dir) => {
      if (seen.has(dir)) return;
      seen.add(dir);
      try {
        const nm = join(dir, "node_modules");
        if (existsSync(nm) && statSync(nm).isDirectory()) {
          anchors.push(pathToFileURL(join(dir, "__jeito_sub_anchor__.mjs")).href);
        }
      } catch {}
    };
    const listChildDirs = (parent) => {
      try {
        return readdirSync(parent, { withFileTypes: true })
          .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith(".") && d.name !== "node_modules")
          .map((d) => ({ name: d.name, path: join(parent, d.name) }))
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return [];
      }
    };
    const root = process.cwd();
    const topDirs = listChildDirs(root);
    const priority = new Set(["frontend", "web", "app", "client", "backend", "server"]);
    for (const d of [...topDirs.filter((x) => priority.has(x.name)), ...topDirs.filter((x) => !priority.has(x.name))]) {
      addIfHasNodeModules(d.path);
    }
    for (const d of topDirs) {
      if (d.name === "packages" || d.name === "apps" || d.name === "extensions" || d.name === "services" || d.name === "workspaces") {
        for (const sub of listChildDirs(d.path)) {
          addIfHasNodeModules(sub.path);
        }
      }
    }
    _subprojectAnchors = anchors;
    return anchors;
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const cleanParent = context.parentURL ? context.parentURL.split(/[?#]/)[0] : "";
      if (cleanParent && scriptUrls.has(cleanParent)) {
        try {
          return nextResolve(specifier, { ...context, parentURL: cwdAnchorUrl });
        } catch (err) {
          if (err && (err.code === "ERR_MODULE_NOT_FOUND" || err.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") && isBareSpecifier(specifier)) {
            for (const subAnchorUrl of getSubprojectAnchors()) {
              try {
                return nextResolve(specifier, { ...context, parentURL: subAnchorUrl });
              } catch (subErr) {
                if (!subErr || (subErr.code !== "ERR_MODULE_NOT_FOUND" && subErr.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED")) {
                  throw subErr;
                }
              }
            }
          }
          throw err;
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
// 1. Frozen globalThis.data
let _data = {};
if (DATA_PATH && existsSync(DATA_PATH)) {
  try { _data = JSON.parse(readFileSync(DATA_PATH, "utf8")); } catch {}
}
globalThis.data = Object.freeze(_data && typeof _data === "object" ? _data : {});

// 1b. Notebook carry-forward hydration (__jeito_nb_in) & flush (__nb -> JEITO_NB_OUT_PATH)
globalThis.__nb = Object.create(null);
globalThis.__jeito_nb_in = Object.create(null);
globalThis.__jeito_nb_capture_carried = null;
const _nbInitialSnapshots = Object.create(null);
const _nbTrySnap = (v) => {
  try {
    if (typeof v === "string" && v.length > 65536) return "__str:" + v.length + ":" + v.slice(0, 64) + ":" + v.slice(-64);
    const s = JSON.stringify(v);
    return typeof s === "string" && s.length <= 65536 ? s : null;
  } catch { return null; }
};
if (NB_IN_PATH && existsSync(NB_IN_PATH)) {
  try {
    const manifest = JSON.parse(readFileSync(NB_IN_PATH, "utf8"));
    if (manifest && typeof manifest === "object") {
      for (const [k, entry] of Object.entries(manifest)) {
        if (!entry || typeof entry !== "object") continue;
        if (entry.kind === "inline") {
          globalThis.__jeito_nb_in[k] = entry.value;
          _nbInitialSnapshots[k] = _nbTrySnap(entry.value);
        } else if (entry.kind === "sidecar" && typeof entry.path === "string" && existsSync(entry.path)) {
          try {
            const hydrated = JSON.parse(readFileSync(entry.path, "utf8"));
            globalThis.__jeito_nb_in[k] = hydrated;
            _nbInitialSnapshots[k] = _nbTrySnap(hydrated);
          } catch {}
        }
      }
    }
  } catch {}
}
const _nbSerializeValue = (v) => {
  if (v === undefined) return { skip: true };
  if (typeof v === "function") return { value: { __nbNonSerializable: true, kind: "non_serializable", typeName: "Function" } };
  if (v !== null && typeof v === "object" && (v instanceof Promise || typeof v.then === "function")) {
    return { value: { __nbNonSerializable: true, kind: "non_serializable", typeName: "Promise" } };
  }
  try {
    const s = JSON.stringify(v);
    if (typeof s !== "string") return { skip: true };
    if (Buffer.byteLength(s, "utf8") > 8 * 1024 * 1024) {
      return { value: { __nbNonSerializable: true, kind: "non_serializable", typeName: "OversizedValue" } };
    }
    return { value: JSON.parse(s) };
  } catch {
    const tn = v && typeof v === "object" && v.constructor?.name ? String(v.constructor.name) : typeof v;
    return { value: { __nbNonSerializable: true, kind: "non_serializable", typeName: tn } };
  }
};
globalThis.__jeito_flush_nb = () => {
  if (!NB_OUT_PATH) return;
  const merged = Object.create(null);
  if (typeof globalThis.__jeito_nb_capture_carried === "function") {
    try {
      const carriedNow = globalThis.__jeito_nb_capture_carried();
      if (carriedNow && typeof carriedNow === "object") {
        for (const [k, v] of Object.entries(carriedNow)) {
          const initRef = globalThis.__jeito_nb_in[k];
          if (v === initRef) {
            if (v === null || typeof v !== "object") continue;
            const initSnap = _nbInitialSnapshots[k];
            const curSnap = _nbTrySnap(v);
            if (initSnap !== null && curSnap === initSnap) continue;
          }
          const ser = _nbSerializeValue(v);
          if (!ser.skip) merged[k] = ser.value;
        }
      }
    } catch {}
  }
  if (globalThis.__nb && typeof globalThis.__nb === "object") {
    for (const [k, v] of Object.entries(globalThis.__nb)) {
      const ser = _nbSerializeValue(v);
      if (!ser.skip) merged[k] = ser.value;
    }
  }
  if (Object.keys(merged).length === 0) return;
  try {
    writeFileSync(NB_OUT_PATH, JSON.stringify(merged), { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      try {
        mkdirSync(dirname(NB_OUT_PATH), { recursive: true, mode: 0o700 });
        writeFileSync(NB_OUT_PATH, JSON.stringify(merged), { encoding: "utf8", mode: 0o600 });
      } catch {}
    }
  }
};
let _drainBridgeClient = async () => {};
globalThis.__jeito_finish_script = async () => {
  try { globalThis.__jeito_flush_nb?.(); } catch {}
  if (process.env.JEITO_BG === "1") return;
  try { await _drainBridgeClient(); } catch {}
  await Promise.resolve();
  let timerCount = 0;
  let nonTimerCount = 0;
  const _NON_TIMER_CTORS = new Set(["Server", "TCP", "Pipe", "TLSWrap", "Socket", "UDP", "FSWatcher", "StatWatcher", "ChildProcess", "MessagePort", "Worker"]);
  try {
    const handles = typeof process._getActiveHandles === "function" ? process._getActiveHandles() : [];
    for (const h of handles) {
      if (!h || h === process.stdin || h === process.stdout || h === process.stderr) continue;
      if (typeof h.hasRef === "function" && !h.hasRef()) continue;
      const ctor = h.constructor && h.constructor.name ? String(h.constructor.name) : "";
      if (ctor === "Timeout" || ctor === "Immediate" || typeof h._onTimeout === "function") {
        timerCount++;
      } else if (_NON_TIMER_CTORS.has(ctor) || (h._handle && _NON_TIMER_CTORS.has(String(h._handle.constructor?.name ?? "")))) {
        nonTimerCount++;
      } else {
        nonTimerCount++;
      }
    }
  } catch {}
  if (typeof process.getActiveResourcesInfo === "function") {
    try {
      for (const r of process.getActiveResourcesInfo()) {
        if (r === "TCPSERVERWRAP" || r === "PIPESERVERWRAP" || r === "TLSWRAP" || r === "TCPWRAP" || r === "UDPSocket" || r === "FSWatcher" || r === "ChildProcess") {
          nonTimerCount++;
        } else if (timerCount === 0 && (r === "Timeout" || r === "Immediate")) {
          timerCount++;
        }
      }
    } catch {}
  }
  if (timerCount > 0 && nonTimerCount === 0) {
    try { process.stderr.write("[lingering active handles at script exit: " + timerCount + " timer(s)]\\n"); } catch {}
    await new Promise((r) => {
      try {
        if (process.stdout.writableNeedDrain) process.stdout.once("drain", r);
        else process.stdout.write("", r);
      } catch { r(); }
    });
    await new Promise((r) => {
      try {
        if (process.stderr.writableNeedDrain) process.stderr.once("drain", r);
        else process.stderr.write("", r);
      } catch { r(); }
    });
    process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
  }
};
process.on("beforeExit", () => { try { globalThis.__jeito_flush_nb?.(); } catch {} });
process.on("exit", () => { try { globalThis.__jeito_flush_nb?.(); } catch {} });

// 2. Cross-process locked store(k, v) / load(k) (upgraded to parent Unix-socket RPC below when SOCK && TOKEN are set)
const _storeSleepView = new Int32Array(new SharedArrayBuffer(4));
const _STORE_DELETED = Symbol("deleted");
const _localStoreOverlay = Object.create(null);
const _withStoreLock = (fn) => {
  if (!STORE_PATH) return fn();
  const lockPath = STORE_PATH + ".lock";
  mkdirSync(dirname(STORE_PATH), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 3000;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 5000) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out acquiring codemode lockfile " + lockPath);
      }
      Atomics.wait(_storeSleepView, 0, 0, 2);
    }
  }
  try {
    return fn();
  } finally {
    try { closeSync(fd); } catch {}
    try { unlinkSync(lockPath); } catch {}
  }
};
const _readStoreObj = () => {
  if (!STORE_PATH || !existsSync(STORE_PATH)) return Object.create(null);
  try {
    const parsed = JSON.parse(readFileSync(STORE_PATH, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : Object.create(null);
  } catch { return Object.create(null); }
};
const _mutateStoreFile = (mutator) => {
  if (!STORE_PATH) return;
  _withStoreLock(() => {
    const obj = _readStoreObj();
    mutator(obj);
    const dir = dirname(STORE_PATH);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, ".cm-store-" + randomUUID().slice(0, 8) + ".tmp");
    try {
      writeFileSync(tmp, JSON.stringify(obj), { encoding: "utf8", mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, STORE_PATH);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err;
    }
  });
};
globalThis.store = (key, value) => {
  const k = String(key);
  _localStoreOverlay[k] = value === undefined ? _STORE_DELETED : value;
  _mutateStoreFile((obj) => {
    if (value === undefined) delete obj[k];
    else obj[k] = value;
  });
};
globalThis.load = (key) => {
  const k = String(key);
  if (Object.prototype.hasOwnProperty.call(_localStoreOverlay, k)) {
    return _localStoreOverlay[k] === _STORE_DELETED ? undefined : _localStoreOverlay[k];
  }
  const obj = _readStoreObj();
  return Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined;
};
try {
  Object.defineProperty(globalThis, "$last", {
    enumerable: false,
    configurable: true,
    get() { return globalThis.load("_last"); },
  });
} catch {}
globalThis.__jeitoSaveReturn = (value) => {
  if (value === undefined) return false;
  try {
    const serialized = JSON.stringify(value);
    if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > 262144) return false;
    const clean = JSON.parse(serialized);
    const cellId = process.env.JEITO_CELL_ID || "";
    _localStoreOverlay._last = clean;
    if (cellId) _localStoreOverlay[cellId] = clean;
    _mutateStoreFile((obj) => {
      obj._last = clean;
      if (cellId) obj[cellId] = clean;
    });
    return true;
  } catch {
    return false;
  }
};

// 3. text() & image()
globalThis.text = (v) => {
  const out = typeof v === "string" ? v : (v === undefined ? "" : JSON.stringify(v, null, 2));
  process.stdout.write(out.endsWith("\\n") ? out : out + "\\n");
};

// 4. pack() & polymorphic all()
const _decorateCollectionEarly = (r, prop) => {
  if (!r || typeof r !== "object" || Array.isArray(r) || !Array.isArray(r[prop])) return r;
  const def = (k, descriptor) => {
    if (Object.prototype.hasOwnProperty.call(r, k)) return;
    try { Object.defineProperty(r, k, { enumerable: false, configurable: true, ...descriptor }); } catch {}
  };
  def(Symbol.iterator, { value() { return this[prop][Symbol.iterator](); } });
  def("length", { get() { return this[prop].length; } });
  for (const m of ["map", "filter", "find", "some", "every", "includes", "at", "slice", "flatMap", "forEach"]) {
    def(m, { value(...args) { return this[prop][m](...args); } });
  }
  return r;
};
const _settleReason = (err) => err instanceof Error ? err.message : String(err);
const _dualSettled = (r) => r.status === "fulfilled"
  ? { ok: true, status: "fulfilled", value: r.value }
  : { ok: false, status: "rejected", error: _settleReason(r.reason), reason: r.reason };
globalThis.all = async (x, o) => {
  if (Array.isArray(x)) {
    if (o?.settle === true) {
      const rs = await Promise.allSettled(x.map((v) => Promise.resolve(v)));
      return rs.map(_dualSettled);
    }
    return await Promise.all(x);
  }
  if (typeof x === "function") {
    const maxPages = Math.max(1, Math.floor(o?.maxPages ?? 10));
    const items = [];
    let cursor = o?.cursor, pages = 0, complete = true;
    while (pages < maxPages) {
      const res = await x(cursor, pages);
      pages++;
      if (Array.isArray(res)) { items.push(...res); if (!res.length) break; cursor = pages; if (pages >= maxPages) complete = false; continue; }
      if (!res || typeof res !== "object") break;
      if (res.complete === false) complete = false;
      const chunk = res.items ?? res.entries ?? res.results ?? res.matches ?? res.files ?? res.data;
      if (Array.isArray(chunk)) items.push(...chunk);
      const next = res.nextCursor ?? res.cursor ?? res.nextPage ?? res.next;
      if (res.hasMore === false || next === undefined || next === null || next === "" || next === cursor) break;
      cursor = next;
      if (pages >= maxPages) { complete = false; break; }
    }
    return _decorateCollectionEarly({ items, pages, complete }, "items");
  }
  if (x && typeof x === "object") {
    if (typeof globalThis.batch === "function") return await globalThis.batch(x, o);
    const entries = Object.entries(x);
    if (o?.settle === true) {
      const rs = await Promise.allSettled(entries.map(([, v]) => Promise.resolve(v)));
      const out = {};
      for (let i = 0; i < entries.length; i++) {
        out[entries[i][0]] = _dualSettled(rs[i]);
      }
      return out;
    }
    const vals = await Promise.all(entries.map(([, v]) => Promise.resolve(v)));
    const out = {};
    for (let i = 0; i < entries.length; i++) out[entries[i][0]] = vals[i];
    return out;
  }
  return x;
};
{
  const _hi = (v, d = 0) => { if (d > 8 || !v || typeof v !== "object") return false; if (Array.isArray(v)) return v.some(x => _hi(x, d + 1)); if (v.complete === false) return true; return Object.values(v).some(x => _hi(x, d + 1)); };
  const _jl = (v) => { try { const s = JSON.stringify(v); return s ? Buffer.byteLength(s, "utf8") : 0; } catch { return 0; } };
  const _pa = (arr, lim) => { const kept = []; let used = 2; for (let i = 0; i < arr.length; i++) { const sz = _jl(arr[i]) + (kept.length ? 1 : 0); if (used + sz <= lim) { kept.push(arr[i]); used += sz; } else return { kept, omitted: arr.length - kept.length, truncated: true }; } return { kept, omitted: 0, truncated: false }; };
  const _pv = (val, lim) => {
    const inc = _hi(val);
    if (_jl(val) <= lim) {
      if (inc && val && typeof val === "object") {
        if (Array.isArray(val)) { const w = { items: val, complete: false }; if (_jl(w) <= lim) return w; }
        else return val.complete !== false ? { ...val, complete: false } : val;
      } else return val;
    }
    if (typeof val === "string") { const h = Math.max(32, Math.floor((lim - 48) * 0.7)), t = Math.max(16, lim - 48 - h); return val.slice(0, h) + "…[packed: omitted " + (val.length - h - t) + " chars]…" + val.slice(-t); }
    if (Array.isArray(val)) { const r = _pa(val, Math.max(128, lim - 160)); return { items: r.kept, totalItems: val.length, shownItems: r.kept.length, omittedItems: r.omitted, omittedCount: r.omitted, complete: false }; }
    if (val && typeof val === "object") {
      const entries = Object.entries(val), out = {}, sm = [], lg = [], omit = [], pm = {}, rawKb = [];
      for (const [k, v] of entries) {
        const vb = _jl(v);
        if (k !== "_keyBytes") rawKb.push([k, vb]);
        const sz = vb + k.length + 6;
        if (sz <= 512 && (typeof v !== "object" || v === null)) sm.push([k, v, sz]);
        else lg.push([k, v, sz]);
      }
      rawKb.sort((a, b) => b[1] - a[1]);
      const kb = Object.fromEntries(rawKb.slice(0, 30));
      let rem = Math.max(256, lim - 240 - Math.min(_jl(kb) + 16, Math.floor(lim * 0.25)));
      for (const [k, v, sz] of sm) { if (sz <= rem) { out[k] = v; rem -= sz; } else omit.push(k); }
      lg.sort((a, b) => a[2] - b[2]);
      for (let i = 0; i < lg.length; i++) {
        const [k, v, sz] = lg[i], left = lg.length - i, ov = k.length + 6;
        if (sz <= rem) { out[k] = v; rem -= sz; continue; }
        const sh = Math.floor((rem - ov) / Math.max(1, left));
        if (sh < 96) { omit.push(k); continue; }
        if (Array.isArray(v)) { const r = _pa(v, sh); out[k] = r.kept; if (r.truncated) pm[k] = { shown: r.kept.length, total: v.length, omitted: r.omitted }; rem -= _jl(r.kept) + ov; }
        else if (typeof v === "string" || (v && typeof v === "object")) { out[k] = _pv(v, sh); pm[k] = { truncated: true }; rem -= _jl(out[k]) + ov; }
        else omit.push(k);
      }
      out.complete = false;
      if (Object.keys(pm).length) out._packed = pm;
      if (omit.length) out._omittedKeys = omit;
      if (rawKb.length && !Object.prototype.hasOwnProperty.call(out, "_keyBytes")) out._keyBytes = kb;
      return out;
    }
    return val;
  };
  globalThis.pack = (v, maxTokens = 10500) => _pv(v, Math.max(256, Math.floor((Number(maxTokens) || 10500) * 4)));
}

// 4b. In-process <20ms probe() + saved continuous probes (upgraded to bridge ops below when SOCK is active)
{
  const _probeStateDir = () => STORE_PATH ? dirname(STORE_PATH) : process.cwd();
  const _probeFn = (spec, ...rest) => {
    const norm = normalizeProbeCallArgs(rest);
    return evaluateProbe(String(spec ?? ""), norm.inputs, { cwd: process.cwd(), ...norm.opts });
  };
  _probeFn.save = async (name, fnOrSource, opts = {}) => saveContinuousProbe(_probeStateDir(), name, fnOrSource, { cwd: process.cwd(), ...(opts && typeof opts === "object" ? opts : {}) });
  _probeFn.list = async () => ({ ok: true, probes: loadSavedProbes(_probeStateDir()) });
  _probeFn.remove = async (name) => removeContinuousProbe(_probeStateDir(), name);
  _probeFn.runAll = async (opts = {}) => runSavedProbes(_probeStateDir(), { cwd: process.cwd(), ...(opts && typeof opts === "object" ? opts : {}) });
  globalThis.probe = _probeFn;
}

// 5. Unix-socket multiplexed RPC client (only active when JEITO_RT_SOCK & JEITO_RT_TOKEN are set)
if (SOCK && TOKEN) {
  let conn = null;
  let recvBuf = "";
  let seq = 0;
  const pending = new Map();

  const updateRef = () => {
    if (!conn || conn.destroyed) return;
    if (pending.size > 0) conn.ref();
    else conn.unref();
  };

  const failAll = (err) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(err);
    }
    conn = null;
  };

  const ensureConn = () => {
    if (conn && !conn.destroyed) return conn;
    conn = createConnection(SOCK);
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      recvBuf += chunk;
      let nl = recvBuf.indexOf("\\n");
      while (nl >= 0) {
        const line = recvBuf.slice(0, nl).trim();
        recvBuf = recvBuf.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            const entry = pending.get(msg.id);
            if (entry) {
              pending.delete(msg.id);
              updateRef();
              if (msg.ok) entry.resolve(msg.value);
              else entry.reject(new Error(msg.error || "Codemode bridge error"));
            }
          } catch {}
        }
        nl = recvBuf.indexOf("\\n");
      }
    });
    conn.on("error", (err) => failAll(err));
    conn.on("close", () => { if (pending.size > 0) failAll(new Error("Codemode bridge socket closed")); conn = null; });
    updateRef();
    return conn;
  };

  const rpc = (kind, op, args) => new Promise((resolve, reject) => {
    const id = "r" + (++seq);
    const sock = ensureConn();
    pending.set(id, { resolve, reject });
    updateRef();
    try {
      sock.write(JSON.stringify({ id, token: TOKEN, kind, op, args }) + "\\n");
    } catch (err) {
      pending.delete(id);
      updateRef();
      reject(err);
    }
  });

  let _storeChain = null;
  const _enqueueStoreRpc = (op, args) => {
    const next = _storeChain
      ? _storeChain.catch(() => {}).then(() => rpc("store", op, args))
      : rpc("store", op, args);
    _storeChain = next;
    next.finally(() => { if (_storeChain === next) _storeChain = null; }).catch(() => {});
    next.catch(() => {});
    return next;
  };
  _drainBridgeClient = async () => {
    try { if (_storeChain) await _storeChain.catch(() => {}); } catch {}
    if (conn && !conn.destroyed) {
      try { conn.end(); } catch {}
      try { conn.destroy(); } catch {}
    }
  };
  globalThis.store = (key, value) => {
    const k = String(key);
    _localStoreOverlay[k] = value === undefined ? _STORE_DELETED : value;
    return _enqueueStoreRpc("set", { key: k, value });
  };
  globalThis.__jeitoSaveReturn = (value) => {
    if (value === undefined) return false;
    try {
      const serialized = JSON.stringify(value);
      if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > 262144) return false;
      const clean = JSON.parse(serialized);
      const entries = { _last: clean };
      _localStoreOverlay._last = clean;
      const cellId = process.env.JEITO_CELL_ID || "";
      if (cellId) {
        entries[cellId] = clean;
        _localStoreOverlay[cellId] = clean;
      }
      _enqueueStoreRpc("setMany", { entries });
      return true;
    } catch {
      return false;
    }
  };
  globalThis.image = async (block) => await rpc("emit", "image", block);

  const _stripAnsi = (s) => typeof s === "string" ? s.replace(/\\x1b\\[[0-9;]*m/g, "") : s;
  const _hideText = (r) => {
    try {
      const tx = r.text;
      Object.defineProperty(r, "text", { value: tx, enumerable: false, configurable: true, writable: true });
      Object.defineProperty(r, "toString", { value() { return this.text; }, enumerable: false, configurable: true, writable: true });
    } catch {}
    return r;
  };
  const _deriveRaw = (obj) => {
    if (!obj || typeof obj.text !== "string") return undefined;
    if (obj.raw === true) return obj.text;
    const lines = obj.text.split("\\n");
    const out = [];
    let saw = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === 0 && /^\\[[^\\]]+\\]$/.test(line)) continue;
      const m = /^(\\d+):(.*)$/.exec(line);
      if (m) { saw = true; out.push(m[2]); }
    }
    return saw ? out.join("\\n") : undefined;
  };
  const _UN_AWAITED_HINT = "Hint: receiver is an unawaited Promise — add 'await' before calling .map()/.replace()/.slice()";
  const _PROMISE_TRAP_METHODS = ["map", "filter", "flatMap", "forEach", "reduce", "find", "some", "every", "slice", "replace", "replaceAll", "split", "match", "matchAll", "trim", "includes", "startsWith", "endsWith", "indexOf", "join"];
  const _hintPromise = (p) => {
    if (!p || (typeof p !== "object" && typeof p !== "function") || typeof p.then !== "function") return p;
    for (const m of _PROMISE_TRAP_METHODS) {
      if (m in p) continue;
      try {
        Object.defineProperty(p, m, {
          enumerable: false,
          configurable: true,
          value() {
            try { p.catch?.(() => {}); } catch {}
            throw new TypeError("Cannot call ." + m + "() on an unawaited Promise. " + _UN_AWAITED_HINT);
          },
        });
      } catch {}
    }
    return p;
  };
  const _decorateCollection = (r, prop) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) return r;
    const getArr = (s) => {
      if (Array.isArray(s[prop])) return s[prop];
      if (prop === "matches" && s.mode === "ranked" && Array.isArray(s.targets)) return s.targets;
      return null;
    };
    if (!getArr(r)) return r;
    const def = (k, descriptor) => {
      if (Object.prototype.hasOwnProperty.call(r, k)) return;
      try { Object.defineProperty(r, k, { enumerable: false, configurable: true, ...descriptor }); } catch {}
    };
    def(Symbol.iterator, { value() { return (getArr(this) || [])[Symbol.iterator](); } });
    def("length", { get() { const a = getArr(this); return a ? a.length : 0; } });
    for (const m of ["map", "filter", "find", "some", "every", "includes", "at", "slice", "flatMap", "forEach"]) {
      def(m, { value(...args) { return (getArr(this) || [])[m](...args); } });
    }
    return r;
  };
  const _attachEntriesIterable = (r) => _decorateCollection(r, "entries");
  const _splitReadLines = (src) => {
    if (!src) return [];
    const parts = src.replace(/\\r\\n/g, "\\n").split("\\n");
    if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
    return parts;
  };
  const _decorateReadResult = (r) => {
    if (!r || typeof r !== "object") return r;
    if (Array.isArray(r)) { for (const item of r) _decorateReadResult(item); return r; }
    if (Array.isArray(r.files)) { for (const item of r.files) _decorateReadResult(item); return r; }
    if (r.ok === false || r.status === "error") return r;
    if (!Object.prototype.hasOwnProperty.call(r, "rawText") && !Object.prototype.hasOwnProperty.call(r, "text")) return r;
    const getSource = (s) => typeof s.rawText === "string" ? s.rawText : (typeof s.text === "string" ? s.text : "");
    let cachedSrc, cachedLines;
    const getLines = (s) => {
      const src = getSource(s);
      if (cachedLines !== undefined && cachedSrc === src) return cachedLines;
      cachedSrc = src;
      cachedLines = _splitReadLines(src);
      return cachedLines;
    };
    const def = (k, descriptor) => {
      if (Object.prototype.hasOwnProperty.call(r, k)) return;
      try { Object.defineProperty(r, k, { enumerable: false, configurable: true, ...descriptor }); } catch {}
    };
    def("lines", { get() { return getLines(this); } });
    def("json", {
      value() {
        const src = getSource(this).trim();
        const isJl = /\\.(?:jsonl|ndjson)(?:[:?#]|$)/i.test(String(this.path ?? ""));
        const parseLines = (t) => _splitReadLines(t).map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
        if (isJl) {
          if (!src) return [];
          try { return parseLines(src); } catch (le) { try { return JSON.parse(src); } catch { throw le; } }
        }
        try { return JSON.parse(src); } catch (se) {
          const ne = _splitReadLines(src).map((l) => l.trim()).filter(Boolean);
          if (ne.length >= 2) { try { return ne.map((l) => JSON.parse(l)); } catch {} }
          throw se;
        }
      },
    });
    def("at", { value(i) { return getLines(this).at(i); } });
    def("slice", { value(a, b) { return getLines(this).slice(a, b); } });
    def(Symbol.iterator, { value() { return getLines(this)[Symbol.iterator](); } });
    def("toString", { value() { return getSource(this); } });
    const getFullText = (s) => {
      if (typeof s.rawText === "string") return s.rawText;
      if (typeof s.path === "string" && s.path) {
        const bare = s.path.split(":", 1)[0];
        try {
          const abs = resolve(process.cwd(), bare);
          if (existsSync(abs)) return readFileSync(abs, "utf8");
        } catch {}
      }
      return getSource(s);
    };
    const makeSaveFile = () => async (filePath, nextContent, saveOpts) => {
      if (saveOpts && saveOpts.dryRun === true) {
        return { ok: true, status: "dry_run", path: filePath, bytes: Buffer.byteLength(nextContent, "utf8") };
      }
      if (typeof globalThis.write === "function") {
        return await globalThis.write(filePath, nextContent, { overwrite: true });
      }
      return await globalThis.fs.write(filePath, nextContent);
    };
    let cachedHtmlSrc, cachedHtmlHandle;
    const getDom = (s) => {
      const src = getFullText(s);
      if (cachedHtmlHandle && cachedHtmlSrc === src) return cachedHtmlHandle;
      cachedHtmlSrc = src;
      cachedHtmlHandle = _loadHtmlMod().createStandaloneHtmlHandle(src);
      return cachedHtmlHandle;
    };
    def("dom", { value() { return getDom(this); } });
    def("$", { value(sel) { return getDom(this)(sel); } });
    def("tables", { value() { return getDom(this).tables(); } });
    def("table", { value() { return getDom(this).table(); } });
    def("jsonLd", { value() { return getDom(this).jsonLd(); } });
    def("yaml", { value() { return _loadCstMod().createYamlCstDocument(getFullText(this), { path: typeof this.path === "string" ? this.path.split(":", 1)[0] : undefined, hash: typeof this.hash === "string" ? this.hash : undefined, saveFile: makeSaveFile() }); } });
    def("jsonc", { value() { return _loadCstMod().createJsoncCstDocument(getFullText(this), { path: typeof this.path === "string" ? this.path.split(":", 1)[0] : undefined, hash: typeof this.hash === "string" ? this.hash : undefined, saveFile: makeSaveFile() }); } });
    def("toml", { value() { return _loadCstMod().createTomlCstDocument(getFullText(this), { path: typeof this.path === "string" ? this.path.split(":", 1)[0] : undefined, hash: typeof this.hash === "string" ? this.hash : undefined, saveFile: makeSaveFile() }); } });
    def("sql", { value(query, params) { return _loadSqlMod().runSqlOnResult(this, query, params, { cwd: process.cwd() }); } });
    return r;
  };
  const _attachRaw = (obj) => {
    if (!obj || typeof obj !== "object") return;
    if (obj.ok === false || obj.status === "error") {
      const errMsg = String(obj.error || obj.message || (typeof obj.text === "string" && obj.text.trim()) || "unknown error");
      const target = typeof obj.path === "string" && obj.path ? " (" + obj.path + ")" : "";
      const msg = "Read failed" + target + ": " + errMsg;
      try {
        Object.defineProperty(obj, "rawText", { enumerable: false, configurable: true, get() { throw new Error(msg); } });
        if (obj.text === undefined) {
          Object.defineProperty(obj, "text", { enumerable: false, configurable: true, get() { throw new Error(msg); } });
        }
      } catch {}
      return;
    }
    if (Object.prototype.hasOwnProperty.call(obj, "rawText")) {
      const v = obj.rawText;
      if (obj.raw === true) {
        obj.rawText = typeof v === "string" ? v : String(v ?? "");
      } else {
        try { delete obj.rawText; Object.defineProperty(obj, "rawText", { enumerable: false, configurable: true, get() { return v; } }); } catch {}
      }
      return;
    }
    if (obj.status === "omitted" || obj.summarized) return;
    const derived = typeof obj.text === "string" ? _deriveRaw(obj) : undefined;
    if (derived !== undefined) {
      if (obj.raw === true) {
        obj.rawText = derived;
      } else {
        try { Object.defineProperty(obj, "rawText", { enumerable: false, configurable: true, get() { return _deriveRaw(this); } }); } catch {}
      }
    }
  };
  const _hideProp = (obj, k) => {
    if (!obj || typeof obj !== "object" || !Object.prototype.hasOwnProperty.call(obj, k)) return;
    const v = obj[k];
    try { Object.defineProperty(obj, k, { value: v, enumerable: false, configurable: true, writable: true }); } catch {}
  };

  const _isExpFull = (arg) => Boolean(arg && typeof arg === "object" && (arg.full === true || arg.mode === "full" || (typeof arg.path === "string" && /:full(?::raw)?$/i.test(arg.path))));
  const _callTool = async (name, args = {}) => {
    const r = await rpc("tool", name, args);
    if (name === "read" && r && typeof r === "object") {
      if (!Array.isArray(r.files)) {
        if (_isExpFull(args)) r.explicitFull = true;
        _attachRaw(r);
        _decorateReadResult(r);
      } else {
        if (typeof r.text === "string") _hideText(r);
        const reqPaths = Array.isArray(args?.paths) ? args.paths : [];
        for (let i = 0; i < r.files.length; i++) {
          const f = r.files[i];
          if (f && typeof f === "object" && (_isExpFull(args) || (typeof reqPaths[i] === "string" && /:full(?::raw)?$/i.test(reqPaths[i])))) {
            f.explicitFull = true;
          }
          _attachRaw(f);
          _decorateReadResult(f);
        }
        _decorateCollection(r, "files");
      }
    } else if (name === "refs" && r && typeof r === "object") {
      for (const k of ["callers", "imports", "docs", "coupled", "callees", "importers"]) {
        if (r[k] && typeof r[k] === "object" && Array.isArray(r[k].items)) _decorateCollection(r[k], "items");
      }
    } else if (name === "grep" && r && typeof r === "object") {
      if (typeof r.text === "string" && ((Array.isArray(r.matches) && r.matches.length > 0) || (Array.isArray(r.groups) && r.groups.length > 0))) _hideText(r);
      _decorateCollection(r, "matches");
    } else if (name === "docs_search" && r && typeof r === "object") {
      _decorateCollection(r, "hits");
    } else if (name === "web_search" && r && typeof r === "object") {
      _decorateCollection(r, "results");
    } else if (name === "web_fetch" && r && typeof r === "object") {
      _decorateCollection(r, "pages");
      const _getWebHtml = (self) => {
        const pages = Array.isArray(self.pages) ? self.pages : [];
        for (const pg of pages) {
          if (pg && typeof pg.cachePath === "string" && pg.cachePath) {
            const htmlCand = pg.cachePath.replace(/\\.[^./\\\\]+$/, ".html");
            for (const cand of [htmlCand, pg.cachePath]) {
              try {
                const abs = resolve(process.cwd(), cand);
                if (existsSync(abs)) {
                  const raw = readFileSync(abs, "utf8");
                  if (/<[a-z][\\s\\S]*>/i.test(raw)) return raw;
                }
              } catch {}
            }
          }
        }
        return typeof self.text === "string" ? self.text : "";
      };
      let _wfSrc, _wfDom;
      const _getWfDom = (self) => {
        const src = _getWebHtml(self);
        if (_wfDom && _wfSrc === src) return _wfDom;
        _wfSrc = src;
        _wfDom = _loadHtmlMod().createStandaloneHtmlHandle(src);
        return _wfDom;
      };
      const _defWf = (k, fn) => {
        if (!Object.prototype.hasOwnProperty.call(r, k)) {
          try { Object.defineProperty(r, k, { enumerable: false, configurable: true, value: fn }); } catch {}
        }
      };
      _defWf("dom", function () { return _getWfDom(this); });
      _defWf("$", function (sel) { return _getWfDom(this)(sel); });
      _defWf("tables", function () { return _getWfDom(this).tables(); });
      _defWf("table", function () { return _getWfDom(this).table(); });
      _defWf("jsonLd", function () { return _getWfDom(this).jsonLd(); });
    } else if ((name === "find" || name === "ls") && r && typeof r === "object") {
      if (Array.isArray(r.entries) && typeof r.text === "string") _hideText(r);
      _attachEntriesIterable(r);
    } else if (name === "bash") {
      if (typeof r === "string") return _stripAnsi(r);
      if (r && typeof r === "object") {
        if (typeof r.output === "string") r.output = _stripAnsi(r.output);
        if (typeof r.text === "string") r.text = _stripAnsi(r.text);
        _hideProp(r, "recovery");
        if (r.captureComplete === true) _hideProp(r, "captureComplete");
        _hideProp(r, "capturedBytes");
        _hideProp(r, "outputBytes");
        _hideProp(r, "shownBytes");
        if (!r.omittedBytes) _hideProp(r, "omittedBytes");
        if (typeof r.output === "string" && typeof r.text === "string") _hideProp(r, "text");
      }
    }
    return r;
  };

  const _guard = new Set(["then", "toJSON", "valueOf", "constructor", "__proto__"]);
  const tools = new Proxy(Object.create(null), {
    get(_t, prop) {
      if (typeof prop === "symbol" || _guard.has(prop)) return undefined;
      return (args) => _hintPromise(_callTool(String(prop), args ?? {}));
    },
  });
  globalThis.tools = tools;

  const _rt = (op, args = {}) => _hintPromise(rpc("bridge", op, args));

  // s1.* over Unix socket -> host ctx.modelRegistry, with resilient local BM25/token-overlap fallback on 402/missing classifier
  const _mc = new Map();
  const _s1Err = "s1.* requires a configured classifier model (e.g. OpenRouter API key for openrouter/liquid/d1.2).";
  const _isS1FallbackErr = (e) => /\\b402\\b|insufficient\\s+credits?|payment\\s+required|requires\\s+a\\s+configured\\s+classifier|classifier\\s+model\\s+not\\s+found|unknown\\s+classifier\\s+model|modelRegistry\\s+unavailable|models\\.classify\\s+is\\s+unavailable|s1\\s+classify\\s+failed|quota|rate[\\s_-]?limit|\\b429\\b|\\b50[0234]\\b|timed?\\s*out|timeout|fetch\\s+failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|unauthorized|\\b401\\b|api\\s+key|no\\s+auth/i.test(String(e?.message ?? e ?? ""));
  const _attachFallback = (arr) => { try { Object.defineProperty(arr, "_fallback", { value: "local", enumerable: false, configurable: true }); } catch {} return arr; };
  const _s1Local = async (op, payload) => {
    const r = await _rt("s1.localFallback", { op, ...payload });
    if (op === "filter" || op === "rank") return _attachFallback(Array.isArray(r?.items) ? r.items : []);
    return r;
  };
  const _getM = async (o) => {
    const hasExp = Boolean(o?.provider || o?.model);
    const k = hasExp ? (String(o?.provider ?? "openrouter") + "/" + String(o?.model ?? "liquid/d1.2")) : "__default__";
    let m = _mc.get(k);
    if (m) return m;
    if (hasExp) {
      m = await rpc("models", "getModelOfType", { type: "classifier", provider: o?.provider ?? "openrouter", id: o?.model ?? "liquid/d1.2" });
    } else {
      const avail = await rpc("models", "getAvailableOfType", { type: "classifier" });
      if (Array.isArray(avail) && avail.length === 0) throw new Error(_s1Err);
      const list = Array.isArray(avail) ? avail : [];
      const pref = list.find(x => x && x.provider === "openrouter" && (x.id === "liquid/d1.2" || x.model === "liquid/d1.2"));
      m = pref || list[0];
    }
    if (!m) throw new Error(_s1Err);
    _mc.set(k, m);
    return m;
  };
  const _st = (s) => typeof s === "string" ? { text: s } : (s && typeof s === "object" && !Array.isArray(s) ? s : { value: s });
  const _bc = (c, def) => Array.isArray(c) ? { false: String(c[0] ?? ""), true: String(c[1] ?? "") } : (c && typeof c === "object" ? c : def);
  const _runS1 = async (s, q, o, s1Op) => {
    const m = await _getM(o);
    const res = await rpc("models", "classify", { model: m, context: { state: _st(s), questions: { q } }, options: { timeoutMs: o?.timeoutMs ?? 10000, maxRetries: 0 }, s1Op });
    if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || ("s1 classify failed: " + String(res?.stopReason)));
    return res.answers?.q;
  };
  globalThis.s1 = {
    async bool(s, instructions, o) {
      try {
        const isStr = typeof s === "string";
        const inst = isStr ? "Strictly evaluate \`text\`: " + String(instructions) : instructions;
        const def = isStr
          ? { true: "Yes: \`text\` directly and specifically satisfies the requirement", false: "No: \`text\` does NOT satisfy the requirement or is unrelated" }
          : { true: "Yes, satisfies the condition", false: "No, does not satisfy the condition" };
        const a = await _runS1(s, { type: "bool", instructions: inst, criteria: _bc(o?.criteria, def) }, o, "s1.bool");
        const p = Number(a?.probability ?? a?.noul ?? 0);
        return { answer: typeof a?.answer === "boolean" ? a.answer : p >= 0.5, probability: p };
      } catch (err) {
        if (o?.fallback === false || o?.strict === true || !_isS1FallbackErr(err)) throw err;
        return await _s1Local("bool", { state: s, instructions, opts: o });
      }
    },
    async choice(s, instructions, criteria, o) {
      try {
        const a = await _runS1(s, { type: "choice", instructions, criteria }, o, "s1.choice");
        return { choice: a?.choice, scores: a?.scores ?? a?.probabilities ?? {} };
      } catch (err) {
        if (o?.fallback === false || o?.strict === true || !_isS1FallbackErr(err)) throw err;
        return await _s1Local("choice", { state: s, instructions, criteria, opts: o });
      }
    },
    async score(s, instructions, criteria, o) {
      try {
        const a = await _runS1(s, { type: "score", instructions, criteria }, o, "s1.score");
        return { score: Number(a?.score ?? 0) };
      } catch (err) {
        if (o?.fallback === false || o?.strict === true || !_isS1FallbackErr(err)) throw err;
        return await _s1Local("score", { state: s, instructions, criteria, opts: o });
      }
    },
    async filter(items, instructions, o) {
      const list = Array.from(items ?? []);
      if (!list.length) return [];
      try {
        const th = o?.threshold ?? 0.5;
        const bs = Math.max(1, Math.min(24, Math.floor(o?.batchSize ?? 24)));
        const m = await _getM(o);
        const scored = [];
        for (let off = 0; off < list.length; off += bs) {
          const chunk = list.slice(off, off + bs);
          const state = Object.fromEntries(chunk.map((it, idx) => ["item_" + idx, typeof it === "string" ? it : JSON.stringify(it)]));
          const questions = Object.fromEntries(chunk.map((_, idx) => ["q_" + idx, {
            type: "bool",
            instructions: "Evaluate \`item_" + idx + "\`: " + String(instructions),
            criteria: _bc(o?.criteria, { true: "\`item_" + idx + "\` clearly matches", false: "\`item_" + idx + "\` does NOT match or is unrelated" }),
          }]));
          const res = await rpc("models", "classify", { model: m, context: { state, questions }, options: { timeoutMs: o?.timeoutMs ?? 15000, maxRetries: 0 }, s1Op: "s1.filter" });
          if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || ("s1 classify failed: " + String(res?.stopReason)));
          for (let idx = 0; idx < chunk.length; idx++) {
            const a = res.answers?.["q_" + idx];
            scored.push({ item: chunk[idx], probability: Number(a?.probability ?? a?.noul ?? 0) });
          }
        }
        return scored.filter(x => x.probability >= th).sort((a, b) => b.probability - a.probability).map(x => x.item);
      } catch (err) {
        if (o?.fallback === false || o?.strict === true || !_isS1FallbackErr(err)) throw err;
        return await _s1Local("filter", { items: list, instructions, opts: o });
      }
    },
    async rank(items, rubric, oArg) {
      const o = typeof oArg === "number" ? { topK: oArg } : (oArg && typeof oArg === "object" ? oArg : undefined);
      const list = Array.from(items ?? []);
      if (!list.length) return [];
      try {
        const bs = Math.max(1, Math.min(24, Math.floor(o?.batchSize ?? 24)));
        const useScale = Array.isArray(o?.criteria) && o.criteria.length >= 2;
        const m = await _getM(o);
        const scored = [];
        for (let off = 0; off < list.length; off += bs) {
          const chunk = list.slice(off, off + bs);
          const state = Object.fromEntries(chunk.map((it, idx) => ["item_" + idx, typeof it === "string" ? it : JSON.stringify(it)]));
          const questions = Object.fromEntries(chunk.map((_, idx) => ["q_" + idx, useScale
            ? { type: "score", instructions: "Evaluate \`item_" + idx + "\`: " + String(rubric), criteria: o.criteria.map(String) }
            : { type: "bool", instructions: "Evaluate \`item_" + idx + "\`: " + String(rubric), criteria: _bc(o?.criteria, { true: "\`item_" + idx + "\` strongly and specifically matches: " + String(rubric), false: "\`item_" + idx + "\` does NOT match or is unrelated" }) }]));
          const res = await rpc("models", "classify", { model: m, context: { state, questions }, options: { timeoutMs: o?.timeoutMs ?? 15000, maxRetries: 0 }, s1Op: "s1.rank" });
          if (res?.stopReason !== "stop") throw new Error(res?.errorMessage || ("s1 classify failed: " + String(res?.stopReason)));
          for (let idx = 0; idx < chunk.length; idx++) {
            const a = res.answers?.["q_" + idx];
            const sc = useScale ? Number(a?.score ?? a?.probability ?? a?.noul ?? 0) : Number(a?.probability ?? a?.noul ?? a?.score ?? 0);
            scored.push({ item: chunk[idx], score: sc, index: off + idx });
          }
        }
        scored.sort((a, b) => b.score - a.score || a.index - b.index);
        return o?.topK > 0 ? scored.slice(0, Math.floor(o.topK)) : scored;
      } catch (err) {
        if (o?.fallback === false || o?.strict === true || !_isS1FallbackErr(err)) throw err;
        return await _s1Local("rank", { items: list, rubric, opts: o });
      }
    },
  };

  // fs.*
  // fs.*
  globalThis.fs = {
    read(p) {
      return _hintPromise((async () => {
        const s = String(p);
        const r = await tools.read({ path: s.includes(":raw") ? s : s + ":raw" });
        if (r && typeof r === "object" && (r.status === "error" || r.ok === false)) throw new Error(r.error || "fs.read failed");
        return typeof r === "string" ? r : (r?.rawText ?? r?.raw ?? r?.text ?? "");
      })());
    },
    readText(p) { return globalThis.fs.read(p); },
    readJson(p) {
      return _hintPromise(_rt("fs.readJson", { path: String(p) }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.readJson failed");
        return r?.value;
      }));
    },
    exists(p) {
      return _hintPromise((async () => {
        const s = String(p);
        try {
          const br = await _rt("fs.statBatch", { paths: [s] });
          if (br && br.ok !== false && Array.isArray(br.results) && br.results[0]) {
            return Boolean(br.results[0].exists && !br.results[0].refused);
          }
        } catch {}
        try {
          const r = await tools.read({ path: s + ":1..1:raw" });
          if (!(r && typeof r === "object" && (r.status === "error" || r.ok === false))) return true;
          if (!/director|EISDIR/i.test(String(r.error ?? ""))) return false;
        } catch (e) {
          if (!/director|EISDIR/i.test(String(e?.message ?? e ?? ""))) return false;
        }
        try {
          const d = await tools.ls({ path: s }).catch(() => _rt("nav.ls", { path: s }));
          return !(d && typeof d === "object" && (d.status === "error" || d.ok === false));
        } catch { return false; }
      })());
    },
    stat(p) {
      return _hintPromise((async () => {
        const s = String(p);
        try {
          const br = await _rt("fs.statBatch", { paths: [s] });
          if (br && br.ok !== false && Array.isArray(br.results) && br.results[0]) {
            const e = br.results[0];
            if (e.refused || e.error) throw new Error(e.error || "fs.stat refused");
            return { exists: Boolean(e.exists), isFile: Boolean(e.isFile), isDir: Boolean(e.isDir), size: Number(e.size ?? 0), mtimeMs: Number(e.mtimeMs ?? 0) };
          }
        } catch (err) {
          if (err && /refused|secret|credential|outside allowed/i.test(String(err.message ?? err))) throw err;
        }
        let isDir = false, exists = false;
        try {
          const r = await tools.read({ path: s + ":1..1:raw" });
          if (!(r && typeof r === "object" && (r.status === "error" || r.ok === false))) { exists = true; }
          else if (/director|EISDIR/i.test(String(r.error ?? ""))) { isDir = true; }
        } catch (e) {
          if (/director|EISDIR/i.test(String(e?.message ?? e ?? ""))) isDir = true;
        }
        if (isDir) {
          try {
            const d = await tools.ls({ path: s }).catch(() => _rt("nav.ls", { path: s }));
            exists = !(d && typeof d === "object" && (d.status === "error" || d.ok === false));
          } catch { exists = false; }
        }
        return { exists, isFile: exists && !isDir, isDir: exists && isDir, size: 0, mtimeMs: 0 };
      })());
    },
    statBatch(paths) {
      return _hintPromise((async () => {
        const list = (Array.isArray(paths) ? paths : [paths]).map(String);
        try {
          const br = await _rt("fs.statBatch", { paths: list });
          if (br && br.ok !== false && Array.isArray(br.results)) return br.results;
        } catch {}
        return await Promise.all(list.map(async (p) => {
          try { return { path: p, ...(await globalThis.fs.stat(p)) }; }
          catch (e) { return { path: p, exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0, refused: true, error: e?.message || String(e) }; }
        }));
      })());
    },
    list(p = ".") {
      return _hintPromise(tools.ls({ path: p }).catch(() => _rt("nav.ls", { path: p })).then((r) => r?.entries ?? []));
    },
    readdir(p = ".", opts) {
      const resolvedP = p && typeof p === "object" && typeof p.path === "string" ? p.path : String(p ?? ".");
      const o = opts && typeof opts === "object" ? opts : {};
      return _hintPromise(_rt("fs.readdir", { ...o, path: resolvedP }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.readdir failed");
        return Array.isArray(r?.entries) ? r.entries : r;
      }));
    },
    mkdir(p, opts) {
      const resolvedP = p && typeof p === "object" && typeof p.path === "string" ? p.path : String(p ?? "");
      const o = opts && typeof opts === "object" ? opts : {};
      return _hintPromise(_rt("fs.mkdir", { ...o, path: resolvedP }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.mkdir failed");
        return r;
      }));
    },
    copy(src, dest, opts) {
      const payload = src && typeof src === "object"
        ? src
        : { ...(opts && typeof opts === "object" ? opts : {}), src: String(src ?? ""), dest: String(dest ?? "") };
      return _hintPromise(_rt("fs.copy", payload).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.copy failed");
        return r;
      }));
    },
    write(p, content, opts) {
      const payload = p && typeof p === "object"
        ? p
        : { ...(opts && typeof opts === "object" ? opts : {}), path: String(p ?? ""), content };
      return _hintPromise(_rt("fs.write", payload).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.write failed");
        return r;
      }));
    },
    rm(p, opts) {
      const payload = p && typeof p === "object"
        ? p
        : { ...(opts && typeof opts === "object" ? opts : {}), path: String(p ?? "") };
      return _hintPromise(_rt("fs.rm", payload).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.rm failed");
        return r;
      }));
    },
    withTempDir(fnOrPrefix, optsOrFn) {
      return _hintPromise((async () => {
        const fn = typeof fnOrPrefix === "function" ? fnOrPrefix : (typeof optsOrFn === "function" ? optsOrFn : null);
        if (!fn) throw new TypeError("fs.withTempDir(fn, opts?) requires a callback function");
        const rawPrefix = typeof fnOrPrefix === "string"
          ? fnOrPrefix
          : (optsOrFn && typeof optsOrFn === "object" && typeof optsOrFn.prefix === "string" ? optsOrFn.prefix : "jeito-tmp-");
        const safePrefix = rawPrefix.replace(/[^A-Za-z0-9._-]/g, "_") || "jeito-tmp-";
        const dir = mkdtempSync(join(tmpdir(), safePrefix));
        try {
          return await fn(dir);
        } finally {
          try { rmSync(dir, { recursive: true, force: true }); } catch {}
        }
      })());
    },
    readLines(p, opts) {
      const resolvedP = p && typeof p === "object" && typeof p.path === "string" ? p.path : String(p ?? "");
      const o = opts && typeof opts === "object" ? opts : {};
      const lineFilter = o.pattern ?? o.grep;
      return _hintPromise(_rt("fs.readLines", { ...o, ...(lineFilter !== undefined ? { pattern: lineFilter, grep: lineFilter } : {}), path: resolvedP }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.readLines failed");
        return r;
      }));
    },
    readJsonl(p, opts) {
      const resolvedP = p && typeof p === "object" && typeof p.path === "string" ? p.path : String(p ?? "");
      const o = opts && typeof opts === "object" ? opts : {};
      const lineFilter = o.pattern ?? o.grep;
      return _hintPromise(_rt("fs.readJsonl", { ...o, ...(lineFilter !== undefined ? { pattern: lineFilter, grep: lineFilter } : {}), path: resolvedP }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "fs.readJsonl failed");
        return r;
      }));
    },
    updateJson(p, mutatorFn, opts) {
      return _hintPromise((async () => {
        if (typeof mutatorFn !== "function") throw new TypeError("fs.updateJson(path, mutatorFn) requires a mutator function");
        const s = String(p ?? "").trim();
        if (!s) throw new Error("fs.updateJson requires a non-empty path");
        const readRes = await _rt("fs.readJson", { path: s });
        if (readRes && readRes.ok === false) throw new Error(readRes.error || "fs.updateJson read failed");
        const doc = readRes && typeof readRes === "object" && "value" in readRes ? readRes.value : readRes;
        const returned = await mutatorFn(doc);
        const nextDoc = returned === undefined ? doc : returned;
        const nextJson = JSON.stringify(nextDoc);
        if (nextJson === undefined) throw new Error("fs.updateJson mutator produced undefined");
        const wr = await _rt("fs.writeJsonAtomic", {
          path: s,
          nextJson,
          ...(opts && opts.allowRedactedWrite === true ? { allowRedactedWrite: true } : {}),
        });
        if (wr && wr.ok === false) throw new Error(wr.error || "fs.updateJson write failed");
        return wr;
      })());
    },
    transform(pathsOrArr, fn, opts) {
      return _hintPromise((async () => {
        if (typeof fn !== "function") throw new TypeError("fs.transform(paths, fn) requires a transform function");
        const rawList = Array.isArray(pathsOrArr) ? pathsOrArr : [pathsOrArr];
        const paths = [];
        const seen = new Set();
        for (const it of rawList) {
          const s = typeof it === "string" ? it.trim() : (it && typeof it === "object" && typeof it.path === "string" ? it.path.trim() : "");
          if (s && !seen.has(s)) { seen.add(s); paths.push(s); }
        }
        if (!paths.length) return { ok: true, files: [], modified: 0, unchanged: 0 };
        const edits = [];
        let unchanged = 0;
        for (const p of paths) {
          const raw = await globalThis.fs.read(p);
          const next = await fn(raw, p);
          if (next === undefined || next === null || next === raw) { unchanged++; continue; }
          if (typeof next !== "string") throw new TypeError("fs.transform callback must return a string");
          edits.push({ path: p, before: raw, after: next });
        }
        if (!edits.length) return { ok: true, files: [], modified: 0, unchanged };
        const res = await _rt("fs.writeBatchAtomic", {
          edits,
          ...(opts && opts.dryRun === true ? { dryRun: true } : {}),
          ...(opts && opts.allowSyntax === true ? { allowSyntax: true } : {}),
        });
        if (res && typeof res === "object" && res.ok === false) {
          const err = new Error(String(res.error || "fs.transform failed"));
          Object.assign(err, res);
          throw err;
        }
        return { ...res, unchanged };
      })());
    },
  };

  // spill.*
  const _armSpillTrunc = (v) => {
    if (v && typeof v === "object" && v.__jeitoSpillTruncated === true) {
      try {
        Object.defineProperty(v, Symbol.toPrimitive, {
          value() {
            const fp = v.field ? "'" + v.field + "'" : "'" + String(v.id || "ev") + "'";
            const kw = v.isString ? "string" : "value";
            const sz = Math.round(Number(v.totalBytes || 0) / 1024) + "KB";
            const sa = v.field && v.isString ? ", '" + v.field + "'" : "";
            throw new Error("Spilled " + kw + " " + fp + " is " + sz + " — use spill.slice('" + String(v.id || "") + "'" + sa + ", 1, 80) or spill.search('" + String(v.id || "") + "', pat) instead of String(spill.get(...))");
          },
          enumerable: false,
          configurable: true,
        });
      } catch {}
    }
    return v;
  };
  globalThis.spill = {
    put(value, label) { return _hintPromise(_rt("spill.put", { value, label })); },
    get(id, path, opts) {
      const payload = typeof path === "object" && path !== null ? { id, opts: path } : { id, path, ...(opts && typeof opts === "object" ? { opts } : {}) };
      return _hintPromise(_rt("spill.get", payload).then((r) => { if (r && r.ok === false) throw new Error(r.error || "spill.get failed"); return _armSpillTrunc(r?.value); }));
    },
    slice(id, startLine = 1, endLine, fieldEndLine) { return _hintPromise(_rt("spill.slice", { id, startLine, ...(endLine !== undefined ? { endLine } : {}), ...(fieldEndLine !== undefined ? { fieldEndLine } : {}) }).then((r) => { if (r && r.ok === false) throw new Error(r.error || "spill.slice failed"); return r; })); },
    search(a, b, c) {
      if (typeof b !== "string") {
        return _hintPromise(_rt("frames.search", { pattern: String(a ?? ""), opts: b && typeof b === "object" ? b : {} }).then((r) => { if (r && r.ok === false) throw new Error(r.error || "frames.search failed"); return r; }));
      }
      return _hintPromise(_rt("spill.search", { id: a, pattern: b, opts: c }).then((r) => { if (r && r.ok === false) throw new Error(r.error || "spill.search failed"); return r; }));
    },
    rank(id, rubric, opts) {
      return _hintPromise((async () => {
        const r = await _rt("spill.rank", { id, rubric, opts });
        if (r && r.ok === false) throw new Error(r.error || "spill.rank failed");
        const items = Array.from(r?.items ?? []);
        if (!items.length) return [];
        const ranked = await globalThis.s1.rank(items.map(it => it.label + "\\n" + it.text), rubric, opts);
        return ranked.map(x => ({ label: items[x.index].label, item: items[x.index].value ?? items[x.index].text, score: x.score, index: x.index }));
      })());
    },
    bundle(a, b, c) {
      return _hintPromise((async () => {
        const payload = Array.isArray(a)
          ? { handles: a, opts: b && typeof b === "object" ? b : {} }
          : { header: String(a ?? ""), handles: Array.isArray(b) ? b : [], opts: c && typeof c === "object" ? c : {} };
        const r = await _rt("spill.bundle", payload);
        if (r && r.ok === false) throw new Error(r.error || "spill.bundle failed");
        return typeof r?.text === "string" ? r.text : r;
      })());
    },
    diff(a, b, opts) {
      return _hintPromise(_rt("spill.diff", { idA: String(a ?? ""), idB: String(b ?? ""), opts: opts && typeof opts === "object" ? opts : {} }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "spill.diff failed");
        return r;
      }));
    },
    list() { return _hintPromise(_rt("spill.list", {})); },
    pipe(selector, destPath, opts = {}) {
      return _hintPromise(_rt("frames.pipe", { selector, destPath: String(destPath ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "spill.pipe failed");
        return r;
      }));
    },
  };
  globalThis.frames = {
    get(id, path, opts) { return globalThis.spill.get(id, path, opts); },
    slice(id, startLine = 1, endLine, fieldEndLine) { return globalThis.spill.slice(id, startLine, endLine, fieldEndLine); },
    search(a, b, c) { return globalThis.spill.search(a, b, c); },
    rank(id, rubric, opts) { return globalThis.spill.rank(id, rubric, opts); },
    bundle(a, b, c) { return globalThis.spill.bundle(a, b, c); },
    diff(a, b, opts) { return globalThis.spill.diff(a, b, opts); },
    list() { return globalThis.spill.list(); },
    pipe(selector, destPath, opts = {}) {
      return _hintPromise(_rt("frames.pipe", { selector, destPath: String(destPath ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "frames.pipe failed");
        return r;
      }));
    },
    pin(summary, opts = {}) {
      return _hintPromise(_rt("frames.pin", { summary: String(summary ?? ""), opts: opts && typeof opts === "object" ? opts : {} }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "frames.pin failed");
        return r;
      }));
    },
    pins(opts = {}) {
      return _hintPromise(_rt("frames.pins", { opts: opts && typeof opts === "object" ? opts : {} }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "frames.pins failed");
        return r;
      }));
    },
    last(toolName, path) {
      return _hintPromise(_rt("frames.last", {
        ...(toolName !== undefined && toolName !== null && String(toolName).trim() ? { tool: String(toolName).trim() } : {}),
        ...(path !== undefined ? { path } : {}),
      }).then((r) => {
        if (r && r.ok === false) throw new Error(r.error || "frames.last failed");
        return r?.value;
      }));
    },
  };

  // lib.*
  {
    const _lc = new Map();
    const _compile = (src) => {
      if (typeof src !== "string" || !src.trim()) throw new Error("Invalid lib lens source");
      const fn = new Function(
        "tools", "read", "grep", "find", "ls", "refs", "diff", "sh", "batch", "docs_search",
        "graph", "git", "gh", "docs", "code", "verify", "s1", "spill",
        "fs", "lib", "tx", "web", "store", "load", "pack", "all", "data",
        "return (" + src + ")",
      )(
        tools, globalThis.read, globalThis.grep, globalThis.find, globalThis.ls, globalThis.refs, globalThis.diff, globalThis.sh, globalThis.batch, globalThis.docs_search,
        globalThis.graph, globalThis.git, globalThis.gh, globalThis.docs, globalThis.code, globalThis.verify, globalThis.s1, globalThis.spill,
        globalThis.fs, globalThis.lib, globalThis.tx, globalThis.web, globalThis.store, globalThis.load, globalThis.pack, globalThis.all, globalThis.data,
      );
      if (typeof fn !== "function") throw new Error("Invalid lib lens source: must evaluate to a function");
      return fn;
    };
    const _libBase = {
      async save(name, fnOrSource, doc = "", opts = {}) { const source = typeof fnOrSource === "function" ? fnOrSource.toString() : String(fnOrSource); const res = await _rt("lib.save", { name, source, doc, scope: opts?.scope ?? "session" }); if (res && res.ok === false) throw new Error(res.error || "lib.save failed"); _lc.delete(name); return res; },
      async call(name, ...args) { let fn = _lc.get(name); if (!fn) { const r = await _rt("lib.inspect", { name }); if (!r || r.ok === false || !r.lens?.source) throw new Error(r?.error || ("Unknown lib lens: " + name)); fn = _compile(r.lens.source); _lc.set(name, fn); } return await fn(...args); },
      async list() { return await _rt("lib.list", {}); },
      async inspect(name, opts = {}) { return await _rt("lib.inspect", { name, scope: opts?.scope }); },
      async remove(name, opts = {}) { _lc.delete(name); const res = await _rt("lib.remove", { name, scope: opts?.scope }); if (res && res.ok === false) throw new Error(res.error || "lib.remove failed"); return res; },
    };
    globalThis.lib = new Proxy(_libBase, {
      get(target, prop) {
        if (typeof prop === "symbol" || _guard.has(prop)) return undefined;
        if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
        return (...args) => target.call(String(prop), ...args);
      },
    });
  }

  // code.*, docs.*, verify.*, graph.*, git.*, gh.*
  const _mkBridgeNs = (ns, methods = []) => {
    const _mkFn = (m) => async (a, b, c) => {
      const opt = c && typeof c === "object" && !Array.isArray(c) ? c : (b && typeof b === "object" && !Array.isArray(b) ? b : {});
      const payload = ns === "graph" && m === "bridge" && typeof a === "string" && typeof b === "string" ? { from: a, to: b, ...opt }
        : ns === "graph" && typeof a === "string" ? { target: a, path: a, ...opt }
        : ns === "code" && m === "slice" && typeof a === "string" ? { spec: a, ...opt }
        : ns === "docs" && m === "matrix" && typeof a === "string" ? { query: a, ...opt }
        : ns === "docs" && m === "matrix" && Array.isArray(a) ? { questions: a, ...opt }
        : ns === "docs" && (m === "frontmatter" || m === "links") && typeof a === "string" ? { path: a, ...opt }
        : ns === "verify" && m === "test" && typeof a === "string" ? { command: a, ...opt }
        : ns === "verify" && m === "claims" && Array.isArray(a) ? { claims: a, ...opt }
        : ns === "verify" && m === "claims" && typeof a === "string" ? { claims: [a], ...opt }
        : ns === "verify" && (m === "lsp" || m === "testAudit") && Array.isArray(a) ? { paths: a, ...opt }
        : ns === "verify" && (m === "lsp" || m === "testAudit") && typeof a === "string" ? { paths: [a], ...opt }
        : ns === "verify" && m === "failBeforeFix" && typeof a === "string" && typeof b === "string" ? { testPath: a, command: b, ...opt }
        : ns === "verify" && m === "failBeforeFix" && typeof a === "string" ? { command: a, ...opt }
        : ns === "verify" && m === "diffSemantics" && typeof a === "string" ? { target: a, path: a, ...opt }
        : a && typeof a === "object" && !Array.isArray(a) ? (b === undefined ? a : { ...a, ...opt })
        : a === undefined ? {} : { arg0: a, arg1: b };
      return await _rt(ns + "." + m, payload);
    };
    const base = {};
    for (const m of methods) base[m] = _mkFn(m);
    return new Proxy(base, {
      get(t, prop) {
        if (typeof prop === "symbol" || _guard.has(prop)) return undefined;
        if (Object.prototype.hasOwnProperty.call(t, prop)) return t[prop];
        return _mkFn(String(prop));
      },
    });
  };
  globalThis.code = _mkBridgeNs("code", ["slice"]);
  globalThis.docs = _mkBridgeNs("docs", ["matrix", "frontmatter", "links"]);
  {
    const _vNs = _mkBridgeNs("verify", ["test", "claims", "lsp", "testAudit", "failBeforeFix", "closeout", "diffSemantics", "perturb"]);
    globalThis.verify = new Proxy(_vNs, {
      get(t, prop) {
        if (prop === "race") {
          return async (cmdOrFn, opts = {}) => {
            const o = opts && typeof opts === "object" ? opts : {};
            const rawBase = typeof cmdOrFn === "function"
              ? { fn: cmdOrFn.toString() }
              : typeof cmdOrFn === "string"
                ? { cmd: cmdOrFn, command: cmdOrFn }
                : (cmdOrFn && typeof cmdOrFn === "object" ? { ...cmdOrFn } : {});
            const base = {
              ...rawBase,
              ...(typeof rawBase.setup === "function" ? { setup: rawBase.setup.toString() } : {}),
              ...(typeof rawBase.actor === "function" ? { actor: rawBase.actor.toString() } : {}),
              ...(typeof rawBase.invariant === "function" ? { invariant: rawBase.invariant.toString() } : {}),
            };
            const sched = {
              actors: o.actors ?? base.actors ?? 4,
              schedules: o.schedules ?? base.schedules ?? 8,
              stallThresholdMs: o.stallThresholdMs ?? base.stallThresholdMs ?? 100,
              ...(o.actorTimeoutMs !== undefined || base.actorTimeoutMs !== undefined
                ? { actorTimeoutMs: o.actorTimeoutMs ?? base.actorTimeoutMs }
                : {}),
              ...(o.schedule && typeof o.schedule === "object" ? o.schedule : {}),
            };
            return await _rt("verify.test", { ...base, ...o, schedule: sched });
          };
        }
        return t[prop];
      },
    });
  }
  globalThis.graph = _mkBridgeNs("graph", ["imports", "callers", "docs", "bridge", "coupled"]);
  const _refactorRename = async (a, b, c, d) => {
    let p;
    if (a && typeof a === "object" && !Array.isArray(a)) {
      p = { ...a };
    } else {
      const raw = String(a ?? "");
      const lm = /^(.+):(\\d+)$/.exec(raw);
      const sm = /^(.+)::([A-Za-z_$][\\w$]*)$/.exec(raw) || /^(.+?\\.[A-Za-z0-9]+):([A-Za-z_$][\\w$.]*)$/.exec(raw);
      if (lm) p = { path: lm[1], line: Number(lm[2]), newName: String(b ?? ""), ...(c && typeof c === "object" ? c : {}) };
      else if (sm) p = { path: sm[1], symbol: sm[2], newName: String(b ?? ""), ...(c && typeof c === "object" ? c : {}) };
      else p = { path: raw, line: Number(b ?? 0), newName: String(c ?? ""), ...(d && typeof d === "object" ? d : {}) };
    }
    return await _rt("refactor.renameSymbol", p);
  };
  const _refactorMoveFile = async (a, b, c) => {
    const p = a && typeof a === "object" && !Array.isArray(a)
      ? { ...a }
      : { from: String(a ?? ""), to: String(b ?? ""), ...(c && typeof c === "object" ? c : {}) };
    return await _rt("refactor.moveFile", p);
  };
  const _refactorExtract = async (a, b, c) => {
    const p = a && typeof a === "object" && !Array.isArray(a)
      ? { ...a }
      : { from: String(a ?? ""), to: String(b ?? ""), ...(c && typeof c === "object" ? c : {}) };
    return await _rt("refactor.extract", p);
  };
  globalThis.refactor = { rename: _refactorRename, renameSymbol: _refactorRename, moveFile: _refactorMoveFile, extract: _refactorExtract };
  globalThis.world = _mkBridgeNs("world", ["fork", "run", "cleanup", "shootout", "probeTest", "trim"]);
  ${buildLabClientJsSnippet()}
  globalThis.git = {
    async status(scope) { const r = await _rt("git_query", { action: "status", ...(typeof scope === "string" ? { scope } : scope && typeof scope === "object" ? scope : {}) }); if (r && r.ok === false) throw new Error(r.error || "git.status failed"); return r; },
    async diff(opts = {}) { const o = typeof opts === "string" ? { path: opts } : opts && typeof opts === "object" ? opts : {}; const r = await _rt("git_query", { action: "diff", ...o }); if (r && r.ok === false) throw new Error(r.error || "git.diff failed"); return r; },
    async log(opts = {}) { const r = await _rt("git_query", { action: "log", ...(typeof opts === "number" ? { limit: opts } : opts && typeof opts === "object" ? opts : {}) }); if (r && r.ok === false) throw new Error(r.error || "git.log failed"); return r; },
    async show(rev, opts = {}) { const r = await _rt("git_query", { action: "show", rev: String(rev ?? "HEAD"), ...(opts && typeof opts === "object" ? opts : {}) }); if (r && r.ok === false) throw new Error(r.error || "git.show failed"); return r; },
    async blame(path, startLine, endLine) { const o = startLine && typeof startLine === "object" ? startLine : { ...(startLine !== undefined ? { startLine } : {}), ...(endLine !== undefined ? { endLine } : {}) }; const r = await _rt("git_query", { action: "blame", path: String(path ?? ""), ...o }); if (r && r.ok === false) throw new Error(r.error || "git.blame failed"); return r; },
    async mergeBase(a = "HEAD", b) { const o = a && typeof a === "object" ? a : { a, ...(b !== undefined ? { b } : {}) }; const r = await _rt("git_query", { action: "mergebase", ...o }); if (r && r.ok === false) throw new Error(r.error || "git.mergeBase failed"); return r; },
    async rangeDiff(a, b, c) { const o = a && typeof a === "object" ? a : { a, b, ...(c !== undefined ? { c } : {}) }; const r = await _rt("git_query", { action: "rangediff", ...o }); if (r && r.ok === false) throw new Error(r.error || "git.rangeDiff failed"); return r; },
    async stack() { const r = await _rt("git_query", { action: "stack" }); if (r && r.ok === false) throw new Error(r.error || "git.stack failed"); return r; },
    async resolveConflict(pathOrOpts, opts = {}) {
      const p = pathOrOpts && typeof pathOrOpts === "object" && !Array.isArray(pathOrOpts)
        ? { ...pathOrOpts }
        : { ...(pathOrOpts !== undefined ? { path: String(pathOrOpts) } : {}), ...(opts && typeof opts === "object" ? opts : {}) };
      return await _rt("git.resolveConflict", p);
    },
  };
  globalThis.gh = {
    async pr(num) { const o = num && typeof num === "object" ? num : { ...(num !== undefined ? { num } : {}) }; const r = await _rt("gh_query", { action: "pr", ...o }); if (r && r.ok === false) throw new Error(r.error || "gh.pr failed"); return r; },
    async checks(num) { const o = num && typeof num === "object" ? num : { ...(num !== undefined ? { num } : {}) }; const r = await _rt("gh_query", { action: "checks", ...o }); if (r && r.ok === false) throw new Error(r.error || "gh.checks failed"); return r; },
    async reviewThreads(num, opts) { const o = num && typeof num === "object" ? num : { ...(num !== undefined ? { num } : {}), ...(opts && typeof opts === "object" ? opts : {}) }; const r = await _rt("gh_query", { action: "reviewthreads", ...o }); if (r && r.ok === false) throw new Error(r.error || "gh.reviewThreads failed"); return r; },
  };

  // tx(fn) / tx.transaction(fn) + tx.fork(plans, { test? }) backed by world.shootout / shadow.fork
  const _txCollectPlan = async (spec, opts = {}) => {
    if (typeof spec === "function") {
      const ops = [];
      const s = {
        async read(p) { return await tools.read({ path: p }); },
        async edit(arg) { ops.push({ kind: "edit", arg }); return { ok: true, virtual: true }; },
        async write(path, content, overwrite = true) { ops.push({ kind: "write", path, content, overwrite }); return { ok: true, virtual: true }; },
      };
      await spec(s);
      return { ops, ...opts };
    }
    if (typeof spec === "string") return { input: spec, patch: spec, ...opts };
    return spec && typeof spec === "object" ? { ...spec, ...opts } : { ...opts };
  };
  const _txTransaction = async (fn) => {
    const b = await _rt("tx.begin", {});
    if (!b || b.ok === false || !b.txId) throw new Error(b?.error || "tx.begin failed");
    const txId = b.txId;
    const cap = async (p) => { const c = await _rt("tx.capture", { txId, path: p }); if (c && c.ok === false) throw new Error(c.error || "tx.capture failed"); };
    const rec = async (p) => { const r = await _rt("tx.capture", { txId, path: p, phase: "after" }); if (r && r.ok === false) throw new Error(r.error || "tx.capture(after) failed"); };
    const t = {
      async read(p) { return await tools.read({ path: p }); },
      async edit(arg) {
        let payload;
        if (typeof arg === "string") payload = { input: arg };
        else if (arg && typeof arg === "object") {
          const n = await _rt("tx.normalizeEdit", arg);
          if (!n || n.ok === false || !n.normalized || typeof n.normalized.input !== "string") throw new Error(n?.error || "tx.edit failed to normalize edit");
          payload = n.normalized;
        } else throw new Error("tx.edit expects a patch string or structured edit object");
        const paths = [], seen = new Set();
        for (const m of String(payload.input).matchAll(/^\\[([^\\]#\\r\\n]+)#[^\\]]+\\]/gm)) {
          if (m[1]) { const p = m[1].trim(); if (!seen.has(p)) { seen.add(p); paths.push(p); await cap(p); } }
        }
        const r = await tools.edit(payload);
        for (const p of paths) await rec(p);
        return r;
      },
      async write(path, content, overwrite = true) { await cap(path); const r = await tools.write({ path, content, overwrite }); await rec(path); return r; },
    };
    try {
      const res = await fn(t);
      const cm = await _rt("tx.commit", { txId });
      if (cm && cm.ok === false) throw new Error(cm.error || "tx.commit failed");
      return res;
    } catch (err) {
      const rbErrors = [];
      try {
        const rb = await _rt("tx.rollback", { txId });
        if (rb && rb.ok === false) {
          if (Array.isArray(rb.rollbackErrors) && rb.rollbackErrors.length) rbErrors.push(...rb.rollbackErrors);
          else rbErrors.push(rb.error || "tx.rollback failed");
        }
      } catch (re) { rbErrors.push(re?.message || String(re)); }
      if (rbErrors.length) {
        const base = err instanceof Error ? err.message : String(err);
        const combined = new Error(base + " (rollback errors: " + rbErrors.join("; ") + ")");
        combined.cause = err;
        combined.rollbackErrors = rbErrors;
        throw combined;
      }
      throw err;
    }
  };
  const _txFn = (fn) => _txTransaction(fn);
  _txFn.transaction = _txTransaction;
  _txFn.shadow = async (fnOrPatch, opts = {}) => await _rt("shadow.simulate", await _txCollectPlan(fnOrPatch, opts));
  _txFn.fork = async (plansObj, opts = {}) => {
    const plans = {};
    for (const [name, spec] of Object.entries(plansObj ?? {})) {
      plans[name] = await _txCollectPlan(spec);
    }
    if (opts?.preview) {
      const res = await _rt("world.forkPreview", {
        plans,
        preview: opts.preview,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      });
      return await _egoFwdImage(res);
    }
    const testCmd = typeof opts?.test === "string" && opts.test.trim()
      ? opts.test.trim()
      : (typeof opts?.testCmd === "string" && opts.testCmd.trim() ? opts.testCmd.trim() : "");
    if (testCmd) {
      const out = await _rt("world.shootout", {
        plans,
        testCmd,
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.runMutants !== undefined ? { runMutants: opts.runMutants } : {}),
        ...(opts.keepWorlds !== undefined ? { keepWorlds: opts.keepWorlds } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      });
      if (opts?.discriminate) {
        const disc = await _rt("world.discriminate", {
          plans,
          discriminate: opts.discriminate,
          ...(opts.scenarios ? { scenarios: opts.scenarios } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
        });
        return { ...out, discrimination: disc };
      }
      return out;
    }
    if (opts?.discriminate) {
      return await _rt("world.discriminate", {
        plans,
        discriminate: opts.discriminate,
        ...(opts.scenarios ? { scenarios: opts.scenarios } : {}),
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
      });
    }
    return await _rt("shadow.fork", { plans, ...opts });
  };
  _txFn.trim = async (opts = {}) => {
    const p = typeof opts === "string"
      ? { testCmd: opts }
      : (opts && typeof opts === "object"
        ? { ...opts, ...(typeof opts.test === "string" && !opts.testCmd ? { testCmd: opts.test } : {}) }
        : {});
    return await _rt("world.trim", p);
  };
  _txFn.commitShadow = async (shadowId, opts = {}) => await _rt("shadow.commit", { shadowId: String(shadowId ?? ""), ...opts });
  globalThis.tx = _txFn;

  // Upgrade probe.{test,save,list,remove,runAll,diff,xray} to host bridge ops so CapabilityLedger tracks them cleanly
  if (globalThis.probe) {
    globalThis.probe.test = async (codeOrOpts, opts = {}) => {
      const payload = codeOrOpts && typeof codeOrOpts === "object"
        ? codeOrOpts
        : { code: String(codeOrOpts ?? ""), ...(opts && typeof opts === "object" ? opts : {}) };
      return await _rt("probe.test", payload);
    };
    globalThis.probe.edit = async (id, patch, runOpts) => {
      const payload = { id: String(id ?? "last"), patch, ...(runOpts !== undefined ? { runOpts } : {}) };
      return await _rt("probe.edit", payload);
    };
    globalThis.probe.promote = async (a, b, c) => {
      if (typeof a === "string" && (b === undefined || (b && typeof b === "object" && !Array.isArray(b)))) {
        return await _rt("probe.promote", { id: "last", destPath: a, ...(b && typeof b === "object" ? b : {}) });
      }
      const payload = { id: String(a ?? "last"), destPath: String(b ?? ""), ...(c && typeof c === "object" ? c : {}) };
      return await _rt("probe.promote", payload);
    };
    globalThis.probe.why = async (input, opts = {}) => {
      const payload = typeof input === "string"
        ? { cmd: input, ...(opts && typeof opts === "object" ? opts : {}) }
        : { ...(input && typeof input === "object" ? input : {}), ...(opts && typeof opts === "object" ? opts : {}) };
      if (typeof payload.target === "function") payload.target = payload.target.toString();
      return await _rt("probe.why", payload);
    };
    globalThis.probe.matrix = async (target, factors, opts = {}) => {
      const payload = (target && typeof target === "object" && !Array.isArray(target) && factors === undefined)
        ? { ...target }
        : { target, factors, ...(opts && typeof opts === "object" ? opts : {}) };
      if (typeof payload.target === "function") payload.target = payload.target.toString();
      if (typeof payload.mapArgs === "function") payload.mapArgs = payload.mapArgs.toString();
      if (typeof payload.check === "function") payload.check = payload.check.toString();
      return await _rt("probe.matrix", payload);
    };
    globalThis.probe.fuzz = async (target, arbitraries, opts = {}) => {
      const payload = (target && typeof target === "object" && !Array.isArray(target) && arbitraries === undefined)
        ? { ...target }
        : { target, ...(arbitraries !== undefined ? { arbitraries } : {}), ...(opts && typeof opts === "object" ? opts : {}) };
      if (typeof payload.target === "function") payload.target = payload.target.toString();
      if (typeof payload.check === "function") payload.check = payload.check.toString();
      return await _rt("probe.fuzz", payload);
    };
    globalThis.probe.save = async (name, fnOrSource, opts = {}) => {
      const source = typeof fnOrSource === "function" ? fnOrSource.toString() : String(fnOrSource ?? "");
      return await _rt("probe.save", { name, source, ...(opts && typeof opts === "object" ? opts : {}) });
    };
    globalThis.probe.list = async () => await _rt("probe.list", {});
    globalThis.probe.remove = async (name) => await _rt("probe.remove", { name });
    globalThis.probe.runAll = async (opts = {}) => await _rt("probe.runSaved", opts && typeof opts === "object" ? opts : {});
    globalThis.probe.diff = async (target, opts = {}) => {
      const payload = typeof target === "string"
        ? { target, ...(opts && typeof opts === "object" ? opts : {}) }
        : (target && typeof target === "object" ? target : {});
      return await _rt("probe.diff", payload);
    };
    globalThis.probe.xray = async (t, a, o = {}) => {
      const known = new Set(["file", "line", "at", "runCmd", "cmd", "target", "args", "capture", "do", "cwd", "timeoutMs", "env", "cases", "compareWith", "labelA", "labelB"]);
      let payload;
      if (typeof t === "function" || typeof t === "string") {
        const target = typeof t === "function" ? t.toString() : t;
        const ex = o && typeof o === "object" ? o : {};
        if (Array.isArray(a)) payload = { target, args: a, ...ex };
        else if (a && typeof a === "object") {
          if (a.cases && typeof a.cases === "object") payload = { target, ...a, ...ex };
          else {
            const ks = Object.keys(a);
            if (!ks.some((k) => known.has(k)) && ks.length >= 2 && ks.every((k) => Array.isArray(a[k]))) payload = { target, cases: a, ...ex };
            else if (ks.some((k) => known.has(k))) payload = { target, ...a, ...ex };
            else payload = { target, args: [a], ...ex };
          }
        } else if (a !== undefined) payload = { target, args: [a], ...ex };
        else payload = { target, args: [], ...ex };
      } else {
        payload = t && typeof t === "object" ? { ...t } : {};
        if (typeof payload.target === "function") payload.target = payload.target.toString();
      }
      return await _rt("probe.xray", payload);
    };
  }

  // Stateful ego.* & visual.* browser bridge with auto inline screenshot forwarding
  const _egoFwdImage = async (res) => {
    if (res && res.image && typeof res.image === "object" && res.image.type === "image" && typeof res.image.data === "string" && typeof globalThis.image === "function") {
      try {
        await globalThis.image(res.image);
        const imgPath = res.pngPath || res.stripPath || res.compositePath || res.screenshotPath;
        return { ...res, image: { forwarded: true, mimeType: res.image.mimeType, ...(imgPath ? { path: imgPath } : {}) } };
      } catch {}
    }
    return res;
  };
  globalThis.ego = {
    async run(jsBody, opts = {}) {
      const isFn = typeof jsBody === "function";
      const code = isFn ? Function.prototype.toString.call(jsBody) : String(jsBody ?? "");
      return await _egoFwdImage(await _rt("ego.run", { code, ...(isFn ? { isFn: true } : {}), ...(opts && typeof opts === "object" ? opts : {}) }));
    },
    async xray(opts = {}) {
      return await _egoFwdImage(await _rt("ego.xray", opts && typeof opts === "object" ? opts : {}));
    },
    async captureStrip(opts = {}) {
      return await _egoFwdImage(await _rt("ego.captureStrip", opts && typeof opts === "object" ? opts : {}));
    },
    async visualDiff(opts = {}) {
      return await _egoFwdImage(await _rt("ego.visualDiff", opts && typeof opts === "object" ? opts : {}));
    },
    async compare(spec = {}) {
      return await _egoFwdImage(await _rt("ego.compare", spec && typeof spec === "object" ? spec : {}));
    },
    async snapshot(opts = {}) {
      return await _rt("ego.snapshot", opts && typeof opts === "object" ? opts : {});
    },
    async act(ref, action, opts = {}) {
      const p = ref && typeof ref === "object" && !Array.isArray(ref)
        ? { ...ref }
        : { ref: String(ref ?? ""), action, ...(opts && typeof opts === "object" ? opts : {}) };
      return await _egoFwdImage(await _rt("ego.act", p));
    },
    async inspect(opts = {}) {
      const p = typeof opts === "string" ? { url: opts } : (opts && typeof opts === "object" ? opts : {});
      return await _rt("ego.inspect", p);
    },
    async actSequence(steps, opts = {}) {
      const p = Array.isArray(steps)
        ? { steps, ...(opts && typeof opts === "object" ? opts : {}) }
        : { ...(steps && typeof steps === "object" ? steps : {}), ...(opts && typeof opts === "object" ? opts : {}) };
      return await _rt("ego.actSequence", p);
    },
    async baselineLock(urlOrOpts, opts = {}) {
      const p = typeof urlOrOpts === "string"
        ? { url: urlOrOpts, ...(opts && typeof opts === "object" ? opts : {}) }
        : { ...(urlOrOpts && typeof urlOrOpts === "object" ? urlOrOpts : {}), ...(opts && typeof opts === "object" ? opts : {}) };
      return await _egoFwdImage(await _rt("ego.baselineLock", p));
    },
    async lockBaseline(urlOrOpts, opts = {}) {
      const p = typeof urlOrOpts === "string"
        ? { url: urlOrOpts, ...(opts && typeof opts === "object" ? opts : {}) }
        : { ...(urlOrOpts && typeof urlOrOpts === "object" ? urlOrOpts : {}), ...(opts && typeof opts === "object" ? opts : {}) };
      return await _egoFwdImage(await _rt("ego.lockBaseline", p));
    },
    async state() { return await _rt("ego.state", {}); },
    async reset() { return await _rt("ego.reset", {}); },
    async available() { return await _rt("ego.available", {}); },
    ${buildEgoTabMethodSource("_rt", "_egoFwdImage")},
    ${buildEgoSpaceMethodSource("_rt", "_egoFwdImage")},
  };
  globalThis.visual = {
    async compare(spec = {}) {
      return await _egoFwdImage(await _rt("visual.compare", spec && typeof spec === "object" ? spec : {}));
    },
  };

  // Human-intent & assumption bridge (why / record / assumption)
  const _normIntentWhy = (target, opts = {}) => {
    const extra = opts && typeof opts === "object" ? opts : {};
    if (typeof target === "string") {
      const s = target.trim();
      const sepIdx = s.indexOf("::");
      if (sepIdx > 0) {
        return { path: s.slice(0, sepIdx).trim(), symbol: s.slice(sepIdx + 2).trim(), ...extra };
      }
      if (!/\\s/.test(s) && !/^[a-zA-Z]+:\\/\\//.test(s)) {
        const cm = /^(.+?\\.[A-Za-z0-9]{1,8}|[^:\\s]*\\/[^:\\s]+):([A-Za-z_$][A-Za-z0-9_$.#]*|\\d+(?:[-.]\\.?\\d+)?)$/.exec(s);
        if (cm) {
          return { path: cm[1].trim(), symbol: cm[2].trim(), ...extra };
        }
        if (s.includes("/") || /\\.[A-Za-z0-9]{1,8}$/.test(s)) {
          return { path: s, ...extra };
        }
      }
      return { query: s, ...extra };
    }
    return target && typeof target === "object" ? { ...target, ...extra } : { ...extra };
  };
  const _normIntentEntry = (entry, opts = {}) => {
    const extra = opts && typeof opts === "object" ? opts : {};
    if (typeof entry === "string") return { text: entry, ...extra };
    return entry && typeof entry === "object" ? { ...entry, ...extra } : { ...extra };
  };
  globalThis.intent = {
    async why(target, opts = {}) { return await _rt("intent.why", _normIntentWhy(target, opts)); },
    async record(entry, opts = {}) { return await _rt("intent.record", _normIntentEntry(entry, opts)); },
    async assumption(entry, opts = {}) { return await _rt("intent.assumption", _normIntentEntry(entry, opts)); },
  };

  // Native sessions.* transcript inspector
  globalThis.sessions = {
    async list(opts = {}) { return await _rt("sessions.list", opts && typeof opts === "object" ? opts : {}); },
    async live(opts = {}) { return await _rt("sessions.live", opts && typeof opts === "object" ? opts : {}); },
    async digest(pathOrId, opts = {}) { return await _rt("sessions.digest", { target: String(pathOrId ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }); },
    async errors(pathOrId, opts = {}) { return await _rt("sessions.errors", { target: String(pathOrId ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }); },
    async turns(pathOrId, opts = {}) { return await _rt("sessions.turns", { target: String(pathOrId ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }); },
    async peek(pathOrId, opts = {}) { return await _rt("sessions.peek", { target: String(pathOrId ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }); },
    async xray(pathOrId, opts = {}) { return await _rt("sessions.xray", { target: String(pathOrId ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }); },
  };

  // Clean-room MIT Delta CLI provenance & multiplayer bridge
  const _deltaOpts = (opts) => {
    if (!opts || typeof opts !== "object") return {};
    const { env: _env, binPath: _binPath, ...rest } = opts;
    return rest;
  };
  globalThis.delta = {
    async status(opts = {}) { return await _rt("delta.status", _deltaOpts(opts)); },
    async blame(path, opts = {}) { return await _rt("delta.blame", { ..._deltaOpts(opts), path: String(path ?? "") }); },
    async notes(path, opts = {}) { return await _rt("delta.notes", { ..._deltaOpts(opts), path: String(path ?? "") }); },
    async noteAdd(path, opts = {}) { return await _rt("delta.noteAdd", { ..._deltaOpts(opts), path: String(path ?? "") }); },
    async why(path, opts = {}) { return await _rt("delta.why", { ..._deltaOpts(opts), path: String(path ?? "") }); },
    async search(query = "", opts = {}) { return await _rt("delta.search", { ..._deltaOpts(opts), query: String(query ?? "") }); },
    async show(thread, opts = {}) { return await _rt("delta.show", { ..._deltaOpts(opts), thread }); },
    async tree(thread, opts = {}) { return await _rt("delta.tree", { ..._deltaOpts(opts), ...(thread !== undefined ? { thread } : {}) }); },
    async send(thread, message, opts = {}) { return await _rt("delta.send", { ..._deltaOpts(opts), thread: String(thread ?? ""), message: String(message ?? "") }); },
    async fork(opts = {}) { return await _rt("delta.fork", _deltaOpts(opts)); },
    async merge(child, opts = {}) { return await _rt("delta.merge", { ..._deltaOpts(opts), child: String(child ?? "") }); },
    async aliasCommit(newRev, oldRev, opts = {}) { return await _rt("delta.aliasCommit", { ..._deltaOpts(opts), newRev: String(newRev ?? ""), oldRev: String(oldRev ?? "") }); },
  };

  globalThis.web = {
    async search(query, opts = {}) { return await tools.web_search({ query, ...opts }); },
    async fetch(urls, opts = {}) { return await tools.web_fetch({ urls: Array.isArray(urls) ? urls : [urls], ...opts }); },
  };
  // Fluent Pipe<T> & top-level verbs
  const _pMap = async (xs, fn, lim = 8) => {
    const arr = Array.from(xs ?? []);
    if (!arr.length) return [];
    const out = new Array(arr.length);
    let next = 0;
    const n = Math.min(lim, arr.length);
    await Promise.all(Array.from({ length: n }, async () => { while (next < arr.length) { const i = next++; out[i] = await fn(arr[i], i); } }));
    return out;
  };
  const _asArr = (v) => {
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") {
      if (Array.isArray(v.matches)) return v.matches;
      if (Array.isArray(v.targets)) return v.targets;
      if (Array.isArray(v.items)) return v.items;
      if (Array.isArray(v.entries)) return v.entries;
      if (Array.isArray(v.files)) return v.files;
      if (Array.isArray(v.commits)) return v.commits;
      if (Array.isArray(v.results)) return v.results;
      if (Array.isArray(v.hits)) return v.hits;
      return [v];
    }
    return v === undefined || v === null ? [] : [v];
  };
  const _kf = (k) => typeof k === "function" ? k : (x => x && typeof x === "object" ? x[k] : undefined);
  const _fwdMeta = (src, dst) => {
    if (!src || typeof src !== "object" || !Array.isArray(dst)) return dst;
    const ks = ["mode", "connections", "groups", "conceptLeads", "hubs", "complete", "textFilesComplete", "totalMatches", "ok", "status", "syntax", "cursor", "partialReason", "skipped", "text", "error"];
    let copied = false;
    for (const k of ks) {
      if (k in src && !(k in dst)) {
        try { Object.defineProperty(dst, k, { value: src[k], enumerable: false, configurable: true, writable: true }); copied = true; } catch {}
      }
    }
    const isRanked = src.mode === "ranked";
    if (copied || isRanked || ("targets" in src) || ("matches" in src)) {
      try { Object.defineProperty(dst, "targets", { value: isRanked ? dst : src.targets, enumerable: false, configurable: true, writable: true }); } catch {}
      try { Object.defineProperty(dst, "matches", { value: isRanked ? (src.matches ?? []) : dst, enumerable: false, configurable: true, writable: true }); } catch {}
    }
    if (isRanked && typeof src.toJSON === "function") {
      const origJson = src.toJSON();
      try { Object.defineProperty(dst, "toJSON", { value: () => ({ ...(origJson && typeof origJson === "object" ? origJson : {}), mode: "ranked", targets: Array.from(dst) }), enumerable: false, configurable: true, writable: true }); } catch {}
    }
    return dst;
  };
  class _Pipe {
    constructor(p) { this._p = Promise.resolve(p); }
    then(f, r) { return this._p.then(f, r); }
    catch(r) { return this._p.catch(r); }
    finally(f) { return this._p.finally(f); }
    filter(fn) { return new _Pipe(this._p.then(v => _fwdMeta(v, _asArr(v).filter(fn)))); }
    map(fn) { return new _Pipe(this._p.then(v => _asArr(v).map(fn))); }
    flatMap(fn) { return new _Pipe(this._p.then(v => _asArr(v).flatMap(fn))); }
    take(n) { const lim = Math.max(0, Math.floor(Number(n) || 0)); return new _Pipe(this._p.then(v => _fwdMeta(v, _asArr(v).slice(0, lim)))); }
    pick(...keys) { const ks = keys.flat(); return new _Pipe(this._p.then(v => _asArr(v).map(it => { if (!it || typeof it !== "object") return it; const o = {}; for (const k of ks) if (k in it) o[k] = it[k]; return o; }))); }
    count() { return new _Pipe(this._p.then(v => _asArr(v).length)); }
    groupBy(keyOrFn) { const fn = _kf(keyOrFn); return new _Pipe(this._p.then(v => { const map = new Map(); for (const it of _asArr(v)) { const k = fn(it); let g = map.get(k); if (!g) { g = { key: k, count: 0, items: [] }; map.set(k, g); } g.items.push(it); g.count = g.items.length; } return Array.from(map.values()); })); }
    sortBy(keyOrFn, dir = "asc") { const fn = _kf(keyOrFn); const desc = dir === "desc" || dir === -1; return new _Pipe(this._p.then(v => { const arr = [..._asArr(v)]; arr.sort((a, b) => { const av = fn(a), bv = fn(b); if (av === bv) return 0; if (av === undefined || av === null) return 1; if (bv === undefined || bv === null) return -1; const cmp = (typeof av === "number" && typeof bv === "number") ? av - bv : String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0; return desc ? -cmp : cmp; }); return arr; })); }
    read(opts) { return new _Pipe(this._p.then(async v => { const paths = [], seen = new Set(); for (const it of _asArr(v)) { const p = typeof it === "string" ? it : (typeof it?.path === "string" ? it.path : typeof it?.target === "string" ? it.target.split("::")[0] : typeof it?.key === "string" ? it.key : ""); if (p && !seen.has(p)) { seen.add(p); paths.push(p); } } return _wrapReadArr(await _pMap(paths, p => tools.read({ path: p, ...(opts && typeof opts === "object" ? opts : {}) }), 8)); })); }
    s1Filter(criterion, opts) { return new _Pipe(this._p.then(v => globalThis.s1.filter(_asArr(v), criterion, opts))); }
    s1Rank(criterion, topK, opts) { const o = typeof topK === "number" ? { ...(opts && typeof opts === "object" ? opts : {}), topK } : (topK && typeof topK === "object" ? topK : opts); return new _Pipe(this._p.then(v => globalThis.s1.rank(_asArr(v), criterion, o))); }
  }
  for (const m of ["replace", "replaceAll", "slice", "split", "trim", "match", "matchAll", "startsWith", "endsWith"]) {
    if (!(m in _Pipe.prototype)) {
      Object.defineProperty(_Pipe.prototype, m, {
        enumerable: false,
        configurable: true,
        value() {
          try { this._p.catch?.(() => {}); } catch {}
          throw new TypeError("Cannot call ." + m + "() on an unawaited Promise. " + _UN_AWAITED_HINT);
        },
      });
    }
  }
  const _pipe = (p) => p instanceof _Pipe ? p : new _Pipe(p);
  const _wrapReadArr = (arr) => {
    const attach = (k, val) => { try { Object.defineProperty(arr, k, { value: val, enumerable: false, configurable: true, writable: true }); } catch {} };
    attach("files", arr);
    attach("ok", arr.every(f => f?.ok !== false && f?.status !== "error"));
    attach("complete", arr.every(f => f?.complete !== false));
    return arr;
  };
  globalThis.read = (target, opts) => {
    if (Array.isArray(target)) return _pipe(_pMap(target, p => typeof p === "string" ? tools.read({ path: p, ...(opts && typeof opts === "object" ? opts : {}) }) : tools.read({ ...p, ...(opts && typeof opts === "object" ? opts : {}) }), 8).then(_wrapReadArr));
    if (target && typeof target === "object") return _pipe(tools.read(opts && typeof opts === "object" ? { ...target, ...opts } : target));
    return _pipe(tools.read({ path: String(target ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }));
  };
  globalThis.grep = (pat, pathsOrOpts, extra) => {
    let payload;
    if (pat instanceof RegExp) payload = { pattern: pat.source, syntax: "regex", ...(pat.flags.includes("i") ? { case: "insensitive" } : {}) };
    else if (pat && typeof pat === "object") payload = { ...pat };
    else payload = { pattern: String(pat ?? "") };
    if (typeof pathsOrOpts === "string" || Array.isArray(pathsOrOpts)) payload.paths = pathsOrOpts;
    else if (pathsOrOpts && typeof pathsOrOpts === "object") Object.assign(payload, pathsOrOpts);
    if (extra && typeof extra === "object") Object.assign(payload, extra);
    return _pipe(Promise.resolve().then(() => tools.grep(payload)).then(r => {
      const isRanked = r?.mode === "ranked" || (r?.mode !== "matches" && r?.totalMatches !== 0 && !Array.isArray(r?.matches) && Array.isArray(r?.targets));
      const arr = isRanked ? (Array.isArray(r?.targets) ? [...r.targets] : []) : (Array.isArray(r?.matches) ? [...r.matches] : []);
      const attach = (k, val) => { try { Object.defineProperty(arr, k, { value: val, enumerable: false, configurable: true, writable: true }); } catch {} };
      attach("matches", isRanked ? (Array.isArray(r?.matches) ? [...r.matches] : []) : arr);
      attach("targets", isRanked ? arr : (Array.isArray(r?.targets) ? [...r.targets] : undefined));
      attach("mode", r?.mode ?? (isRanked ? "ranked" : "matches"));
      attach("totalMatches", r?.totalMatches ?? (Array.isArray(r?.matches) ? r.matches.length : arr.length));
      attach("complete", r?.complete ?? true);
      attach("textFilesComplete", r?.textFilesComplete ?? (r?.complete ?? true));
      if (r && typeof r === "object") {
        for (const k of ["ok", "status", "syntax", "connections", "groups", "conceptLeads", "hubs", "cursor", "partialReason", "skipped", "text", "error"]) {
          if (k in r) attach(k, r[k]);
        }
      }
      if (isRanked) {
        attach("toJSON", () => ({ ...(r && typeof r === "object" ? r : {}), mode: r?.mode ?? "ranked", targets: Array.from(arr), complete: r?.complete ?? true }));
      }
      return arr;
    }));
  };
  globalThis.find = (pat, scopeOrOpts) => {
    const _call = (a) => tools.find(a).catch(() => _rt("nav.find", a)).then(_attachEntriesIterable);
    if (pat && typeof pat === "object" && !Array.isArray(pat)) return _pipe(_call(pat));
    const opt = typeof scopeOrOpts === "string" ? { scope: scopeOrOpts } : (scopeOrOpts && typeof scopeOrOpts === "object" ? scopeOrOpts : {});
    return _pipe(_call(Array.isArray(pat) ? { patterns: pat, ...opt } : { pattern: String(pat ?? ""), ...opt }));
  };
  globalThis.ls = (p, opts) => {
    const _call = (a) => tools.ls(a).catch(() => _rt("nav.ls", a)).then(_attachEntriesIterable);
    return _pipe(p && typeof p === "object" ? _call(p) : _call({ ...(p !== undefined ? { path: String(p) } : {}), ...(opts && typeof opts === "object" ? opts : {}) }));
  };
  globalThis.refs = (t, opts) => {
    const _call = (a) => tools.refs(a).catch(() => _rt("nav.refs", a));
    return _pipe(t && typeof t === "object" ? _call(t) : _call({ target: String(t ?? ""), ...(opts && typeof opts === "object" ? opts : {}) }));
  };
  globalThis.docs_search = (q, scopeOrOpts) => {
    const _call = (a) => tools.docs_search(a).catch((err) => _rt("nav.docs_search", a).catch(() => { throw err; })).then((r) => _decorateCollection(r, "hits"));
    const _opt = typeof scopeOrOpts === "string" ? { scope: scopeOrOpts } : (scopeOrOpts && typeof scopeOrOpts === "object" ? scopeOrOpts : {});
    if (q && typeof q === "object" && !Array.isArray(q)) return _pipe(_call({ ...q, ..._opt }));
    return _pipe(_call({ query: String(q ?? ""), ..._opt }));
  };
  globalThis.diff = (src, scopeOrOpts) => {
    if (src && typeof src === "object") return _pipe(tools.diff(src));
    const opt = typeof scopeOrOpts === "string" ? { scope: scopeOrOpts } : (scopeOrOpts && typeof scopeOrOpts === "object" ? scopeOrOpts : {});
    if (src === undefined) return _pipe(tools.diff(opt));
    const s = String(src).trim();
    const _DIFF_VIEWS = new Set(["summary", "patch", "structure", "impact", "review", "seams", "behavior"]);
    if (_DIFF_VIEWS.has(s)) return _pipe(tools.diff({ view: s, ...opt }));
    if (!/(?:\\.\\.|\\^|~)/.test(s) && s !== "HEAD" && s !== "staged" && s !== "uncommitted" && existsSync(resolve(process.cwd(), s))) {
      return _pipe(tools.diff({ scope: s, ...opt }));
    }
    return _pipe(tools.diff({ source: s, ...opt }));
  };
  globalThis.edit = (a, b) => {
    const extra = typeof b === "string" ? { verify: b } : (b && typeof b === "object" ? b : {});
    const payload = typeof a === "string" ? { input: a, ...extra } : (a && typeof a === "object" ? { ...a, ...extra } : extra);
    return _pipe(tools.edit(payload));
  };
  globalThis.write = (a, b, c) => {
    let payload;
    if (a && typeof a === "object" && !Array.isArray(a)) {
      payload = { ...a, ...(typeof b === "boolean" ? { overwrite: b } : (b && typeof b === "object" ? b : {})) };
    } else {
      const extra = typeof c === "boolean" ? { overwrite: c } : (c && typeof c === "object" ? c : {});
      payload = { path: String(a ?? ""), content: String(b ?? ""), ...extra };
    }
    return _pipe(tools.write(payload));
  };
  globalThis.lsp_validate = (a, b) => {
    const extra = b && typeof b === "object" ? b : {};
    const payload = a && typeof a === "object" && !Array.isArray(a)
      ? { ...a, ...extra }
      : Array.isArray(a)
        ? { paths: a.map(String), ...extra }
        : typeof a === "string"
          ? { paths: [a], ...extra }
          : extra;
    return _pipe(tools.lsp_validate(payload).catch(() => _rt("verify.lsp", payload)));
  };
  globalThis.jobs = (a, b) => {
    const extra = b && typeof b === "object" ? b : {};
    const payload = typeof a === "string"
      ? { id: a, ...extra }
      : Array.isArray(a)
        ? { ids: a.map(String), ...extra }
        : (a && typeof a === "object" ? { ...a, ...extra } : extra);
    return _pipe(tools.jobs(payload));
  };
  {
    const _shFn = (cmd, opts) => _pipe(typeof cmd === "string" ? tools.bash({ command: cmd, ...(opts && typeof opts === "object" ? opts : {}) }) : tools.bash(cmd && typeof cmd === "object" ? cmd : {}));
    _shFn.run = async (command, opts = {}) => await tools.bash({ command, ...opts });
    _shFn.jobs = async (opts = {}) => await tools.jobs(opts);
    globalThis.sh = _shFn;
  }
  globalThis.batch = (obj, opts) => {
    const settle = Boolean(opts && typeof opts === "object" && opts.settle === true);
    if (Array.isArray(obj)) {
      if (settle) {
        return _pipe(Promise.allSettled(obj.map((v) => Promise.resolve(v))).then((rs) =>
          rs.map((r) => r.status === "fulfilled" ? { ok: true, value: r.value } : { ok: false, error: _settleReason(r.reason) })));
      }
      return _pipe(Promise.all(obj));
    }
    if (obj && typeof obj === "object") {
      const entries = Object.entries(obj);
      if (settle) {
        return _pipe(Promise.allSettled(entries.map(([, v]) => Promise.resolve(v))).then((rs) => {
          const out = {};
          for (let i = 0; i < entries.length; i++) {
            const r = rs[i];
            out[entries[i][0]] = r.status === "fulfilled" ? { ok: true, value: r.value } : { ok: false, error: _settleReason(r.reason) };
          }
          return out;
        }));
      }
      return _pipe(Promise.all(entries.map(([, v]) => Promise.resolve(v))).then(vals => { const out = {}; for (let i = 0; i < entries.length; i++) out[entries[i][0]] = vals[i]; return out; }));
    }
    return _pipe(Promise.resolve(obj));
  };
}
`;
}

export function writeNodeBridgeClient(dir: string): string {
  const clientPath = join(dir, `cm-client-${randomUUID().slice(0, 12)}.mjs`);
  writeFileSync(clientPath, buildNodeBridgeClientSource(), { encoding: "utf8", mode: 0o600 });
  return clientPath;
}

/** Generate Python 3 bridge package (jeito.py + sitecustomize.py exposing builtins.jeito and import jeito). */
function buildPythonJeitoModuleSource(): string {
  return `# Auto-generated Python 3 ambient bridge module for jeito codemode.
import atexit
import json
import os
import re
import socket
import sys
import time
import types
import uuid
_SOCK = os.environ.get("JEITO_RT_SOCK", "")
_TOKEN = os.environ.get("JEITO_RT_TOKEN", "")
_DATA_PATH = os.environ.get("JEITO_DATA_PATH", "")
_STORE_PATH = os.environ.get("JEITO_STORE_PATH", "")
_NB_IN_PATH = os.environ.get("JEITO_NB_IN_PATH", "")
_NB_OUT_PATH = os.environ.get("JEITO_NB_OUT_PATH", "")
_NB_MAX_BYTES = 8 * 1024 * 1024
_NB_SECRET_RE = re.compile(r"(?:token|secret|password|apikey|api_key|auth|cookie|credential)", re.IGNORECASE)
_NB_DENYLIST = {
    "jeito", "data", "nb", "tools", "tool", "bridge", "read", "grep", "refs", "find", "ls", "diff", "sh", "jobs",
    "edit", "write", "lsp_validate", "last",
    "docs_search", "store", "load", "spill", "frames", "refactor", "git", "world", "tx", "probe", "verify",
    "ego", "visual", "delta", "sessions", "intent", "s1", "fs", "gh", "lib", "lab", "os", "sys", "json", "re", "time", "uuid", "math",
}


class _NbDict(dict):
    def __getattr__(self, key):
        if key in self:
            return self[key]
        raise AttributeError(key)
    def __setattr__(self, key, value):
        self[key] = value


nb = _NbDict()
_NB_INITIAL = {}
if _NB_IN_PATH and os.path.exists(_NB_IN_PATH):
    try:
        with open(_NB_IN_PATH, "r", encoding="utf-8") as _nbf:
            _manifest = json.load(_nbf)
        if isinstance(_manifest, dict):
            for _k, _entry in _manifest.items():
                if not isinstance(_entry, dict):
                    continue
                if _entry.get("kind") == "inline":
                    nb[_k] = _entry.get("value")
                    _NB_INITIAL[_k] = _entry.get("value")
                elif _entry.get("kind") == "sidecar" and isinstance(_entry.get("path"), str) and os.path.exists(_entry["path"]):
                    try:
                        with open(_entry["path"], "r", encoding="utf-8") as _sf:
                            _val = json.load(_sf)
                        nb[_k] = _val
                        _NB_INITIAL[_k] = _val
                    except Exception:
                        pass
    except Exception:
        pass


def _nb_try_json(v):
    if v is None or isinstance(v, (bool, int, float, str, list, dict)):
        try:
            s = json.dumps(v)
            if len(s.encode("utf-8")) > _NB_MAX_BYTES:
                return False, None
            return True, json.loads(s)
        except Exception:
            return False, None
    return False, None


def _flush_nb():
    if not _NB_OUT_PATH:
        return
    merged = {}
    main_mod = sys.modules.get("__main__")
    if main_mod is not None:
        for k, v in list(getattr(main_mod, "__dict__", {}).items()):
            if not isinstance(k, str) or k.startswith("_") or k in _NB_DENYLIST or _NB_SECRET_RE.search(k):
                continue
            if isinstance(v, (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, type)):
                continue
            if k in _NB_INITIAL and v == _NB_INITIAL[k]:
                continue
            ok, parsed = _nb_try_json(v)
            if ok:
                merged[k] = parsed
    for k, v in list(nb.items()):
        if not isinstance(k, str) or k.startswith("_") or k in _NB_DENYLIST or _NB_SECRET_RE.search(k):
            continue
        if k in _NB_INITIAL and v == _NB_INITIAL[k] and k not in merged:
            continue
        ok, parsed = _nb_try_json(v)
        if ok:
            merged[k] = parsed
    if not merged:
        return
    try:
        parent = os.path.dirname(_NB_OUT_PATH)
        if parent:
            os.makedirs(parent, mode=0o700, exist_ok=True)
        with open(_NB_OUT_PATH, "w", encoding="utf-8") as _outf:
            json.dump(merged, _outf)
        os.chmod(_NB_OUT_PATH, 0o600)
    except Exception:
        pass


atexit.register(_flush_nb)

data = {}
if _DATA_PATH and os.path.exists(_DATA_PATH):
    try:
        with open(_DATA_PATH, "r", encoding="utf-8") as _f:
            _parsed = json.load(_f)
            if isinstance(_parsed, dict):
                data = _parsed
    except Exception:
        data = {}


def _rpc(kind, op, args=None):
    if not _SOCK or not _TOKEN:
        raise RuntimeError(f"jeito.{kind}('{op}') requires the Unix-socket bridge (JEITO_RT_SOCK unavailable)")
    req_id = "py-" + uuid.uuid4().hex[:10]
    payload = json.dumps({"id": req_id, "token": _TOKEN, "kind": kind, "op": op, "args": args}) + "\\n"
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.connect(_SOCK)
        s.sendall(payload.encode("utf-8"))
        buf = b""
        while b"\\n" not in buf:
            chunk = s.recv(65536)
            if not chunk:
                break
            buf += chunk
        line = buf.split(b"\\n", 1)[0].decode("utf-8").strip()
        if not line:
            raise RuntimeError("Empty response from jeito codemode bridge")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(resp.get("error") or "Codemode bridge error")
        return resp.get("value")
    finally:
        s.close()



_READ_HDR_RE = re.compile(r"^\\[[^\\]]+\\]$")
_READ_LINE_RE = re.compile(r"^(\\d+):(.*)$")


def _derive_raw(obj):
    if not isinstance(obj, dict) or not isinstance(obj.get("text"), str):
        return None
    if obj.get("raw") is True:
        return obj["text"]
    lines = obj["text"].split("\\n")
    out = []
    saw = False
    for idx, line in enumerate(lines):
        if idx == 0 and _READ_HDR_RE.match(line):
            continue
        m = _READ_LINE_RE.match(line)
        if m:
            saw = True
            out.append(m.group(2))
    return "\\n".join(out) if saw else None


def _attach_raw(obj):
    if not isinstance(obj, dict):
        return obj
    if isinstance(obj.get("files"), list):
        for item in obj["files"]:
            _attach_raw(item)
        return obj
    if obj.get("ok") is False or obj.get("status") == "error":
        return obj
    if obj.get("status") == "omitted" or obj.get("summarized"):
        return obj
    if "rawText" in obj and obj["rawText"] is not None:
        return obj
    derived = _derive_raw(obj)
    if derived is not None:
        obj["rawText"] = derived
    return obj


def _call_tool(name, args):
    res = _rpc("tool", str(name), args)
    if str(name) == "read":
        return _attach_raw(res)
    return res


def tools(name, **kwargs):
    return _call_tool(name, kwargs)


def tool(name, args=None):
    return _call_tool(name, args if args is not None else {})


def bridge(op, args=None):
    return _rpc("bridge", str(op), args if args is not None else {})


def _read_store_file():
    if not _STORE_PATH or not os.path.exists(_STORE_PATH):
        return {}
    try:
        with open(_STORE_PATH, "r", encoding="utf-8") as f:
            obj = json.load(f)
            return obj if isinstance(obj, dict) else {}
    except Exception:
        return {}


def _with_store_lock(fn):
    if not _STORE_PATH:
        return fn()
    lock_path = _STORE_PATH + ".lock"
    parent = os.path.dirname(_STORE_PATH)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    deadline = time.time() + 3.0
    fd = None
    while fd is None:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(lock_path) > 5.0:
                    try:
                        os.unlink(lock_path)
                    except OSError:
                        pass
                    continue
            except OSError:
                continue
            if time.time() >= deadline:
                raise TimeoutError(f"Timed out acquiring codemode lockfile {lock_path}")
            time.sleep(0.002)
    try:
        return fn()
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.unlink(lock_path)
        except OSError:
            pass


def _write_store_file(obj):
    if not _STORE_PATH:
        return
    parent = os.path.dirname(_STORE_PATH)
    if parent:
        os.makedirs(parent, mode=0o700, exist_ok=True)
    tmp = os.path.join(parent or "/tmp", ".cm-store-" + uuid.uuid4().hex[:8] + ".tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, _STORE_PATH)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def store(key, value):
    if _SOCK and _TOKEN:
        _rpc("store", "set", {"key": str(key), "value": value})
        return None
    def _mutate():
        obj = _read_store_file()
        if value is None:
            obj.pop(str(key), None)
        else:
            obj[str(key)] = value
        _write_store_file(obj)
    _with_store_lock(_mutate)
    return None


def load(key, default=None):
    if _SOCK and _TOKEN:
        val = _rpc("store", "get", {"key": str(key)})
        return default if val is None else val
    obj = _read_store_file()
    return obj.get(str(key), default)


def _merge_opts(opts, kwargs):
    merged = dict(opts) if isinstance(opts, dict) else {}
    merged.update(kwargs)
    return merged


def read(path, opts=None, **kwargs):
    extra = _merge_opts(opts, kwargs)
    if isinstance(path, dict):
        return _call_tool("read", {**path, **extra})
    if isinstance(path, (list, tuple)):
        return _call_tool("read", {"paths": [str(p) for p in path], **extra})
    return _call_tool("read", {"path": str(path), **extra})


def grep(pattern, opts=None, **kwargs):
    extra = _merge_opts(opts if isinstance(opts, dict) else None, kwargs)
    if isinstance(opts, str):
        extra.setdefault("paths", [opts])
    elif isinstance(opts, (list, tuple)):
        extra.setdefault("paths", [str(p) for p in opts])
    if isinstance(pattern, dict):
        payload = {**pattern, **extra}
    else:
        payload = {"pattern": str(pattern), **extra}
    return _rpc("tool", "grep", payload)


def refs(target, opts=None, **kwargs):
    extra = _merge_opts(opts, kwargs)
    if isinstance(target, dict):
        payload = {**target, **extra}
    else:
        payload = {"target": str(target), **extra}
    return _rpc("tool", "refs", payload)


def find(pattern, opts=None, **kwargs):
    extra = _merge_opts(opts if isinstance(opts, dict) else None, kwargs)
    if isinstance(opts, str):
        extra.setdefault("scope", opts)
    if isinstance(pattern, dict):
        payload = {**pattern, **extra}
    elif isinstance(pattern, (list, tuple)):
        payload = {"patterns": [str(p) for p in pattern], **extra}
    else:
        payload = {"pattern": str(pattern), **extra}
    return _rpc("tool", "find", payload)


def ls(path=None, opts=None, **kwargs):
    extra = _merge_opts(opts, kwargs)
    if isinstance(path, dict):
        args = {**path, **extra}
    else:
        args = dict(extra)
        if path is not None:
            args["path"] = str(path)
    return _rpc("tool", "ls", args)


_DIFF_VIEWS = {"summary", "patch", "structure", "impact", "review", "seams", "behavior"}


def diff(source=None, scope_or_opts=None, **kwargs):
    args = dict(kwargs)
    if isinstance(scope_or_opts, str):
        args["scope"] = scope_or_opts
    elif isinstance(scope_or_opts, dict):
        args.update(scope_or_opts)
    if isinstance(source, dict):
        args = {**source, **args}
    elif source is not None:
        s = str(source).strip()
        if s in _DIFF_VIEWS:
            args["view"] = s
        elif s not in ("HEAD", "staged", "uncommitted") and not any(tok in s for tok in ("..", "^", "~")) and os.path.exists(s):
            args["scope"] = s
        else:
            args["source"] = s
    return _rpc("tool", "diff", args)


def edit(input_or_obj, verify=None, **kwargs):
    extra = dict(kwargs)
    if isinstance(verify, str):
        extra["verify"] = verify
    elif isinstance(verify, dict):
        extra.update(verify)
    if isinstance(input_or_obj, dict):
        payload = {**input_or_obj, **extra}
    else:
        payload = {"input": str(input_or_obj), **extra}
    return _rpc("tool", "edit", payload)


def write(path_or_obj, content=None, overwrite=None, **kwargs):
    extra = dict(kwargs)
    if isinstance(path_or_obj, dict):
        if isinstance(content, bool):
            extra["overwrite"] = content
        elif isinstance(content, dict):
            extra.update(content)
        payload = {**path_or_obj, **extra}
    else:
        if isinstance(overwrite, bool):
            extra["overwrite"] = overwrite
        elif isinstance(overwrite, dict):
            extra.update(overwrite)
        payload = {"path": str(path_or_obj), "content": str(content if content is not None else ""), **extra}
    return _rpc("tool", "write", payload)


def lsp_validate(paths_or_obj=None, **kwargs):
    if isinstance(paths_or_obj, dict):
        payload = {**paths_or_obj, **kwargs}
    elif isinstance(paths_or_obj, (list, tuple)):
        payload = {"paths": [str(p) for p in paths_or_obj], **kwargs}
    elif isinstance(paths_or_obj, str):
        payload = {"paths": [paths_or_obj], **kwargs}
    else:
        payload = dict(kwargs)
    try:
        return _rpc("tool", "lsp_validate", payload)
    except Exception:
        return _rpc("bridge", "verify.lsp", payload)


def jobs(id_or_opts=None, **kwargs):
    if isinstance(id_or_opts, str):
        payload = {"id": id_or_opts, **kwargs}
    elif isinstance(id_or_opts, (list, tuple)):
        payload = {"ids": [str(x) for x in id_or_opts], **kwargs}
    elif isinstance(id_or_opts, dict):
        payload = {**id_or_opts, **kwargs}
    else:
        payload = dict(kwargs)
    return _rpc("tool", "jobs", payload)


class _ShFn:
    def __call__(self, command, **kwargs):
        return _rpc("tool", "bash", {"command": str(command), **kwargs})
    def run(self, command, **kwargs):
        return _rpc("tool", "bash", {"command": str(command), **kwargs})
    def jobs(self, id_or_opts=None, **kwargs):
        return jobs(id_or_opts, **kwargs)


sh = _ShFn()


def docs_search(query, scope_or_opts=None, **kwargs):
    extra = dict(kwargs)
    if isinstance(scope_or_opts, str):
        extra["scope"] = scope_or_opts
    elif isinstance(scope_or_opts, dict):
        extra.update(scope_or_opts)
    args = {**query, **extra} if isinstance(query, dict) else {"query": str(query), **extra}
    try:
        return _rpc("tool", "docs_search", args)
    except Exception as err:
        try:
            return _rpc("bridge", "nav.docs_search", args)
        except Exception:
            raise err
def spill_put(value, label=None):
    return _rpc("bridge", "spill.put", {"value": value, "label": label})


def spill_get(ev_id, path=None):
    r = _rpc("bridge", "spill.get", {"id": str(ev_id), "path": path})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "spill.get failed")
    return r.get("value") if isinstance(r, dict) else r


def spill_slice(ev_id, start_line=1, end_line=80):
    r = _rpc("bridge", "spill.slice", {"id": str(ev_id), "startLine": start_line, "endLine": end_line})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "spill.slice failed")
    return r


def spill_search(ev_id_or_pattern, pattern=None, **opts):
    if pattern is None or isinstance(pattern, dict):
        merged = dict(pattern) if isinstance(pattern, dict) else {}
        merged.update(opts)
        r = _rpc("bridge", "frames.search", {"pattern": str(ev_id_or_pattern), "opts": merged})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "frames.search failed")
        return r
    r = _rpc("bridge", "spill.search", {"id": str(ev_id_or_pattern), "pattern": str(pattern), "opts": opts})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "spill.search failed")
    return r


def spill_list():
    return _rpc("bridge", "spill.list", {})


def fs_read_json(path):
    r = _rpc("bridge", "fs.readJson", {"path": str(path)})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "fs.readJson failed")
    return r.get("value") if isinstance(r, dict) else r


def spill_bundle(header_or_handles, handles=None, **opts):
    if isinstance(header_or_handles, (list, tuple)):
        payload = {"handles": [str(h) for h in header_or_handles], "opts": opts}
    else:
        payload = {"header": str(header_or_handles or ""), "handles": [str(h) for h in (handles or [])], "opts": opts}
    r = _rpc("bridge", "spill.bundle", payload)
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "spill.bundle failed")
    return r.get("text") if isinstance(r, dict) and isinstance(r.get("text"), str) else r


def spill_diff(id_a, id_b, **opts):
    r = _rpc("bridge", "spill.diff", {"idA": str(id_a), "idB": str(id_b), "opts": opts})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "spill.diff failed")
    return r


def frames_pipe(selector, dest_path, **opts):
    r = _rpc("bridge", "frames.pipe", {"selector": selector, "destPath": str(dest_path), **opts})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "frames.pipe failed")
    return r

def frames_pin(summary, **opts):
    r = _rpc("bridge", "frames.pin", {"summary": str(summary), "opts": opts})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "frames.pin failed")
    return r

def frames_pins(**opts):
    r = _rpc("bridge", "frames.pins", {"opts": opts})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "frames.pins failed")
    return r

def _get_classifier_model(opts=None):
    opts = opts or {}
    if opts.get("provider") or opts.get("model"):
        m = _rpc("models", "getModelOfType", {
            "type": "classifier",
            "provider": opts.get("provider", "openrouter"),
            "id": opts.get("model", "liquid/d1.2"),
        })
        if not m:
            raise RuntimeError("s1.* classifier model not found")
        return m
    avail = _rpc("models", "getAvailableOfType", {"type": "classifier"}) or []
    if not avail:
        raise RuntimeError("s1.* requires a configured classifier model (e.g. openrouter/liquid/d1.2).")
    for item in avail:
        if isinstance(item, dict) and item.get("provider") == "openrouter" and item.get("id") == "liquid/d1.2":
            return item
    return avail[0]


_RECOVERABLE_S1_RE = re.compile(
    r"\\b402\\b|insufficient\\s+credits?|payment\\s+required|requires\\s+a\\s+configured\\s+classifier|"
    r"classifier\\s+model\\s+not\\s+found|unknown\\s+classifier\\s+model|modelRegistry\\s+unavailable|"
    r"models\\.classify\\s+is\\s+unavailable|s1\\s+classify\\s+failed|quota|rate[\\s_-]?limit|\\b429\\b|"
    r"\\b50[0234]\\b|timed?\\s*out|timeout|fetch\\s+failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|"
    r"unauthorized|\\b401\\b|api\\s+key|no\\s+auth",
    re.IGNORECASE,
)


def _is_recoverable_s1_error(exc):
    return bool(_RECOVERABLE_S1_RE.search(str(exc or "")))


def _s1_local_fallback(op, payload):
    r = _rpc("bridge", "s1.localFallback", {"op": op, **payload})
    if op in ("filter", "rank") and isinstance(r, dict):
        return r.get("items") or []
    return r


def s1_bool(state, instructions, **opts):
    try:
        m = _get_classifier_model(opts)
        is_str = isinstance(state, str)
        st = {"text": state} if is_str else (state if isinstance(state, dict) else {"value": state})
        inst = f"Strictly evaluate \`text\`: {instructions}" if is_str else str(instructions)
        crit = opts.get("criteria") or {
            "true": "Yes, satisfies the condition",
            "false": "No, does not satisfy the condition",
        }
        res = _rpc("models", "classify", {
            "model": m,
            "context": {"state": st, "questions": {"q": {"type": "bool", "instructions": inst, "criteria": crit}}},
            "options": {"timeoutMs": opts.get("timeoutMs", 10000), "maxRetries": 0},
            "s1Op": "s1.bool",
        })
        if res.get("stopReason") != "stop":
            raise RuntimeError(res.get("errorMessage") or f"s1 classify failed: {res.get('stopReason')}")
        ans = (res.get("answers") or {}).get("q") or {}
        prob = float(ans.get("probability", ans.get("noul", 0.0)))
        return {"answer": ans.get("answer") if isinstance(ans.get("answer"), bool) else prob >= 0.5, "probability": prob}
    except Exception as exc:
        if opts.get("strict") is True or opts.get("fallback") is False or not _is_recoverable_s1_error(exc):
            raise
        return _s1_local_fallback("bool", {"state": state, "instructions": instructions, "opts": opts})


def s1_choice(state, instructions, criteria, **opts):
    try:
        m = _get_classifier_model(opts)
        st = {"text": state} if isinstance(state, str) else (state if isinstance(state, dict) else {"value": state})
        res = _rpc("models", "classify", {
            "model": m,
            "context": {"state": st, "questions": {"q": {"type": "choice", "instructions": str(instructions), "criteria": criteria}}},
            "options": {"timeoutMs": opts.get("timeoutMs", 10000), "maxRetries": 0},
            "s1Op": "s1.choice",
        })
        if res.get("stopReason") != "stop":
            raise RuntimeError(res.get("errorMessage") or f"s1 classify failed: {res.get('stopReason')}")
        ans = (res.get("answers") or {}).get("q") or {}
        return {"choice": ans.get("choice"), "scores": ans.get("scores") or ans.get("probabilities") or {}}
    except Exception as exc:
        if opts.get("strict") is True or opts.get("fallback") is False or not _is_recoverable_s1_error(exc):
            raise
        return _s1_local_fallback("choice", {"state": state, "instructions": instructions, "criteria": criteria, "opts": opts})


def s1_score(state, instructions, criteria=None, **opts):
    try:
        m = _get_classifier_model(opts)
        st = {"text": state} if isinstance(state, str) else (state if isinstance(state, dict) else {"value": state})
        q = {"type": "score", "instructions": str(instructions)}
        if criteria is not None:
            q["criteria"] = criteria
        res = _rpc("models", "classify", {
            "model": m,
            "context": {"state": st, "questions": {"q": q}},
            "options": {"timeoutMs": opts.get("timeoutMs", 10000), "maxRetries": 0},
            "s1Op": "s1.score",
        })
        if res.get("stopReason") != "stop":
            raise RuntimeError(res.get("errorMessage") or f"s1 classify failed: {res.get('stopReason')}")
        ans = (res.get("answers") or {}).get("q") or {}
        return {"score": float(ans.get("score", 0.0))}
    except Exception as exc:
        if opts.get("strict") is True or opts.get("fallback") is False or not _is_recoverable_s1_error(exc):
            raise
        return _s1_local_fallback("score", {"state": state, "instructions": instructions, "criteria": criteria, "opts": opts})


def s1_filter(items, instructions, **opts):
    seq = list(items or [])
    if not seq:
        return []
    try:
        th = float(opts.get("threshold", 0.5))
        bs = max(1, min(24, int(opts.get("batchSize", 24))))
        m = _get_classifier_model(opts)
        scored = []
        for off in range(0, len(seq), bs):
            chunk = seq[off:off + bs]
            st = {f"item_{i}": (it if isinstance(it, str) else json.dumps(it)) for i, it in enumerate(chunk)}
            qs = {
                f"q_{i}": {
                    "type": "bool",
                    "instructions": f"Evaluate \`item_{i}\`: {instructions}",
                    "criteria": opts.get("criteria") or {
                        "true": f"\`item_{i}\` clearly matches",
                        "false": f"\`item_{i}\` does NOT match or is unrelated",
                    },
                }
                for i in range(len(chunk))
            }
            res = _rpc("models", "classify", {
                "model": m,
                "context": {"state": st, "questions": qs},
                "options": {"timeoutMs": opts.get("timeoutMs", 15000), "maxRetries": 0},
                "s1Op": "s1.filter",
            })
            if res.get("stopReason") != "stop":
                raise RuntimeError(res.get("errorMessage") or f"s1 classify failed: {res.get('stopReason')}")
            answers = res.get("answers") or {}
            for i, it in enumerate(chunk):
                a = answers.get(f"q_{i}") or {}
                p = float(a.get("probability", a.get("noul", 0.0)))
                scored.append((p, it))
        scored = [x for x in scored if x[0] >= th]
        scored.sort(key=lambda x: -x[0])
        return [x[1] for x in scored]
    except Exception as exc:
        if opts.get("strict") is True or opts.get("fallback") is False or not _is_recoverable_s1_error(exc):
            raise
        return _s1_local_fallback("filter", {"items": seq, "instructions": instructions, "opts": opts})


def s1_rank(items, rubric, top_k_or_opts=None, **opts):
    if isinstance(top_k_or_opts, (int, float)) and not isinstance(top_k_or_opts, bool):
        opts = {"topK": int(top_k_or_opts), **opts}
    elif isinstance(top_k_or_opts, dict):
        opts = {**top_k_or_opts, **opts}
    seq = list(items or [])
    if not seq:
        return []
    try:
        bs = max(1, min(24, int(opts.get("batchSize", 24))))
        criteria = opts.get("criteria")
        use_scale = isinstance(criteria, list) and len(criteria) >= 2
        m = _get_classifier_model(opts)
        scored = []
        for off in range(0, len(seq), bs):
            chunk = seq[off:off + bs]
            st = {f"item_{i}": (it if isinstance(it, str) else json.dumps(it)) for i, it in enumerate(chunk)}
            qs = {}
            for i in range(len(chunk)):
                if use_scale:
                    qs[f"q_{i}"] = {"type": "score", "instructions": f"Evaluate \`item_{i}\`: {rubric}", "criteria": [str(c) for c in criteria]}
                else:
                    qs[f"q_{i}"] = {
                        "type": "bool",
                        "instructions": f"Evaluate \`item_{i}\`: {rubric}",
                        "criteria": criteria if isinstance(criteria, dict) else {
                            "true": f"\`item_{i}\` strongly and specifically matches: {rubric}",
                            "false": f"\`item_{i}\` does NOT match or is unrelated",
                        },
                    }
            res = _rpc("models", "classify", {
                "model": m,
                "context": {"state": st, "questions": qs},
                "options": {"timeoutMs": opts.get("timeoutMs", 15000), "maxRetries": 0},
                "s1Op": "s1.rank",
            })
            if res.get("stopReason") != "stop":
                raise RuntimeError(res.get("errorMessage") or f"s1 classify failed: {res.get('stopReason')}")
            answers = res.get("answers") or {}
            for i, it in enumerate(chunk):
                a = answers.get(f"q_{i}") or {}
                sc = float(a.get("score", a.get("probability", a.get("noul", 0.0))) if use_scale else a.get("probability", a.get("noul", a.get("score", 0.0))))
                scored.append({"item": it, "score": sc, "index": off + i})
        scored.sort(key=lambda x: (-x["score"], x["index"]))
        top_k = opts.get("topK") or opts.get("top_k")
        return scored[:int(top_k)] if top_k and int(top_k) > 0 else scored
    except Exception as exc:
        if opts.get("strict") is True or opts.get("fallback") is False or not _is_recoverable_s1_error(exc):
            raise
        return _s1_local_fallback("rank", {"items": seq, "rubric": rubric, "opts": opts})

def text(value):
    print(value if isinstance(value, str) else json.dumps(value, indent=2))


def image(block):
    return _rpc("emit", "image", block)


def probe_diff(target, **opts):
    payload = {"target": str(target), **opts} if isinstance(target, str) else {**(target or {}), **opts}
    return _rpc("bridge", "probe.diff", payload)


def probe_xray(target_or_opts=None, args_or_opts=None, opts=None, **kwargs):
    extra = {**(opts if isinstance(opts, dict) else {}), **kwargs}
    if isinstance(target_or_opts, str):
        known = {"file", "line", "at", "runCmd", "cmd", "target", "args", "capture", "do", "cwd", "timeoutMs", "env", "cases", "compareWith", "labelA", "labelB"}
        if isinstance(args_or_opts, list):
            payload = {"target": target_or_opts, "args": args_or_opts, **extra}
        elif isinstance(args_or_opts, dict):
            if isinstance(args_or_opts.get("cases"), dict):
                payload = {"target": target_or_opts, **args_or_opts, **extra}
            elif not any(k in known for k in args_or_opts) and len(args_or_opts) >= 2 and all(isinstance(v, list) for v in args_or_opts.values()):
                payload = {"target": target_or_opts, "cases": args_or_opts, **extra}
            elif any(k in known for k in args_or_opts):
                payload = {"target": target_or_opts, **args_or_opts, **extra}
            else:
                payload = {"target": target_or_opts, "args": [args_or_opts], **extra}
        elif args_or_opts is not None:
            payload = {"target": target_or_opts, "args": [args_or_opts], **extra}
        else:
            payload = {"target": target_or_opts, "args": [], **extra}
    elif isinstance(target_or_opts, dict):
        payload = {**target_or_opts, **extra}
    else:
        payload = extra
    return _rpc("bridge", "probe.xray", payload)


def probe_why(input_or_opts=None, opts=None, **kwargs):
    extra = {**(opts if isinstance(opts, dict) else {}), **kwargs}
    if isinstance(input_or_opts, str):
        payload = {"cmd": input_or_opts, **extra}
    elif isinstance(input_or_opts, dict):
        payload = {**input_or_opts, **extra}
    else:
        payload = extra
    return _rpc("bridge", "probe.why", payload)


def verify_diff_semantics(path_or_target=None, **opts):
    payload = dict(opts)
    if isinstance(path_or_target, str) and path_or_target:
        payload["target"] = path_or_target
        payload["path"] = path_or_target
    return _rpc("bridge", "verify.diffSemantics", payload)


def _ego_fwd_image(res):
    if isinstance(res, dict):
        img = res.get("image")
        if isinstance(img, dict) and img.get("type") == "image" and isinstance(img.get("data"), str):
            try:
                image(img)
                copied = dict(res)
                img_path = res.get("pngPath") or res.get("stripPath") or res.get("compositePath") or res.get("screenshotPath")
                copied["image"] = {
                    "forwarded": True,
                    "mimeType": img.get("mimeType"),
                    **({"path": img_path} if img_path else {}),
                }
                return copied
            except Exception:
                pass
    return res


def ego_run(code, **opts):
    return _ego_fwd_image(_rpc("bridge", "ego.run", {"code": str(code), **opts}))


def ego_xray(**opts):
    return _ego_fwd_image(_rpc("bridge", "ego.xray", opts))


def ego_capture_strip(opts=None, **kwargs):
    payload = {**(opts or {}), **kwargs} if isinstance(opts, dict) else dict(kwargs)
    return _ego_fwd_image(_rpc("bridge", "ego.captureStrip", payload))


def ego_visual_diff(opts=None, **kwargs):
    payload = {**(opts or {}), **kwargs} if isinstance(opts, dict) else dict(kwargs)
    return _ego_fwd_image(_rpc("bridge", "ego.visualDiff", payload))

def ego_compare(spec=None, **kwargs):
    payload = {**(spec or {}), **kwargs} if isinstance(spec, dict) else dict(kwargs)
    return _ego_fwd_image(_rpc("bridge", "ego.compare", payload))


def visual_compare(spec=None, **kwargs):
    payload = {**(spec or {}), **kwargs} if isinstance(spec, dict) else dict(kwargs)
    return _ego_fwd_image(_rpc("bridge", "visual.compare", payload))



def ego_snapshot(opts=None, **kwargs):
    payload = {**(opts or {}), **kwargs} if isinstance(opts, dict) else dict(kwargs)
    return _rpc("bridge", "ego.snapshot", payload)


def ego_act(ref_or_opts, action=None, **opts):
    if isinstance(ref_or_opts, dict):
        payload = dict(ref_or_opts, **opts)
    else:
        payload = {"ref": str(ref_or_opts), "action": action, **opts}
    return _ego_fwd_image(_rpc("bridge", "ego.act", payload))


def ego_inspect(opts=None, **kwargs):
    if isinstance(opts, str):
        payload = {"url": opts, **kwargs}
    elif isinstance(opts, dict):
        payload = {**opts, **kwargs}
    else:
        payload = dict(kwargs)
    return _rpc("bridge", "ego.inspect", payload)


def ego_act_sequence(steps, opts=None, **kwargs):
    extra = {**(opts if isinstance(opts, dict) else {}), **kwargs}
    if isinstance(steps, dict):
        payload = {**steps, **extra}
    else:
        payload = {"steps": list(steps or []), **extra}
    return _rpc("bridge", "ego.actSequence", payload)


def ego_baseline_lock(url_or_opts=None, opts=None, **kwargs):
    if isinstance(url_or_opts, str):
        payload = {"url": url_or_opts, **(opts if isinstance(opts, dict) else {}), **kwargs}
    elif isinstance(url_or_opts, dict):
        payload = {**url_or_opts, **(opts if isinstance(opts, dict) else {}), **kwargs}
    else:
        payload = {**(opts if isinstance(opts, dict) else {}), **kwargs}
    return _ego_fwd_image(_rpc("bridge", "ego.baselineLock", payload))


def ego_lock_baseline(url_or_opts=None, opts=None, **kwargs):
    if isinstance(url_or_opts, str):
        payload = {"url": url_or_opts, **(opts if isinstance(opts, dict) else {}), **kwargs}
    elif isinstance(url_or_opts, dict):
        payload = {**url_or_opts, **(opts if isinstance(opts, dict) else {}), **kwargs}
    else:
        payload = {**(opts if isinstance(opts, dict) else {}), **kwargs}
    return _ego_fwd_image(_rpc("bridge", "ego.lockBaseline", payload))
def probe_test(code_or_opts, **opts):
    payload = dict(code_or_opts, **opts) if isinstance(code_or_opts, dict) else {"code": str(code_or_opts), **opts}
    return _rpc("bridge", "probe.test", payload)


def probe_edit(probe_id, patch, run_opts=None, **kwargs):
    payload = {"id": str(probe_id), "patch": patch}
    if run_opts is not None:
        payload["runOpts"] = run_opts
    elif kwargs:
        payload["runOpts"] = kwargs
    return _rpc("bridge", "probe.edit", payload)


def probe_promote(probe_id_or_dest, dest_path=None, **opts):
    if dest_path is None:
        return _rpc("bridge", "probe.promote", {"id": "last", "destPath": str(probe_id_or_dest), **opts})
    return _rpc("bridge", "probe.promote", {"id": str(probe_id_or_dest), "destPath": str(dest_path), **opts})
def probe_matrix(target, factors=None, **opts):
    if isinstance(target, dict) and factors is None:
        payload = dict(target, **opts)
    else:
        payload = {"target": str(target), "factors": factors or {}, **opts}
    return _rpc("bridge", "probe.matrix", payload)


class _SpillNs:
    def put(self, value, label=None):
        return spill_put(value, label)
    def get(self, ev_id, path=None):
        return spill_get(ev_id, path)
    def slice(self, ev_id, start_line=1, end_line=80):
        return spill_slice(ev_id, start_line, end_line)
    def search(self, ev_id, pattern=None, **opts):
        return spill_search(ev_id, pattern, **opts)
    def bundle(self, header_or_handles, handles=None, **opts):
        return spill_bundle(header_or_handles, handles, **opts)
    def diff(self, id_a, id_b, **opts):
        return spill_diff(id_a, id_b, **opts)
    def list(self):
        return spill_list()
    def pipe(self, selector, dest_path, **opts):
        return frames_pipe(selector, dest_path, **opts)


class _FramesNs:
    def get(self, frame_id, path=None):
        return spill_get(frame_id, path)
    def slice(self, frame_id, start_line=1, end_line=80):
        return spill_slice(frame_id, start_line, end_line)
    def search(self, frame_id, pattern=None, **opts):
        return spill_search(frame_id, pattern, **opts)
    def bundle(self, header_or_handles, handles=None, **opts):
        return spill_bundle(header_or_handles, handles, **opts)
    def diff(self, id_a, id_b, **opts):
        return spill_diff(id_a, id_b, **opts)
    def list(self):
        return spill_list()
    def pipe(self, selector, dest_path, **opts):
        return frames_pipe(selector, dest_path, **opts)
    def pin(self, summary, **opts):
        return frames_pin(summary, **opts)
    def pins(self, **opts):
        return frames_pins(**opts)
    def last(self, tool_name=None, path=None):
        payload = {}
        if tool_name is not None and str(tool_name).strip():
            payload["tool"] = str(tool_name).strip()
        if path is not None:
            payload["path"] = path
        r = _rpc("bridge", "frames.last", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "frames.last failed")
        return r.get("value") if isinstance(r, dict) else r

class _RefactorNs:
    def rename(self, path_or_opts, line=None, new_name=None, **opts):
        if isinstance(path_or_opts, dict):
            payload = dict(path_or_opts, **opts)
        else:
            payload = {"path": str(path_or_opts), "line": int(line or 0), "newName": str(new_name or ""), **opts}
        return _rpc("bridge", "refactor.renameSymbol", payload)
    def renameSymbol(self, path_or_opts, line=None, new_name=None, **opts):
        return self.rename(path_or_opts, line, new_name, **opts)
    def moveFile(self, from_or_opts, to=None, **opts):
        if isinstance(from_or_opts, dict):
            payload = dict(from_or_opts, **opts)
        else:
            payload = {"from": str(from_or_opts), "to": str(to or ""), **opts}
        return _rpc("bridge", "refactor.moveFile", payload)
    def move_file(self, from_or_opts, to=None, **opts):
        return self.moveFile(from_or_opts, to, **opts)
    def extract(self, from_or_opts, to=None, **opts):
        if isinstance(from_or_opts, dict):
            payload = dict(from_or_opts, **opts)
        else:
            payload = {"from": str(from_or_opts), "to": str(to or ""), **opts}
        return _rpc("bridge", "refactor.extract", payload)


class _GitNs:
    def status(self, scope=None, **opts):
        payload = {"action": "status", **opts}
        if isinstance(scope, dict):
            payload.update(scope)
        elif scope is not None:
            payload["scope"] = str(scope)
        r = _rpc("bridge", "git_query", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.status failed")
        return r
    def diff(self, opts=None, **kwargs):
        payload = {"action": "diff", **kwargs}
        if isinstance(opts, str):
            payload["path"] = opts
        elif isinstance(opts, dict):
            payload.update(opts)
        r = _rpc("bridge", "git_query", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.diff failed")
        return r
    def log(self, opts=None, **kwargs):
        payload = {"action": "log", **kwargs}
        if isinstance(opts, int):
            payload["limit"] = opts
        elif isinstance(opts, dict):
            payload.update(opts)
        r = _rpc("bridge", "git_query", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.log failed")
        return r
    def show(self, rev="HEAD", **opts):
        r = _rpc("bridge", "git_query", {"action": "show", "rev": str(rev), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.show failed")
        return r
    def blame(self, path, start_line=None, end_line=None, **opts):
        payload = {"action": "blame", "path": str(path), **opts}
        if start_line is not None:
            payload["startLine"] = start_line
        if end_line is not None:
            payload["endLine"] = end_line
        r = _rpc("bridge", "git_query", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.blame failed")
        return r
    def mergeBase(self, a="HEAD", b=None, **opts):
        payload = {"action": "mergebase", **opts}
        if isinstance(a, dict):
            payload.update(a)
        else:
            payload["a"] = a
            if b is not None:
                payload["b"] = b
        r = _rpc("bridge", "git_query", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.mergeBase failed")
        return r
    def merge_base(self, a="HEAD", b=None, **opts):
        return self.mergeBase(a, b, **opts)
    def rangeDiff(self, a, b=None, c=None, **opts):
        payload = {"action": "rangediff", **opts}
        if isinstance(a, dict):
            payload.update(a)
        else:
            payload["a"] = a
            if b is not None:
                payload["b"] = b
            if c is not None:
                payload["c"] = c
        r = _rpc("bridge", "git_query", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.rangeDiff failed")
        return r
    def range_diff(self, a, b=None, c=None, **opts):
        return self.rangeDiff(a, b, c, **opts)
    def stack(self):
        r = _rpc("bridge", "git_query", {"action": "stack"})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "git.stack failed")
        return r
    def resolveConflict(self, path_or_opts=None, **opts):
        if isinstance(path_or_opts, dict):
            payload = dict(path_or_opts, **opts)
        elif path_or_opts is not None:
            payload = {"path": str(path_or_opts), **opts}
        else:
            payload = dict(opts)
        return _rpc("bridge", "git.resolveConflict", payload)
    def resolve_conflict(self, path_or_opts=None, **opts):
        return self.resolveConflict(path_or_opts, **opts)

class _WorldNs:
    def fork(self, **opts):
        return _rpc("bridge", "world.fork", opts)
    def run(self, **opts):
        return _rpc("bridge", "world.run", opts)
    def cleanup(self, **opts):
        return _rpc("bridge", "world.cleanup", opts)
    def shootout(self, **opts):
        return _rpc("bridge", "world.shootout", opts)
    def probeTest(self, **opts):
        return _rpc("bridge", "world.probeTest", opts)
    def trim(self, **opts):
        return _rpc("bridge", "world.trim", opts)


class _TxNs:
    def fork(self, plans, **opts):
        preview = opts.pop("preview", None)
        discriminate = opts.pop("discriminate", None)
        if preview:
            return _ego_fwd_image(_rpc("bridge", "world.forkPreview", {"plans": plans, "preview": preview, **opts}))
        test_cmd = opts.pop("test", None) or opts.pop("testCmd", None)
        if test_cmd:
            out = _rpc("bridge", "world.shootout", {"plans": plans, "testCmd": str(test_cmd), **opts})
            if discriminate:
                disc = _rpc("bridge", "world.discriminate", {"plans": plans, "discriminate": discriminate, **opts})
                if isinstance(out, dict):
                    return {**out, "discrimination": disc}
            return out
        if discriminate:
            return _rpc("bridge", "world.discriminate", {"plans": plans, "discriminate": discriminate, **opts})
        return _rpc("bridge", "shadow.fork", {"plans": plans, **opts})
    def trim(self, opts=None, **kwargs):
        if isinstance(opts, str):
            payload = {"testCmd": opts, **kwargs}
        else:
            payload = {**(opts if isinstance(opts, dict) else {}), **kwargs}
        if "test" in payload and "testCmd" not in payload:
            payload["testCmd"] = payload.pop("test")
        return _rpc("bridge", "world.trim", payload)
    def shadow(self, plan, **opts):
        payload = dict(plan, **opts) if isinstance(plan, dict) else {"input": str(plan), "patch": str(plan), **opts}
        return _rpc("bridge", "shadow.simulate", payload)
    def commitShadow(self, shadow_id, **opts):
        return _rpc("bridge", "shadow.commit", {"shadowId": str(shadow_id), **opts})

class _ProbeNs:
    def __call__(self, spec, inputs, **opts):
        return _rpc("bridge", "probe.eval", {"spec": str(spec), "inputs": inputs, **opts})
    def test(self, code_or_opts, **opts):
        return probe_test(code_or_opts, **opts)
    def edit(self, probe_id, patch, run_opts=None, **kwargs):
        return probe_edit(probe_id, patch, run_opts, **kwargs)
    def promote(self, probe_id_or_dest, dest_path=None, **opts):
        return probe_promote(probe_id_or_dest, dest_path, **opts)
    def matrix(self, target, factors=None, **opts):
        return probe_matrix(target, factors, **opts)
    def diff(self, target, **opts):
        return probe_diff(target, **opts)
    def xray(self, target_or_opts=None, args_or_opts=None, opts=None, **kwargs):
        return probe_xray(target_or_opts, args_or_opts, opts, **kwargs)
    def why(self, input_or_opts=None, opts=None, **kwargs):
        return probe_why(input_or_opts, opts, **kwargs)
    def save(self, name, source, **opts):
        return _rpc("bridge", "probe.save", {"name": str(name), "source": str(source), **opts})
    def list(self):
        return _rpc("bridge", "probe.list", {})
    def remove(self, name):
        return _rpc("bridge", "probe.remove", {"name": str(name)})
    def runAll(self, **opts):
        return _rpc("bridge", "probe.runSaved", opts)


class _VerifyNs:
    def test(self, cmd_or_opts=None, **opts):
        payload = dict(cmd_or_opts, **opts) if isinstance(cmd_or_opts, dict) else ({**({"command": str(cmd_or_opts)} if cmd_or_opts else {}), **opts})
        return _rpc("bridge", "verify.test", payload)
    def race(self, cmd, **opts):
        base = dict(cmd) if isinstance(cmd, dict) else {}
        sched = {
            "actors": opts.get("actors", base.get("actors", 4)),
            "schedules": opts.get("schedules", base.get("schedules", 8)),
            "stallThresholdMs": opts.get("stallThresholdMs", base.get("stallThresholdMs", 100)),
        }
        if "actorTimeoutMs" in opts or "actorTimeoutMs" in base:
            sched["actorTimeoutMs"] = opts.get("actorTimeoutMs", base.get("actorTimeoutMs"))
        if isinstance(opts.get("schedule"), dict):
            sched.update(opts["schedule"])
        payload = dict(cmd, **opts) if isinstance(cmd, dict) else {"cmd": str(cmd), "command": str(cmd), **opts}
        payload["schedule"] = sched
        return _rpc("bridge", "verify.test", payload)
    def diffSemantics(self, path_or_target=None, **opts):
        return verify_diff_semantics(path_or_target, **opts)
    def diff_semantics(self, path_or_target=None, **opts):
        return verify_diff_semantics(path_or_target, **opts)
    def claims(self, claims, **opts):
        c = [claims] if isinstance(claims, str) else list(claims or [])
        return _rpc("bridge", "verify.claims", {"claims": c, **opts})
    def closeout(self, **opts):
        return _rpc("bridge", "verify.closeout", opts)


class _EgoNs:
    def run(self, code, **opts):
        return ego_run(code, **opts)
    def xray(self, **opts):
        return ego_xray(**opts)
    def captureStrip(self, opts=None, **kwargs):
        return ego_capture_strip(opts, **kwargs)
    def capture_strip(self, opts=None, **kwargs):
        return ego_capture_strip(opts, **kwargs)
    def visualDiff(self, opts=None, **kwargs):
        return ego_visual_diff(opts, **kwargs)
    def visual_diff(self, opts=None, **kwargs):
        return ego_visual_diff(opts, **kwargs)
    def compare(self, spec=None, **kwargs):
        return ego_compare(spec, **kwargs)
    def snapshot(self, opts=None, **kwargs):
        return ego_snapshot(opts, **kwargs)
    def act(self, ref_or_opts, action=None, **opts):
        return ego_act(ref_or_opts, action, **opts)
    def inspect(self, opts=None, **kwargs):
        return ego_inspect(opts, **kwargs)
    def actSequence(self, steps, opts=None, **kwargs):
        return ego_act_sequence(steps, opts, **kwargs)
    def act_sequence(self, steps, opts=None, **kwargs):
        return ego_act_sequence(steps, opts, **kwargs)
    def baselineLock(self, url_or_opts=None, opts=None, **kwargs):
        return ego_baseline_lock(url_or_opts, opts, **kwargs)
    def baseline_lock(self, url_or_opts=None, opts=None, **kwargs):
        return ego_baseline_lock(url_or_opts, opts, **kwargs)
    def lockBaseline(self, url_or_opts=None, opts=None, **kwargs):
        return ego_lock_baseline(url_or_opts, opts, **kwargs)
    def lock_baseline(self, url_or_opts=None, opts=None, **kwargs):
        return ego_lock_baseline(url_or_opts, opts, **kwargs)
    def state(self):
        return _rpc("bridge", "ego.state", {})
    def reset(self):
        return _rpc("bridge", "ego.reset", {})
    def available(self):
        return _rpc("bridge", "ego.available", {})
    def tab(self, name="main", space=None):
        return _EgoTab(str(name or "main").strip() or "main", space=space)
    def space(self, space_id_or_name=None):
        return _EgoSpace(space_id_or_name)
class _EgoSpace:
    def __init__(self, space=None):
        self.space = space
    def tab(self, name="main"):
        return _EgoTab(str(name or "main").strip() or "main", space=self.space)
    def run(self, code, **opts):
        if self.space is not None:
            opts = {"space": self.space, **opts}
        return ego_run(code, **opts)
class _EgoTab:
    def __init__(self, name, space=None):
        self.name = name
        self.space = space
    def goto(self, url, **opts):
        extra = {"space": self.space} if self.space is not None else {}
        return _ego_fwd_image(_rpc("bridge", "ego.tabGoto", {**extra, "tab": self.name, "url": str(url), **opts}))
    def snapshot(self, opts=None, **kwargs):
        payload = {**(opts if isinstance(opts, dict) else {}), **kwargs, "page": self.name}
        res = _rpc("bridge", "ego.snapshot", payload)
        return {**res, "tab": self.name} if isinstance(res, dict) else res
    def act(self, ref_or_opts, action=None, **opts):
        if isinstance(ref_or_opts, dict):
            payload = {**ref_or_opts, "page": self.name}
        else:
            payload = {"ref": str(ref_or_opts), "action": action, **opts, "page": self.name}
        res = _ego_fwd_image(_rpc("bridge", "ego.act", payload))
        return {**res, "tab": self.name} if isinstance(res, dict) else res
    def click_text(self, text, **opts):
        res = _ego_fwd_image(_rpc("bridge", "ego.tabClickText", {"tab": self.name, "text": str(text), **opts}))
        return {**res, "tab": self.name} if isinstance(res, dict) else res
    clickText = click_text
    def fill_react(self, selector, value, **opts):
        extra = {"space": self.space} if self.space is not None else {}
        res = _ego_fwd_image(_rpc("bridge", "ego.tabFillReact", {**extra, "tab": self.name, "selector": str(selector), "value": str(value), **opts}))
        return {**res, "tab": self.name} if isinstance(res, dict) else res
    fillReact = fill_react
    def eval(self, code, **opts):
        res = _ego_fwd_image(_rpc("bridge", "ego.tabEval", {"tab": self.name, "code": str(code), **opts}))
        return {**res, "tab": self.name} if isinstance(res, dict) else res
    def run(self, code, **opts):
        res = _ego_fwd_image(_rpc("bridge", "ego.run", {"code": str(code), **opts, "page": self.name}))
        return {**res, "tab": self.name} if isinstance(res, dict) else res
    def audit(self, opts=None, **kwargs):
        payload = {**(opts if isinstance(opts, dict) else {}), **kwargs, "tab": self.name}
        return _ego_fwd_image(_rpc("bridge", "ego.tabAudit", payload))
class _VisualNs:
    def compare(self, spec=None, **kwargs):
        return visual_compare(spec, **kwargs)
class _DeltaNs:
    def status(self, **opts):
        return _rpc("bridge", "delta.status", opts)
    def blame(self, path, **opts):
        return _rpc("bridge", "delta.blame", {"path": str(path), **opts})
    def notes(self, path, **opts):
        return _rpc("bridge", "delta.notes", {"path": str(path), **opts})
    def noteAdd(self, path, **opts):
        return _rpc("bridge", "delta.noteAdd", {"path": str(path), **opts})
    def note_add(self, path, **opts):
        return self.noteAdd(path, **opts)
    def why(self, path, **opts):
        return _rpc("bridge", "delta.why", {"path": str(path), **opts})
    def search(self, query="", **opts):
        return _rpc("bridge", "delta.search", {"query": str(query), **opts})
    def show(self, thread, **opts):
        return _rpc("bridge", "delta.show", {"thread": thread, **opts})
    def tree(self, thread=None, **opts):
        payload = dict(opts)
        if thread is not None:
            payload["thread"] = thread
        return _rpc("bridge", "delta.tree", payload)
    def send(self, thread, message, **opts):
        return _rpc("bridge", "delta.send", {"thread": str(thread), "message": str(message), **opts})
    def fork(self, **opts):
        return _rpc("bridge", "delta.fork", opts)
    def merge(self, child, **opts):
        return _rpc("bridge", "delta.merge", {"child": str(child), **opts})
    def aliasCommit(self, new_rev, old_rev, **opts):
        return _rpc("bridge", "delta.aliasCommit", {"newRev": str(new_rev), "oldRev": str(old_rev), **opts})
    def alias_commit(self, new_rev, old_rev, **opts):
        return self.aliasCommit(new_rev, old_rev, **opts)

class _SessionsNs:
    def list(self, **opts):
        return _rpc("bridge", "sessions.list", opts)
    def live(self, **opts):
        return _rpc("bridge", "sessions.live", opts)
    def digest(self, target, **opts):
        return _rpc("bridge", "sessions.digest", {"target": str(target), **opts})
    def errors(self, target, **opts):
        return _rpc("bridge", "sessions.errors", {"target": str(target), **opts})
    def turns(self, target, **opts):
        return _rpc("bridge", "sessions.turns", {"target": str(target), **opts})
    def peek(self, target, **opts):
        return _rpc("bridge", "sessions.peek", {"target": str(target), **opts})
    def xray(self, target, **opts):
        return _rpc("bridge", "sessions.xray", {"target": str(target), **opts})
class _IntentNs:
    def why(self, target=None, opts=None, **kwargs):
        extra = {**(opts if isinstance(opts, dict) else {}), **kwargs}
        if isinstance(target, dict):
            payload = {**target, **extra}
        elif isinstance(target, str):
            s = target.strip()
            if "::" in s:
                p, sym = s.split("::", 1)
                payload = {"path": p.strip(), "symbol": sym.strip(), **extra}
            elif not re.search(r"\\s", s) and not re.match(r"^[a-zA-Z]+://", s):
                cm = re.match(r"^(.+?\\.[A-Za-z0-9]{1,8}|[^:\\s]*/[^:\\s]+):([A-Za-z_$][A-Za-z0-9_$.#]*|\\d+(?:[-.]\\.?\\d+)?)$", s)
                if cm:
                    payload = {"path": cm.group(1).strip(), "symbol": cm.group(2).strip(), **extra}
                elif "/" in s or re.search(r"\\.[A-Za-z0-9]{1,8}$", s):
                    payload = {"path": s, **extra}
                else:
                    payload = {"query": s, **extra}
            else:
                payload = {"query": s, **extra}
        else:
            payload = extra
        return _rpc("bridge", "intent.why", payload)
    def record(self, entry=None, opts=None, **kwargs):
        extra = {**(opts if isinstance(opts, dict) else {}), **kwargs}
        if isinstance(entry, dict):
            payload = {**entry, **extra}
        elif entry is not None:
            payload = {"text": str(entry), **extra}
        else:
            payload = extra
        return _rpc("bridge", "intent.record", payload)
    def assumption(self, entry=None, opts=None, **kwargs):
        extra = {**(opts if isinstance(opts, dict) else {}), **kwargs}
        if isinstance(entry, dict):
            payload = {**entry, **extra}
        elif entry is not None:
            payload = {"text": str(entry), **extra}
        else:
            payload = extra
        return _rpc("bridge", "intent.assumption", payload)

class _LabNs:
    def status(self, branch=None, **opts):
        payload = dict(opts)
        if isinstance(branch, dict):
            payload.update(branch)
        elif isinstance(branch, str) and branch.strip():
            payload["branch"] = branch.strip()
        return _rpc("bridge", "lab.status", payload)
    def list(self, **opts):
        return _rpc("bridge", "lab.list", opts)
    def diff(self, paths=None, **opts):
        payload = dict(opts)
        if isinstance(paths, (list, tuple)):
            payload["paths"] = [str(p) for p in paths]
        elif isinstance(paths, str):
            payload["paths"] = [paths]
        elif isinstance(paths, dict):
            payload.update(paths)
        return _rpc("bridge", "lab.diff", payload)
    def promote(self, paths=None, **opts):
        payload = dict(opts)
        if isinstance(paths, (list, tuple)):
            payload["paths"] = [str(p) for p in paths]
        elif isinstance(paths, str):
            payload["paths"] = [paths]
        elif isinstance(paths, dict):
            payload.update(paths)
        return _rpc("bridge", "lab.promote", payload)
    def sync(self, branch=None, **opts):
        payload = dict(opts)
        if isinstance(branch, dict):
            payload.update(branch)
        elif isinstance(branch, str) and branch.strip():
            payload["branch"] = branch.strip()
        return _rpc("bridge", "lab.sync", payload)
    def reset(self, branch=None, **opts):
        payload = dict(opts)
        if isinstance(branch, dict):
            payload.update(branch)
        elif isinstance(branch, str) and branch.strip():
            payload["branch"] = branch.strip()
        return _rpc("bridge", "lab.reset", payload)
    def compare(self, branches_or_opts=None, opts=None, **kwargs):
        payload = {**(opts if isinstance(opts, dict) else {}), **kwargs}
        if isinstance(branches_or_opts, (list, tuple)):
            payload["branches"] = [str(b) for b in branches_or_opts]
        elif isinstance(branches_or_opts, dict):
            payload.update(branches_or_opts)
        return _rpc("bridge", "lab.compare", payload)
    def bisect(self, check_or_opts=None, opts=None, **kwargs):
        payload = {**(opts if isinstance(opts, dict) else {}), **kwargs}
        if isinstance(check_or_opts, str):
            payload["check"] = check_or_opts
        elif isinstance(check_or_opts, dict):
            payload.update(check_or_opts)
        return _rpc("bridge", "lab.bisect", payload)

spill = _SpillNs()
frames = _FramesNs()
refactor = _RefactorNs()
git = _GitNs()
world = _WorldNs()
tx = _TxNs()
probe = _ProbeNs()
verify = _VerifyNs()
ego = _EgoNs()
visual = _VisualNs()
delta = _DeltaNs()
sessions = _SessionsNs()
intent = _IntentNs()
lab = _LabNs()
${buildPythonOrganParitySnippet()}


def __getattr__(name):
    if name == "last":
        return load("_last")
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
`;
}

export function writePythonBridgeDir(dir: string): string {
  const pyDir = join(dir, `cm-py-${randomUUID().slice(0, 12)}`);
  mkdirSync(pyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(pyDir, "jeito.py"), buildPythonJeitoModuleSource(), { encoding: "utf8", mode: 0o600 });
  writeFileSync(
    join(pyDir, "sitecustomize.py"),
    [
      "import builtins as _builtins",
      "import os as _os",
      "import sys as _sys",
      "try:",
      '    if _os.environ.pop("JEITO_CLEAR_SAFEPATH", None) == "1":',
      '        _os.environ.pop("PYTHONSAFEPATH", None)',
      "except Exception:",
      "    pass",
      "try:",
      "    import jeito as _jeito",
      "    _builtins.jeito = _jeito",
      "    for _nb_k, _nb_v in list(getattr(_jeito, 'nb', {}).items()):",
      "        if isinstance(_nb_k, str) and not _nb_k.startswith('_') and not hasattr(_builtins, _nb_k):",
      "            setattr(_builtins, _nb_k, _nb_v)",
      "except Exception:",
      "    pass",
      "try:",
      "    _cwd = _os.getcwd()",
      "    if _cwd and _cwd not in _sys.path:",
      "        _sys.path.insert(0, _cwd)",
      "except Exception:",
      "    pass",
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
  writeFileSync(
    join(pyDir, "_jeito_runner.py"),
    [
      "import ast as _ast",
      "import __future__ as _future",
      "import json as _json",
      "import sys as _sys",
      "import traceback as _tb",
      "",
      "_FUTURE_MASK = 0",
      "for _fname in getattr(_future, 'all_feature_names', ()):",
      "    _feat = getattr(_future, _fname, None)",
      "    if _feat is not None and hasattr(_feat, 'compiler_flag'):",
      "        _FUTURE_MASK |= _feat.compiler_flag",
      "",
      "def _jeito_is_void_call(node, _ast=_ast):",
      "    if not isinstance(node, _ast.Call):",
      "        return False",
      "    fn = node.func",
      "    if isinstance(fn, _ast.Name) and fn.id in ('print', 'exit', 'quit'):",
      "        return True",
      "    if isinstance(fn, _ast.Attribute) and fn.attr in ('text', 'image', 'write', 'writelines'):",
      "        return True",
      "    return False",
      "",
      "def _jeito_run_script(_ast=_ast, _json=_json, _sys=_sys, _tb=_tb, _future_mask=_FUTURE_MASK, _is_void=_jeito_is_void_call):",
      "    if len(_sys.argv) < 2:",
      "        return",
      "    script_path = _sys.argv[1]",
      "    _sys.argv = [script_path, *_sys.argv[2:]]",
      "    with open(script_path, 'r', encoding='utf-8') as _f:",
      "        src = _f.read()",
      "    main_mod = _sys.modules.get('__main__')",
      "    ns = main_mod.__dict__ if main_mod is not None else {}",
      "    for _k in list(ns.keys()):",
      "        if _k not in ('__name__', '__doc__', '__package__', '__loader__', '__spec__', '__builtins__', '__annotations__'):",
      "            ns.pop(_k, None)",
      "    ns['__file__'] = script_path",
      "    ns['__name__'] = '__main__'",
      "    try:",
      "        tree = _ast.parse(src, filename=script_path, mode='exec')",
      "        last_expr_tree = None",
      "        if tree.body and isinstance(tree.body[-1], _ast.Expr) and not _is_void(tree.body[-1].value):",
      "            last_stmt = tree.body.pop()",
      "            last_expr_tree = _ast.Expression(body=last_stmt.value)",
      "            _ast.copy_location(last_expr_tree, last_stmt)",
      "            _ast.fix_missing_locations(last_expr_tree)",
      "        prefix_code = compile(tree, script_path, 'exec', flags=0, dont_inherit=True)",
      "        last_expr_code = None",
      "        if last_expr_tree is not None:",
      "            future_flags = prefix_code.co_flags & _future_mask",
      "            last_expr_code = compile(last_expr_tree, script_path, 'eval', flags=future_flags, dont_inherit=True)",
      "    except SyntaxError as exc:",
      "        _tb.print_exception(type(exc), exc, None)",
      "        _sys.exit(1)",
      "    try:",
      "        exec(prefix_code, ns, ns)",
      "        if last_expr_code is not None:",
      "            val = eval(last_expr_code, ns, ns)",
      "            if val is not None:",
      "                try:",
      "                    if isinstance(val, str):",
      "                        _sys.stdout.write(val + ('' if val.endswith('\\n') else '\\n'))",
      "                    else:",
      "                        _sys.stdout.write(_json.dumps(val, ensure_ascii=False, default=repr) + '\\n')",
      "                except Exception:",
      "                    _sys.stdout.write(repr(val) + '\\n')",
      "                _sys.stdout.flush()",
      "                try:",
      "                    import builtins as _b",
      "                    _j = getattr(_b, 'jeito', None)",
      "                    if _j is not None and hasattr(_j, 'store'):",
      "                        _j.store('_last', _json.loads(_json.dumps(val, default=str)))",
      "                except Exception:",
      "                    pass",
      "    except SystemExit:",
      "        raise",
      "    except BaseException as exc:",
      "        tb = exc.__traceback__",
      "        if tb is not None and tb.tb_next is not None:",
      "            tb = tb.tb_next",
      "        _tb.print_exception(type(exc), exc, tb)",
      "        _sys.exit(1)",
      "",
      "if __name__ == '__main__':",
      "    _jeito_run_script()",
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
  return pyDir;
}

const BRIDGED_CAPTURE_MAX_BYTES = 8 * 1024 * 1024;

export interface RunBridgedInterpreterOptions {
  interpreter: "node" | "python3";
  runtimeBin: string;
  scriptPath: string;
  clientPath?: string;
  pythonBridgeDir?: string;
  cwd: string;
  signal: AbortSignal;
  socketPath: string;
  token: string;
  dataPath?: string;
  storePath: string;
  cellId?: string;
  nbInPath?: string;
  nbOutPath?: string;
  background?: boolean;
  readOnly?: boolean;
  allowedReadRoots?: string[];
  allowedWriteRoots?: string[];
  publish?: (update: any) => void;
}

function nodeSupportsPermissionFlag(): boolean {
  const parts = String(process.versions?.node ?? "").split(".").map((n) => Number.parseInt(n, 10));
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  return major > 22 || (major === 22 && minor >= 13);
}

function expandRealBridgeRoots(paths: string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw) continue;
    const abs = resolve(raw);
    out.add(abs);
    if (process.platform === "darwin" && abs.startsWith("/private/")) {
      out.add(abs.slice("/private".length));
    }
    try {
      if (existsSync(abs)) {
        const real = realpathSync(abs);
        out.add(real);
        if (process.platform === "darwin" && real.startsWith("/private/")) {
          out.add(real.slice("/private".length));
        }
      } else {
        const parent = dirname(abs);
        if (parent && parent !== abs && existsSync(parent)) {
          const realParent = realpathSync(parent);
          const realChild = join(realParent, basename(abs));
          out.add(realChild);
          if (process.platform === "darwin" && realChild.startsWith("/private/")) {
            out.add(realChild.slice("/private".length));
          }
        }
      }
    } catch {}
  }
  return [...out];
}

function discoverBridgeNodeModulesRoots(startDirs: string[]): string[] {
  const found: string[] = [];
  for (const start of startDirs) {
    let dir = resolve(start);
    for (let i = 0; i < 6; i++) {
      const nm = join(dir, "node_modules");
      if (existsSync(nm)) {
        found.push(nm);
        try { found.push(realpathSync(nm)); } catch {}
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return found;
}

export function resolvePythonRuntimeBin(cwd: string): string {
  const candidates = [
    join(cwd, ".venv", "bin", "python3"),
    join(cwd, ".venv", "bin", "python"),
    join(cwd, "venv", "bin", "python3"),
    join(cwd, "venv", "bin", "python"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "python3";
}

export async function runBridgedInterpreterProcess(opts: RunBridgedInterpreterOptions): Promise<{
  exitCode: number | null;
  output: string;
  cancelled: boolean;
}> {
  if (opts.readOnly && opts.interpreter === "python3") {
    throw new Error("Read-only subagent cannot spawn unrestricted python3; use default v8");
  }
  if (opts.readOnly && opts.interpreter === "node" && !nodeSupportsPermissionFlag()) {
    throw new Error("Read-only subagent requires Node --permission support for interpreter:'node'; use default v8");
  }
  const pathPrefixes: string[] = [];
  const effectiveRuntimeBin = opts.interpreter === "python3" && (!opts.runtimeBin || opts.runtimeBin === "python3")
    ? resolvePythonRuntimeBin(opts.cwd)
    : opts.runtimeBin;
  const venvBin = join(opts.cwd, ".venv", "bin");
  if (existsSync(venvBin)) pathPrefixes.push(venvBin);
  const altVenvBin = join(opts.cwd, "venv", "bin");
  if (existsSync(altVenvBin)) pathPrefixes.push(altVenvBin);
  const nmBin = join(opts.cwd, "node_modules", ".bin");
  if (existsSync(nmBin)) pathPrefixes.push(nmBin);
  const existingPath = process.env.PATH ?? "";
  const envPath = pathPrefixes.length > 0
    ? `${pathPrefixes.join(delimiter)}${existingPath ? `${delimiter}${existingPath}` : ""}`
    : existingPath;

  const activeLab = findActiveLabForPath(opts.cwd);
  const baseProcEnv = activeLab ? buildLabChildEnv(activeLab, process.env) : process.env;
  const env: Record<string, string | undefined> = {
    ...baseProcEnv,
    PATH: envPath,
    JEITO_RT_SOCK: opts.socketPath,
    JEITO_RT_TOKEN: opts.token,
    JEITO_STORE_PATH: opts.storePath,
    JEITO_SCRIPT_PATH: opts.scriptPath,
    ...(opts.dataPath ? { JEITO_DATA_PATH: opts.dataPath } : {}),
    ...(opts.cellId ? { JEITO_CELL_ID: opts.cellId } : {}),
    ...(opts.nbInPath ? { JEITO_NB_IN_PATH: opts.nbInPath } : {}),
    ...(opts.nbOutPath ? { JEITO_NB_OUT_PATH: opts.nbOutPath } : {}),
    ...(opts.background ? { JEITO_BG: "1" } : {}),
  };
  if (opts.interpreter === "python3" && opts.pythonBridgeDir) {
    env.PYTHONPATH = env.PYTHONPATH
      ? `${opts.pythonBridgeDir}${delimiter}${env.PYTHONPATH}`
      : opts.pythonBridgeDir;
    if (env.PYTHONSAFEPATH === undefined) {
      env.PYTHONSAFEPATH = "1";
      env.JEITO_CLEAR_SAFEPATH = "1";
    }
  }
  if (opts.interpreter === "python3" && env.PYTHONDONTWRITEBYTECODE === undefined) {
    env.PYTHONDONTWRITEBYTECODE = "1";
  }

  const nodePermissionFlags: string[] = [];
  if (opts.interpreter === "node" && opts.readOnly) {
    nodePermissionFlags.push("--permission");
    const bridgeShellDir = dirname(fileURLToPath(import.meta.url));
    const readRoots = expandRealBridgeRoots([
      bridgeShellDir,
      opts.cwd,
      opts.scriptPath,
      ...(opts.clientPath ? [opts.clientPath] : []),
      ...(opts.dataPath ? [opts.dataPath] : []),
      ...(opts.nbInPath ? [opts.nbInPath] : []),
      ...(opts.nbOutPath ? [opts.nbOutPath] : []),
      ...(opts.allowedReadRoots ?? []),
      ...discoverBridgeNodeModulesRoots([bridgeShellDir, opts.cwd]),
    ]);
    for (const root of readRoots) {
      nodePermissionFlags.push(`--allow-fs-read=${root}`);
    }
    if (opts.allowedWriteRoots && opts.allowedWriteRoots.length > 0) {
      for (const root of expandRealBridgeRoots(opts.allowedWriteRoots)) {
        nodePermissionFlags.push(`--allow-fs-write=${root}`);
      }
    }
  }

  const safeReal = (p: string): string => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  const execScriptPath = opts.interpreter === "node" ? safeReal(opts.scriptPath) : opts.scriptPath;
  const execClientPath = opts.interpreter === "node" && opts.clientPath ? safeReal(opts.clientPath) : opts.clientPath;

  const argv = opts.interpreter === "node"
    ? [
        ...nodePermissionFlags,
        "--no-warnings",
        "--disable-warning=ExperimentalWarning",
        "--experimental-transform-types",
        ...(execClientPath ? ["--import", execClientPath] : []),
        execScriptPath,
      ]
    : (opts.pythonBridgeDir ? [join(opts.pythonBridgeDir, "_jeito_runner.py"), opts.scriptPath] : [opts.scriptPath]);

  return await new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let cancelled = false;
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let lastPublish = 0;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(effectiveRuntimeBin, argv, {
        cwd: opts.cwd,
        env: env as NodeJS.ProcessEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      rejectPromise(err);
      return;
    }

    const killTree = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {}
    };

    const onChunk = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      if (capturedBytes < BRIDGED_CAPTURE_MAX_BYTES) {
        const take = Math.min(buf.length, BRIDGED_CAPTURE_MAX_BYTES - capturedBytes);
        chunks.push(take === buf.length ? buf : buf.subarray(0, take));
        capturedBytes += take;
      }
      if (opts.publish) {
        const now = Date.now();
        if (now - lastPublish >= 250) {
          lastPublish = now;
          const preview = stripAnsiSgr(Buffer.concat(chunks).toString("utf8"));
          opts.publish({
            content: [{ type: "text", text: preview.slice(-4096) }],
            details: { status: "running", interpreter: opts.interpreter },
          });
        }
      }
    };

    child.stdout?.on("data", onChunk);
    child.stderr?.on("data", onChunk);

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener("abort", onAbort);
      const output = stripAnsiSgr(Buffer.concat(chunks).toString("utf8"));
      resolvePromise({ exitCode: code, output, cancelled });
    };

    const onAbort = () => {
      cancelled = true;
      killTree();
    };
    if (opts.signal.aborted) {
      onAbort();
    } else {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener("abort", onAbort);
      rejectPromise(err);
    });
    child.once("close", (code) => finish(code));
  });
}
