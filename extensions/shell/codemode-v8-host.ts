// Host-side bridge & ShapeDigest v2 formatter connecting the persistent Node 24 V8 `replMode: true`
// worker (`V8ReplClient`) to every `main @ 223a789` organ (`probe.*`, `verify.*`, `tx.*`, `refactor.*`,
// `git.*`, `gh.*`, `fs.*`, `frames.*`, `spill.*`, `lib.*`, `sessions.*`, `intent.*`, `ego.*`, `s1.*`,
// `FrameStore 50x`, and Pi tools) with >32 KB console.log + return spill into FrameStore.
import { stripTypeScriptTypes } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { type EvidenceStore, formatEvidenceSize } from "./codemode-evidence.ts";
import type { CodemodeLibStore } from "./codemode-lib.ts";
import { computeCellHash } from "./codemode-patch.ts";
import { checkBridgeOpCapability, restoreStructuredToolPayload } from "./codemode-node-bridge.ts";
import { evaluateProbe, normalizeProbeCallArgs } from "./codemode-resilient-loader.ts";
import { executeHostS1Op } from "./codemode-s1-fallback.ts";
import { findAllActiveLabsForSession, resolveLabSessionId } from "./lab-workspace.ts";
import { normalizeOrganOpArgs } from "./organ-contracts.ts";
import { redactSecretsText } from "./secret-redactor.ts";
import {
  computeShapeDigest,
  formatReturnForModel,
  sanitizeForSerialization,
} from "./shape-projector.ts";
import type { V8ReplHostToolHandler } from "./v8-repl-client.ts";
import type { SessionSnapshotPayload, V8ReplEvalResponse } from "./v8-repl-worker.ts";

export const V8_REPL_SPILL_BYTES = 32 * 1024;
export const USER_LIB_DISPATCHER_KEY = Symbol.for("pi.jeito.userLibDispatcher.v1");

export type BridgeResolver = (op: string) => ((args: any, ctx: any, signal?: AbortSignal) => Promise<any>) | undefined;

function extractPathsFromToolArgs(tool: string, args: unknown): { readPaths?: string[]; mutatedPaths?: string[] } {
  if (!args || typeof args !== "object") return {};
  const rec = args as Record<string, unknown>;
  if (tool === "read") {
    const paths: string[] = [];
    if (typeof rec.path === "string" && rec.path.trim()) paths.push(rec.path.split(/[:?]/, 1)[0]!.trim());
    if (Array.isArray(rec.paths)) {
      for (const p of rec.paths) {
        if (typeof p === "string" && p.trim()) paths.push(p.split(/[:?]/, 1)[0]!.trim());
      }
    }
    return paths.length > 0 ? { readPaths: paths } : {};
  }
  if (tool === "write") {
    if (typeof rec.path === "string" && rec.path.trim()) return { mutatedPaths: [rec.path.trim()] };
  }
  if (tool === "edit") {
    const mutated: string[] = [];
    if (typeof rec.input === "string") {
      for (const m of rec.input.matchAll(/^\[([^#\r\n\]]+)#[0-9A-Fa-f]{4,16}\]/gm)) {
        if (m[1]?.trim()) mutated.push(m[1].trim());
      }
    }
    return mutated.length > 0 ? { mutatedPaths: mutated } : {};
  }
  return {};
}

function normalizeNamespaceOpArgs(op: string, rawArgs: unknown): { bridgeOp: string; payload: Record<string, unknown> } {
  return normalizeOrganOpArgs(op, rawArgs);
}

/** Build the host tool/bridge dispatcher wired into `V8ReplClient`. */
export interface SubCallLspOutcome {
  failedFiles: string[];
  checkedFiles: string[];
  clean: boolean;
  hadExplicitPaths: boolean;
}

export interface SubCallLspCollector {
  record: (args: unknown, val: unknown, isError: boolean, details?: unknown) => void;
  snapshot: () => SubCallLspOutcome | undefined;
}

const VERIFY_SHELL_CMD_RE =
  /(?:^|[\s;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|type-check|check|lint|build|verify)\b|npx\s+(?:vitest|jest|mocha|tsc|eslint|biome|playwright|cypress)\b|node\b[^\n]*\s--test\b|vitest\b|jest\b|mocha\b|pytest\b|python3?\s+(?:-[^\s]+\s+)*-m\s+(?:unittest|pytest|mypy|pyright|ruff)\b|tsc\b|eslint\b|biome\b|cargo\s+(?:test|check|clippy|build)\b|go\s+(?:test|vet|build)\b|mypy\b|pyright\b|ruff\s+check\b|make\s+(?:test|check|lint|build)\b)/i;

const MASKED_EXIT_SHELL_RE = /(?:(?:\|\||;)\s*(?:true|:)\s*$|set\s+\+e\b)/;

export function isVerificationShellCommand(command: string): boolean {
  const cmd = String(command ?? "").trim();
  if (!cmd || MASKED_EXIT_SHELL_RE.test(cmd)) return false;
  return VERIFY_SHELL_CMD_RE.test(cmd);
}

export interface SubCallVerifyCollector {
  recordShell: (command: string, exitCode: number, cwd?: unknown) => void;
  recordBridgeOp: (op: string, args: unknown, result: unknown) => void;
  recordTool: (tool: string, args: unknown, val: unknown, isError: boolean) => void;
  snapshot: () => boolean;
}

const MUTATING_VERIFY_RESET_BRIDGE_OPS = new Set([
  "probe.promote",
  "lab.promote",
  "fs.write",
  "fs.writeJsonAtomic",
  "fs.writeBatchAtomic",
  "fs.copy",
  "fs.rm",
]);

export function createSubCallVerifyCollector(): SubCallVerifyCollector {
  let verified = false;
  const isLabCwd = (cwd: unknown): boolean =>
    typeof cwd === "string" && /^@lab(?:$|[:/\\])/.test(cwd.trim());

  return {
    recordShell(command: string, exitCode: number, cwd?: unknown) {
      if (isLabCwd(cwd)) return;
      if (!isVerificationShellCommand(command)) return;
      verified = exitCode === 0;
    },
    recordBridgeOp(op: string, args: unknown, result: unknown) {
      const rec = result && typeof result === "object" && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : undefined;
      const argRec = args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
      if (isLabCwd(argRec?.cwd)) return;

      if (op === "probe.test" || op === "probe.edit") {
        if (rec) {
          const wt = rec.worktree && typeof rec.worktree === "object" ? (rec.worktree as Record<string, unknown>) : undefined;
          const wtPassed = wt?.passed === true || rec.worktreePassed === true;
          const hasOutcome = wt !== undefined || typeof rec.worktreePassed === "boolean" || op === "probe.test";
          if (wtPassed && rec.ok !== false && !rec.error) {
            verified = true;
          } else if (hasOutcome) {
            verified = false;
          }
        } else if (op === "probe.test") {
          verified = false;
        }
        return;
      }
      if (op === "verify.perturb" || op === "verify.test" || op === "verify.race") {
        verified = Boolean(rec && rec.ok === true);
        return;
      }
      if (MUTATING_VERIFY_RESET_BRIDGE_OPS.has(op)) {
        verified = false;
      }
    },
    recordTool(tool: string, args: unknown, val: unknown, isError: boolean) {
      const argRec = args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
      const valRec = val && typeof val === "object" && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : undefined;
      if (isLabCwd(argRec?.cwd)) return;

      if (tool === "bash") {
        const cmd = typeof argRec?.command === "string" ? argRec.command : "";
        const exitCode = isError
          ? (typeof valRec?.exitCode === "number" && valRec.exitCode !== 0 ? valRec.exitCode : 1)
          : (typeof valRec?.exitCode === "number" ? valRec.exitCode : 0);
        this.recordShell(cmd, exitCode, argRec?.cwd);
        return;
      }
      if (tool === "edit") {
        if (!isError) {
          const verifyRec = valRec?.verify && typeof valRec.verify === "object"
            ? (valRec.verify as Record<string, unknown>)
            : undefined;
          verified = verifyRec?.ok === true;
        }
        return;
      }
      if (tool === "write") {
        if (!isError) verified = false;
      }
    },
    snapshot() {
      return verified;
    },
  };
}

export function createSubCallLspCollector(): SubCallLspCollector {
  const failedSet = new Set<string>();
  const checkedSet = new Set<string>();
  let hadAny = false;
  let hadExplicitPaths = false;

  const normalizePath = (raw: string): string =>
    raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");

  const pathsMatchLoose = (a: string, b: string): boolean => {
    const na = normalizePath(a);
    const nb = normalizePath(b);
    if (!na || !nb) return false;
    return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
  };

  return {
    record(args: unknown, val: unknown, isError: boolean, details?: unknown) {
      hadAny = true;
      const callChecked = new Set<string>();
      const callFailed = new Set<string>();
      let callExplicit = false;

      const argRec = args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
      if (Array.isArray(args)) {
        for (const p of args) {
          if (typeof p === "string" && p.trim()) {
            callExplicit = true;
            callChecked.add(normalizePath(p));
          }
        }
      } else if (typeof args === "string" && args.trim()) {
        callExplicit = true;
        callChecked.add(normalizePath(args));
      } else if (argRec) {
        if (Array.isArray(argRec.paths) && argRec.paths.length > 0) {
          callExplicit = true;
          for (const p of argRec.paths) {
            if (typeof p === "string" && p.trim()) callChecked.add(normalizePath(p));
          }
        } else if (typeof argRec.path === "string" && argRec.path.trim()) {
          callExplicit = true;
          callChecked.add(normalizePath(argRec.path));
        }
      }
      if (callExplicit) hadExplicitPaths = true;

      const containers = [
        val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : undefined,
        details && typeof details === "object" && !Array.isArray(details) ? (details as Record<string, unknown>) : undefined,
      ].filter((c): c is Record<string, unknown> => Boolean(c));

      let explicitFail = isError;
      for (const container of containers) {
        if (
          container.ok === false
          || container.clean === false
          || container.status === "error"
          || (typeof container.errors === "number" && container.errors > 0)
        ) {
          explicitFail = true;
        }
        if (Array.isArray(container.files)) {
          for (const item of container.files) {
            if (!item || typeof item !== "object" || Array.isArray(item)) continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.path !== "string" || !rec.path.trim()) continue;
            const norm = normalizePath(rec.path);
            callChecked.add(norm);
            const status = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
            const diags = Array.isArray(rec.diagnostics) ? rec.diagnostics : [];
            const hasErrDiag = diags.some((d) => {
              if (!d || typeof d !== "object") return false;
              const sev = (d as Record<string, unknown>).severity;
              return sev === 1 || sev === "error" || sev === undefined;
            });
            if (status === "error" || (status === "diagnostics" && hasErrDiag) || hasErrDiag) {
              callFailed.add(norm);
              explicitFail = true;
            }
          }
        }
      }

      for (const f of callChecked) checkedSet.add(f);

      if (explicitFail) {
        const targets = callFailed.size > 0
          ? [...callFailed]
          : callChecked.size > 0
            ? [...callChecked]
            : ["(lsp_validate)"];
        for (const f of targets) failedSet.add(f);
      } else if (!callExplicit || callChecked.size === 0) {
        failedSet.clear();
      } else {
        failedSet.delete("(lsp_validate)");
        for (const cf of callChecked) {
          for (const existing of [...failedSet]) {
            if (pathsMatchLoose(existing, cf)) failedSet.delete(existing);
          }
        }
      }
    },
    snapshot() {
      if (!hadAny) return undefined;
      return {
        failedFiles: [...failedSet],
        checkedFiles: [...checkedSet],
        clean: failedSet.size === 0,
        hadExplicitPaths,
      };
    },
  };
}

export function createV8ReplHostToolHandler(opts: {
  execCtx: any;
  cwd: string;
  signal?: AbortSignal;
  resolveBridgeOp: BridgeResolver;
  libStore: CodemodeLibStore;
  evidenceStore?: EvidenceStore;
  session?: any;
  capabilityLedger?: { record: (callKey: string, cap: string) => void };
  lspCollector?: SubCallLspCollector;
  verifyCollector?: SubCallVerifyCollector;
  callKey?: string;
  getRegisteredTools?: () => unknown;
}): V8ReplHostToolHandler {
  const { execCtx, cwd, signal, resolveBridgeOp, libStore, evidenceStore, session, capabilityLedger, lspCollector, verifyCollector, callKey } = opts;
  const listRegisteredCatalog = (): Array<{ name: string; description: string; namespace?: string; parameters?: unknown }> => {
    const rawList = typeof opts.getRegisteredTools === "function" ? opts.getRegisteredTools() : undefined;
    if (!Array.isArray(rawList)) return [];
    const out: Array<{ name: string; description: string; namespace?: string; parameters?: unknown }> = [];
    for (const item of rawList) {
      if (!item) continue;
      if (typeof item === "string") {
        if (item !== "__jeito_rt") out.push({ name: item, description: "" });
        continue;
      }
      if (typeof item === "object" && typeof (item as any).name === "string") {
        const n = String((item as any).name);
        if (!n || n === "__jeito_rt") continue;
        const nsRaw = (item as any).namespace;
        const ns = typeof nsRaw === "string"
          ? nsRaw
          : (nsRaw && typeof nsRaw === "object" && typeof nsRaw.name === "string"
              ? String(nsRaw.name)
              : (n.startsWith("mcp__") ? n.split("__")[1] : undefined));
        out.push({
          name: n,
          description: typeof (item as any).description === "string" ? (item as any).description : "",
          ...(ns ? { namespace: ns } : {}),
          ...((item as any).parameters !== undefined ? { parameters: (item as any).parameters } : {}),
        });
      }
    }
    return out;
  };
  let liveRunSeq = 0;

  return async (tool: string, args: unknown) => {
    try {
      if (tool === "tools.search" || tool === "tools.describe" || tool === "tools.describeNamespace") {
        const payload = Array.isArray(args) ? (args[0] ?? {}) : (args ?? {});
        const rec = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
        const catalog = listRegisteredCatalog();
        if (tool === "tools.describe") {
          const target = String(rec.name ?? "").trim();
          const found = catalog.find((t) => t.name === target) ?? null;
          return { ok: true, value: found };
        }
        if (tool === "tools.describeNamespace") {
          const nsTarget = String(rec.name ?? "").trim().toLowerCase();
          const matching = catalog.filter((t) => (t.namespace ?? "").toLowerCase() === nsTarget || t.name.toLowerCase().startsWith(`mcp__${nsTarget}__`));
          return {
            ok: true,
            value: {
              namespace: String(rec.name ?? ""),
              count: matching.length,
              tools: matching.map((t) => ({ name: t.name, description: t.description.split("\n")[0]?.slice(0, 200) ?? "" })),
            },
          };
        }
        const q = String(rec.query ?? "").trim().toLowerCase();
        const nsFilter = typeof rec.namespace === "string" && rec.namespace.trim() ? rec.namespace.trim().toLowerCase() : "";
        const lim = Math.max(1, Math.min(100, Math.floor(Number(rec.limit) || 20)));
        const terms = q.split(/\s+/).filter(Boolean);
        const scored = catalog
          .filter((t) => !nsFilter || (t.namespace ?? "").toLowerCase() === nsFilter || t.name.toLowerCase().includes(nsFilter))
          .map((t) => {
            const hayName = t.name.toLowerCase();
            const hayDesc = t.description.toLowerCase();
            let score = terms.length === 0 ? 1 : 0;
            for (const term of terms) {
              if (hayName === term) score += 10;
              else if (hayName.includes(term)) score += 5;
              else if (hayDesc.includes(term)) score += 2;
            }
            return { t, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
          .slice(0, lim)
          .map(({ t }) => ({
            name: t.name,
            ...(t.namespace ? { namespace: t.namespace } : {}),
            description: t.description.split("\n")[0]?.slice(0, 220) ?? "",
          }));
        return { ok: true, value: scored };
      }
      // Record V8 `sh()` command executions into FrameStore (`last:bash`)
      if (tool === "sh.recordFrame") {
        const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
        if (callKey) capabilityLedger?.record(callKey, "bash");
        const cmdText = typeof rec.command === "string" ? rec.command : "";
        let savedCellId: string | undefined;
        if (cmdText.trim().includes("\n") && typeof session?.makeBody === "function") {
          try {
            const sid = execCtx?.sessionManager?.getSessionId?.();
            if (sid && typeof session.setSessionId === "function") {
              session.setSessionId(sid);
            }
            const savedBody = session.makeBody(cmdText, { save: true });
            if (savedBody && typeof savedBody.id === "string") {
              savedCellId = savedBody.id;
            }
          } catch {}
        }
        const effectiveShId = savedCellId ?? rec.id;
        const output = typeof rec.output === "string"
          ? rec.output
          : [typeof rec.stdout === "string" ? rec.stdout : "", typeof rec.stderr === "string" ? rec.stderr : ""]
              .filter(Boolean)
              .join("\n");
        const exitCodeNum = typeof rec.exitCode === "number" ? rec.exitCode : 0;
        if (verifyCollector && typeof rec.command === "string") {
          verifyCollector.recordShell(rec.command, exitCodeNum, rec.cwd);
        }
        let recordedFrameId: string | undefined;
        if (evidenceStore) {
          try {
            const aliases = ["last:bash"];
            if (savedCellId) aliases.push(savedCellId);
            const fRec = evidenceStore.record({
              kind: "tool",
              tool: "bash",
              aliases,
              trust: "tool",
              payload: output || "(no output)",
              isError: exitCodeNum !== 0,
              ...(typeof rec.command === "string" && rec.command ? { inputText: rec.command } : {}),
              structuredJson: {
                id: effectiveShId,
                command: rec.command,
                exitCode: rec.exitCode,
                stdout: rec.stdout,
                stderr: rec.stderr,
                output,
                durationMs: rec.durationMs,
              },
            });
            recordedFrameId = fRec?.id;
          } catch {}
        }
        const liveId = `r_live_${++liveRunSeq}`;
        return {
          ok: true,
          value: {
            recorded: true,
            ...(savedCellId ? { savedCellId } : {}),
            ...(recordedFrameId ? { frameId: recordedFrameId } : {}),
          },
          runId: liveId,
          latestRun: {
            id: liveId,
            tool: "bash",
            text: redactSecretsText(output || "(no output)").slice(0, 2000),
            exitCode: exitCodeNum,
            isError: exitCodeNum !== 0,
            createdAt: new Date().toISOString(),
          },
        };
      }
      // Direct `s1.{bool,choice,score,filter,rank}` on host (uses modelRegistry.classify or local BM25 fallback)
      if (tool.startsWith("s1.") && tool !== "s1.localFallback") {
        const s1Op = tool.slice(3);
        const arrArgs = Array.isArray(args) ? args : [args];
        if (callKey) capabilityLedger?.record(callKey, tool);
        const val = await executeHostS1Op(s1Op, arrArgs, execCtx, signal);
        return { ok: true, value: val };
      }
      // Direct `frames.rank(id, rubric, opts)` / `spill.rank(id, rubric, opts)` via extractRankableItems + host s1.rank
      if (tool === "frames.rank" || tool === "spill.rank") {
        const { payload } = normalizeNamespaceOpArgs(tool, args);
        const rankExtract = resolveBridgeOp("spill.rank");
        if (typeof rankExtract !== "function") {
          return { ok: false, error: "Bridge op 'spill.rank' unavailable" };
        }
        if (callKey) capabilityLedger?.record(callKey, tool);
        const extracted = await rankExtract(payload, { ...execCtx, cwd }, signal);
        if (extracted && typeof extracted === "object" && (extracted as any).ok === false) {
          return { ok: false, error: String((extracted as any).error || "spill.rank failed") };
        }
        const items = Array.isArray((extracted as any)?.items) ? (extracted as any).items : [];
        if (items.length === 0) return { ok: true, value: [] };
        const rubric = String(payload.rubric ?? "");
        const rankOpts = payload.opts && typeof payload.opts === "object" ? payload.opts : undefined;
        const ranked = (await executeHostS1Op(
          "rank",
          [items.map((it: any) => `${String(it?.label ?? "")}\n${String(it?.text ?? "")}`), rubric, rankOpts],
          execCtx,
          signal,
        )) as Array<{ index: number; score: number; _fallback?: string }>;
        const mapped = (Array.isArray(ranked) ? ranked : []).map((x) => {
          const src = items[x.index];
          return {
            label: src?.label,
            item: src?.value ?? src?.text,
            score: x.score,
            index: x.index,
            ...(x._fallback ? { _fallback: x._fallback } : {}),
          };
        });
        return { ok: true, value: mapped };
      }
      // Direct `probe("src/a.ts::fn", [arg1, arg2])` or `probe("src/a.ts?__jeito_probe=privFn", [arg1])`
      if (tool === "probe.call") {
        const arr = Array.isArray(args) ? args : [args];
        const target = String(arr[0] ?? "");
        const { inputs, opts: probeOpts } = normalizeProbeCallArgs(arr.slice(1));
        if (callKey) capabilityLedger?.record(callKey, "probe");
        const resolveBareSymbol = async (symName: string, searchCwd: string): Promise<string | null> => {
          if (typeof execCtx?.executeTool !== "function") return null;
          try {
            const res = await execCtx.executeTool("refs", { target: symName, cwd: searchCwd, view: "flat" }, { signal });
            const sc = res?.result?.structuredContent;
            if (!res?.isError && sc && typeof sc.target === "string" && sc.target.includes("::")) {
              return sc.target;
            }
          } catch {}
          try {
            const gRes = await execCtx.executeTool("grep", {
              pattern: `(?:export\\s+)?(?:async\\s+)?function\\s+${symName}\\b|(?:export\\s+)?(?:const|let|var)\\s+${symName}\\s*=`,
              syntax: "regex",
              cwd: searchCwd,
            }, { signal });
            const matches = gRes?.result?.structuredContent?.matches;
            if (Array.isArray(matches)) {
              const uniquePaths = [...new Set(matches.map((m: any) => String(m?.path ?? "")).filter(Boolean))];
              if (uniquePaths.length === 1) return `${uniquePaths[0]}::${symName}`;
            }
          } catch {}
          return null;
        };
        const val = await evaluateProbe(target, inputs as any, { ...probeOpts, cwd, resolveBareSymbol });
        return { ok: true, value: val };
      }

      // Direct `lib.call(name, ...args)` execution via saved CodemodeLibStore
      if (tool === "lib.call") {
        const arr = Array.isArray(args) ? args : [args];
        const fnName = String(arr[0] ?? "");
        const fnArgs = arr.slice(1);
        const val = await executeStoredLibHelper(libStore, fnName, fnArgs, { ...execCtx, cwd });
        return { ok: true, value: val };
      }

      // Dotted bridge namespace ops (`probe.*`, `verify.*`, `tx.*`, `refactor.*`, `git.*`, `gh.*`, `fs.*`, `frames.*`, `spill.*`, `lib.*`, `sessions.*`, `intent.*`, `ego.*`, `visual.*`, `s1.*`, `graph.*`, `code.*`, `docs.*`, `delta.*`, `store.*`)
      if (tool.includes(".")) {
        const { bridgeOp, payload } = normalizeNamespaceOpArgs(tool, args);
        if ((tool === "probe.diff" || tool === "probe.matrix") && typeof payload.target === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(payload.target.trim())) {
          const symName = payload.target.trim();
          if (typeof execCtx?.executeTool === "function") {
            try {
              const refRes = await execCtx.executeTool("refs", { target: symName, cwd, view: "flat" }, { signal });
              const sc = refRes?.result?.structuredContent;
              if (!refRes?.isError && sc && typeof sc.target === "string" && sc.target.includes("::")) {
                payload.target = sc.target;
              }
            } catch {}
          }
        }
        let effectiveBridgeOp = bridgeOp;
        let handler = resolveBridgeOp(effectiveBridgeOp);
        if ((tool === "fs.read" || tool === "fs.readText") && typeof handler !== "function") {
          effectiveBridgeOp = "fs.readLines";
          handler = resolveBridgeOp(effectiveBridgeOp);
        }
        const cap = checkBridgeOpCapability(effectiveBridgeOp, execCtx?.tools, payload);
        if (!cap.ok) {
          return { ok: false, error: cap.error };
        }
        if (typeof handler !== "function") {
          return { ok: false, error: `Bridge op '${bridgeOp}' unavailable` };
        }
        if (callKey) {
          const capLabel = effectiveBridgeOp === "git_query" && payload.action ? `git.${String(payload.action)}` : effectiveBridgeOp;
          capabilityLedger?.record(callKey, capLabel);
        }
        const raw = await handler(payload, { ...execCtx, cwd }, signal);
        if (lspCollector && (tool === "verify.lsp" || effectiveBridgeOp === "verify.lsp")) {
          const rawErr = Boolean(raw && typeof raw === "object" && !Array.isArray(raw) && (raw as any).ok === false);
          lspCollector.record(payload, raw, rawErr);
        }
        if (verifyCollector) {
          verifyCollector.recordBridgeOp(effectiveBridgeOp, payload, raw);
        }
        if (tool === "tx.fork" && effectiveBridgeOp === "world.shootout") {
          const arrArgs = Array.isArray(args) ? args : [args];
          const forkOpts = arrArgs[1] && typeof arrArgs[1] === "object" ? (arrArgs[1] as Record<string, unknown>) : undefined;
          if (forkOpts?.discriminate) {
            const discHandler = resolveBridgeOp("world.discriminate");
            if (typeof discHandler === "function") {
              const disc = await discHandler({
                plans: payload.plans,
                discriminate: forkOpts.discriminate,
                ...(forkOpts.scenarios ? { scenarios: forkOpts.scenarios } : {}),
                ...(forkOpts.cwd ? { cwd: forkOpts.cwd } : {}),
              }, { ...execCtx, cwd }, signal);
              return { ok: true, value: { ...(raw && typeof raw === "object" ? raw : {}), discrimination: disc } };
            }
          }
        }
        const isHardRefusalText = (s: string): boolean =>
          /^\s*INVALID CALL:/i.test(s)
          || /\b(?:capability denied|Security refusal|Secret workspace path refused|Caller-supplied .* disallowed|Unknown tool|Bridge op .* unavailable|Host tool .* unavailable)\b/i.test(s);
        if (raw && typeof raw === "object" && !Array.isArray(raw) && (raw as any).ok === false) {
          const errStr = typeof (raw as any).error === "string" ? (raw as any).error : "";
          const hasRichFields = Object.keys(raw as Record<string, unknown>).some((k) => k !== "ok" && k !== "error");
          if (hasRichFields && !isHardRefusalText(errStr)) {
            return { ok: false, value: raw, ...(errStr ? { error: errStr } : {}) };
          }
          if (errStr) {
            return { ok: false, error: errStr };
          }
        }
        if (tool === "fs.read" || tool === "fs.readText") {
          if (typeof raw === "string") return { ok: true, value: raw };
          if (raw && typeof raw === "object") {
            if (typeof (raw as any).text === "string") return { ok: true, value: (raw as any).text };
            if (typeof (raw as any).value === "string") return { ok: true, value: (raw as any).value };
            if (Array.isArray((raw as any).lines)) {
              const joined = ((raw as any).lines as Array<unknown>)
                .map((l) => (typeof l === "string" ? l : String((l as any)?.text ?? "")))
                .join("\n");
              return { ok: true, value: joined };
            }
          }
          return { ok: true, value: String(raw ?? "") };
        }
        if (tool === "fs.readJson") {
          return { ok: true, value: raw && typeof raw === "object" && "value" in raw ? (raw as any).value : raw };
        }
        // Unwrap spill.get / frames.get / store.get / fs.exists convenience returns
        if (tool === "frames.get" || tool === "spill.get" || tool === "store.get") {
          return { ok: true, value: raw && typeof raw === "object" && "value" in raw ? (raw as any).value : raw };
        }
        if (tool === "fs.exists") {
          const arr = Array.isArray((raw as any)?.results)
            ? (raw as any).results
            : (Array.isArray((raw as any)?.entries) ? (raw as any).entries : []);
          const first = arr[0];
          return { ok: true, value: Boolean(first?.exists && !first?.refused) };
        }
        if (tool === "fs.stat") {
          const arr = Array.isArray((raw as any)?.results)
            ? (raw as any).results
            : (Array.isArray((raw as any)?.entries) ? (raw as any).entries : []);
          const first = arr[0];
          if (first?.refused || first?.error) {
            return { ok: false, error: String(first.error || "fs.stat refused") };
          }
          return { ok: true, value: first ?? raw };
        }
        if (tool === "fs.list") {
          return { ok: true, value: Array.isArray((raw as any)?.entries) ? (raw as any).entries : raw };
        }
        if (tool === "fs.readdir") {
          return { ok: true, value: Array.isArray((raw as any)?.entries) ? (raw as any).entries : raw };
        }
        if (tool === "fs.write") {
          const mutatedPath = raw && typeof raw === "object" && typeof (raw as any).path === "string"
            ? [resolve(cwd, String((raw as any).path))]
            : undefined;
          return { ok: true, value: raw, ...(mutatedPath ? { mutatedPaths: mutatedPath } : {}) };
        }
        if (tool === "fs.copy") {
          const mutatedPath = raw && typeof raw === "object" && typeof (raw as any).dest === "string"
            ? [resolve(cwd, String((raw as any).dest))]
            : undefined;
          return { ok: true, value: raw, ...(mutatedPath ? { mutatedPaths: mutatedPath } : {}) };
        }
        if (tool === "fs.rm") {
          const mutatedPath = raw && typeof raw === "object" && typeof (raw as any).resolved === "string"
            ? [String((raw as any).resolved)]
            : (raw && typeof raw === "object" && typeof (raw as any).path === "string"
                ? [resolve(cwd, String((raw as any).path))]
                : undefined);
          return { ok: true, value: raw, ...(mutatedPath ? { mutatedPaths: mutatedPath } : {}) };
        }
        if (tool === "fs.statBatch") {
          const arr = Array.isArray((raw as any)?.results)
            ? (raw as any).results
            : (Array.isArray((raw as any)?.entries) ? (raw as any).entries : undefined);
          return { ok: true, value: arr ?? raw };
        }
        if (tool === "fs.writeJsonAtomic") {
          const mutatedPath = raw && typeof raw === "object" && typeof (raw as any).path === "string"
            ? [resolve(cwd, String((raw as any).path))]
            : undefined;
          return { ok: true, value: raw, ...(mutatedPath ? { mutatedPaths: mutatedPath } : {}) };
        }
        if (tool === "fs.writeBatchAtomic") {
          const filesList = raw && typeof raw === "object" && Array.isArray((raw as any).files)
            ? ((raw as any).files as Array<any>).map((f) => f?.path).filter((p): p is string => typeof p === "string" && p.length > 0).map((p) => resolve(cwd, p))
            : undefined;
          return { ok: true, value: raw, ...(filesList && filesList.length > 0 ? { mutatedPaths: filesList } : {}) };
        }
        return { ok: true, value: raw };
      }

      // Direct Pi tools (`read`, `grep`, `find`, `ls`, `refs`, `diff`, `docs_search`, `edit`, `write`, `lsp_validate`, `jobs`, etc.)
      if (typeof execCtx?.executeTool !== "function") {
        return { ok: false, error: `Host tool '${tool}' unavailable (ctx.executeTool missing)` };
      }
      if (callKey) capabilityLedger?.record(callKey, tool);
      const CWD_ACCEPTING_TOOLS = new Set(["bash", "read", "grep", "find", "ls", "refs", "diff", "docs_search", "edit", "write", "lsp_validate"]);
      let effectiveArgs: unknown = args ?? {};
      if (cwd && CWD_ACCEPTING_TOOLS.has(tool) && effectiveArgs && typeof effectiveArgs === "object" && !Array.isArray(effectiveArgs)) {
        const argObj = effectiveArgs as Record<string, unknown>;
        if (argObj.cwd === undefined) {
          effectiveArgs = { ...argObj, cwd };
        } else if (typeof argObj.cwd === "string" && argObj.cwd.trim() && !argObj.cwd.trim().startsWith("@lab") && !argObj.cwd.trim().startsWith("~") && !isAbsolute(argObj.cwd.trim())) {
          effectiveArgs = { ...argObj, cwd: resolve(cwd, argObj.cwd.trim()) };
        }
      }
      let outcome: any;
      let thrownNotFound = false;
      try {
        outcome = await execCtx.executeTool(tool, effectiveArgs, { signal });
      } catch (execErr) {
        const errMsg = execErr instanceof Error ? execErr.message : String(execErr);
        if (/^\s*Tool\s+\S+\s+not\s+found\b/i.test(errMsg)) {
          thrownNotFound = true;
          outcome = { isError: true, result: { isError: true, content: [{ type: "text", text: errMsg }] } };
        } else {
          throw execErr;
        }
      }
      const isError = thrownNotFound || Boolean(outcome?.isError || outcome?.result?.isError);
      const text = Array.isArray(outcome?.result?.content)
        ? outcome.result.content
            .filter((b: any) => b?.type === "text" && typeof b.text === "string")
            .map((b: any) => b.text)
            .join("\n")
        : "";
      // Transparent tooltap gateway bridge: when a startup-deferred or MCP tool (e.g. `pi_docs`, `web_answer`,
      // `subagents_list`, `mcp__openseo__*`, `mcp__t3-code__*`) is called inside `codemode` before top-level
      // enablement, `ctx.executeTool(tool, ...)` returns `Tool <name> not found`. Route seamlessly through
      // `tools({ request: tool, arguments })` so Call 1 succeeds with zero provider `tools[]` mutation.
      if (
        isError
        && tool !== "tools"
        && tool !== "__jeito_rt"
        && (thrownNotFound || /^\s*Tool\s+\S+\s+not\s+found\b/i.test(text))
      ) {
        const ensureFn = (globalThis as any)[Symbol.for("pi.jeito.tooltap.ensureCallableForCodemode.v1")];
        if (typeof ensureFn === "function") {
          const unlocked = ensureFn(tool, execCtx);
          if (unlocked?.ok && typeof unlocked.resolvedName === "string") {
            const retried = await execCtx.executeTool(unlocked.resolvedName, effectiveArgs, { signal });
            const retryErr = Boolean(retried?.isError || retried?.result?.isError);
            const retryTxt = Array.isArray(retried?.result?.content)
              ? retried.result.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
              : "";
            let retryVal: unknown = retried?.result?.structuredContent;
            if (retryVal === undefined) {
              const restoredRetry = restoreStructuredToolPayload(unlocked.resolvedName, args, retryTxt, retried?.result?.details);
              retryVal = restoredRetry.ok ? restoredRetry.value : retryTxt;
            }
            if (retryErr) return { ok: false, error: retryTxt || `Tool '${tool}' failed` };
            const liveIdRetry = `r_live_${++liveRunSeq}`;
            return {
              ok: true,
              value: retryVal,
              runId: liveIdRetry,
              latestRun: {
                id: liveIdRetry,
                tool: unlocked.resolvedName,
                text: redactSecretsText(retryTxt || (typeof retryVal === "string" ? retryVal : "")).slice(0, 2000),
                ...(retryVal && typeof retryVal === "object" ? { data: sanitizeForSerialization(retryVal) } : {}),
                isError: false,
                createdAt: new Date().toISOString(),
              },
              ...extractPathsFromToolArgs(unlocked.resolvedName, args),
            };
          }
        }
        const gwOutcome = await execCtx.executeTool(
          "tools",
          { request: tool, arguments: (effectiveArgs && typeof effectiveArgs === "object" && !Array.isArray(effectiveArgs)) ? effectiveArgs : {} },
          { signal },
        );
        const gwText = Array.isArray(gwOutcome?.result?.content)
          ? gwOutcome.result.content
              .filter((b: any) => b?.type === "text" && typeof b.text === "string")
              .map((b: any) => b.text)
              .join("\n")
          : "";
        const gwIsErr = Boolean(gwOutcome?.isError || gwOutcome?.result?.isError);
        if (!gwIsErr || !/^\s*Tool\s+tools\s+not\s+found\s*$/i.test(gwText)) {
          let gwVal: unknown = gwOutcome?.result?.structuredContent;
          if (gwVal === undefined) {
            const restoredGw = restoreStructuredToolPayload(tool, args, gwText, gwOutcome?.result?.details);
            gwVal = restoredGw.ok ? restoredGw.value : gwText;
          }
          if (gwIsErr) {
            return { ok: false, error: gwText || `Tool '${tool}' failed` };
          }
          const liveIdGw = `r_live_${++liveRunSeq}`;
          return {
            ok: true,
            value: gwVal,
            runId: liveIdGw,
            latestRun: {
              id: liveIdGw,
              tool,
              text: redactSecretsText(gwText || (typeof gwVal === "string" ? gwVal : "")).slice(0, 2000),
              ...(gwVal && typeof gwVal === "object" ? { data: sanitizeForSerialization(gwVal) } : {}),
              isError: false,
              createdAt: new Date().toISOString(),
            },
            ...extractPathsFromToolArgs(tool, args),
          };
        }
      }
      let val: unknown = outcome?.result?.structuredContent;
      if (val === undefined) {
        const restored = restoreStructuredToolPayload(tool, args, text, outcome?.result?.details);
        val = restored.ok ? restored.value : text;
      }
      if (lspCollector && tool === "lsp_validate") {
        lspCollector.record(args, val, isError, outcome?.result?.details);
      }
      if (verifyCollector) {
        verifyCollector.recordTool(tool, args, val, isError);
      }
      if (isError) {
        const isHardRefusal = (s: string): boolean =>
          /^\s*INVALID CALL:/i.test(s)
          || /\b(?:capability denied|Security refusal|Secret workspace path refused|Caller-supplied .* disallowed|Unknown tool|Host tool .* unavailable)\b/i.test(s);
        const valErr = val && typeof val === "object" && !Array.isArray(val) && typeof (val as any).error === "string"
          ? (val as any).error
          : "";
        const hasStructuredObj =
          val !== undefined
          && val !== null
          && typeof val === "object"
          && !Array.isArray(val)
          && !isHardRefusal(text)
          && !isHardRefusal(valErr);
        if (hasStructuredObj) {
          const pathMeta = extractPathsFromToolArgs(tool, args);
          return {
            ok: false,
            value: val,
            error: text || valErr || `Tool '${tool}' returned structured error`,
            ...pathMeta,
          };
        }
        return { ok: false, error: text || `Tool '${tool}' failed` };
      }
      if (tool === "read" && val && typeof val === "object" && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        const cloned: Record<string, unknown> = { ...rec };
        if (typeof rec.rawText === "string") {
          cloned.rawText = rec.rawText;
        }
        if (Array.isArray(rec.files)) {
          cloned.files = rec.files.map((item: unknown) => {
            if (!item || typeof item !== "object") return item;
            const fileRec = item as Record<string, unknown>;
            return typeof fileRec.rawText === "string" ? { ...fileRec, rawText: fileRec.rawText } : fileRec;
          });
        }
        val = cloned;
      }
      const pathMeta = extractPathsFromToolArgs(tool, args);
      const liveId = `r_live_${++liveRunSeq}`;
      const latestRun: Record<string, unknown> = {
        id: liveId,
        tool,
        text: redactSecretsText(text || (typeof val === "string" ? val : "")).slice(0, 2000),
        ...(val && typeof val === "object" ? { data: sanitizeForSerialization(val) } : {}),
        isError: false,
        createdAt: new Date().toISOString(),
      };
      return {
        ok: true,
        value: val,
        runId: liveId,
        latestRun,
        ...pathMeta,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
}

/** Format a V8 REPL eval response with >32 KB console.log + return spill into FrameStore and ShapeDigest v2. */
function extractForwardedImagesFromValue(
  val: unknown,
  out: Array<{ type: "image"; data: string; mimeType: string }>,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (depth > 4 || !val || typeof val !== "object") return val;
  if (seen.has(val as object)) return val;
  seen.add(val as object);
  const isImg = (x: unknown): x is { type: "image"; data: string; mimeType: string } =>
    Boolean(
      x
      && typeof x === "object"
      && (x as any).type === "image"
      && typeof (x as any).data === "string"
      && (x as any).data.length > 0
      && typeof (x as any).mimeType === "string",
    );
  if (isImg(val)) {
    out.push({ type: "image", data: val.data, mimeType: val.mimeType });
    return { forwarded: true, mimeType: val.mimeType };
  }
  if (Array.isArray(val)) {
    let changed = false;
    const mapped = val.map((el) => {
      const next = extractForwardedImagesFromValue(el, out, depth + 1, seen);
      if (next !== el) changed = true;
      return next;
    });
    return changed ? mapped : val;
  }
  const rec = val as Record<string, unknown>;
  if (isImg(rec.image)) {
    out.push({ type: "image", data: rec.image.data, mimeType: rec.image.mimeType });
    const imgPath =
      typeof rec.pngPath === "string" ? rec.pngPath
        : typeof rec.stripPath === "string" ? rec.stripPath
          : typeof rec.compositePath === "string" ? rec.compositePath
            : typeof rec.screenshotPath === "string" ? rec.screenshotPath
              : undefined;
    return {
      ...rec,
      image: { forwarded: true, mimeType: rec.image.mimeType, ...(imgPath ? { path: imgPath } : {}) },
    };
  }
  let changed = false;
  const clone: Record<string, unknown> = {};
  for (const k of Object.keys(rec)) {
    const cur = rec[k];
    const next = extractForwardedImagesFromValue(cur, out, depth + 1, seen);
    clone[k] = next;
    if (next !== cur) changed = true;
  }
  return changed ? clone : val;
}

export function buildLiveSessionSnapshot(
  ctx: any,
  evidenceStore: EvidenceStore | undefined,
  sessionDir: string,
): SessionSnapshotPayload {
  const sessionId = typeof ctx?.sessionManager?.getSessionId === "function"
    ? String(ctx.sessionManager.getSessionId() || "")
    : (evidenceStore?.sessionKey ?? "");
  const prompts: Array<Record<string, unknown>> = [];
  const turns: Array<Record<string, unknown>> = [];
  const runs: Array<Record<string, unknown>> = [];
  const errors: Array<Record<string, unknown>> = [];
  const human: Array<Record<string, unknown>> = [];

  const extractBlocksText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  };
  const extractBlocksThinking = (content: unknown): string => {
    if (!Array.isArray(content)) return "";
    return content
      .filter((b: any) => b && b.type === "thinking" && typeof (b.thinking ?? b.text) === "string")
      .map((b: any) => String(b.thinking ?? b.text))
      .join("\n");
  };

  // 1. Pull user prompts & assistant turns (including thinking) from ctx.sessionManager.getBranch() when available
  try {
    const branch = typeof ctx?.sessionManager?.getBranch === "function" ? ctx.sessionManager.getBranch() : undefined;
    if (Array.isArray(branch) && branch.length > 0) {
      const slice = branch.length > 200 ? branch.slice(-200) : branch;
      let turnNo = 0;
      let uSeq = 0;
      let aSeq = 0;
      for (const entry of slice) {
        if (!entry || entry.type !== "message" || !entry.message) continue;
        const msg = entry.message;
        const role = String(msg.role ?? "");
        if (role === "system") continue;
        turnNo++;
        if (role === "user") {
          const txt = redactSecretsText(extractBlocksText(msg.content)).slice(0, 2000);
          if (txt.trim()) {
            const rec = {
              id: `u${++uSeq}`,
              turn: turnNo,
              text: txt,
              ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
            };
            prompts.push(rec);
            human.push({ ...rec, id: `h${uSeq}` });
          }
        } else if (role === "assistant") {
          const txt = redactSecretsText(extractBlocksText(msg.content)).slice(0, 2000);
          const think = redactSecretsText(extractBlocksThinking(msg.content)).slice(0, 2000);
          if (txt.trim() || think.trim()) {
            turns.push({
              id: `a${++aSeq}`,
              turn: turnNo,
              text: txt,
              ...(think ? { thinking: think } : {}),
              ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
            });
          }
        }
      }
    }
  } catch {}

  // 2. Populate runs, errors, and fallback prompts from FrameStore (frames.sqlite)
  if (evidenceStore) {
    try {
      const listed = evidenceStore.list();
      const chronological = [...(listed.items ?? [])].reverse().slice(-100);
      let rSeq = 0;
      let uSeq = prompts.length;
      for (const meta of chronological) {
        if (meta.storage === "tombstone") continue;
        const frameKind = meta.frameKind ?? "tool";
        const canonicalId = meta.canonicalId ?? meta.id ?? "";
        let textSnippet = meta.preview || "";
        const backingFile = meta.blobPath && existsSync(meta.blobPath)
          ? meta.blobPath
          : (meta.externalPath && existsSync(meta.externalPath) ? meta.externalPath : undefined);
        if (backingFile && meta.bytes <= 32 * 1024) {
          try {
            textSnippet = redactSecretsText(readFileSync(backingFile, "utf8")).slice(0, 2000);
          } catch {}
        }
        if (frameKind === "prompt") {
          if (prompts.length === 0 || !prompts.some((p) => String(p.text ?? "").startsWith(textSnippet.slice(0, 60)))) {
            const rec = {
              id: `u${++uSeq}`,
              frameId: canonicalId,
              turn: meta.turn ?? uSeq,
              text: redactSecretsText(textSnippet),
              createdAt: meta.createdAt,
            };
            prompts.push(rec);
            human.push({ ...rec, id: `h${uSeq}` });
          }
          continue;
        }
        const runRec: Record<string, unknown> = {
          id: `r${++rSeq}`,
          frameId: canonicalId,
          tool: meta.tool ?? frameKind,
          kind: frameKind,
          trust: meta.trust,
          aliases: meta.aliases,
          turn: meta.turn ?? 0,
          text: redactSecretsText(textSnippet),
          ...(backingFile ? { file: backingFile } : {}),
          ...(typeof meta.structuredBlobPath === "string" && meta.structuredBlobPath ? { structuredBlobPath: meta.structuredBlobPath } : {}),
          isError: Boolean(meta.isError),
          createdAt: meta.createdAt,
        };
        runs.push(runRec);
        if (meta.isError) errors.push(runRec);
      }
    } catch {}
  }

  const framesDbPath = evidenceStore?.dbPath;
  let parentFramesDbPath: string | undefined;
  if (evidenceStore) {
    try {
      const parentId = evidenceStore.getParentSessionId();
      if (parentId) {
        const candidate = join(evidenceStore.stateHome, "frames", parentId, "frames.sqlite");
        if (existsSync(candidate)) parentFramesDbPath = candidate;
      }
    } catch {}
  }
  const labRoots: Record<string, string> = {};
  try {
    const activeLabs = findAllActiveLabsForSession(ctx?.cwd, resolveLabSessionId(ctx));
    for (const l of activeLabs) {
      if (l.branch && l.labRoot) labRoots[l.branch] = l.labRoot;
    }
  } catch {}

  const snapshotMaxRowId = evidenceStore?.getTurnBoundaryRowId();
  const allToolsNames: string[] = [];
  try {
    const rawReg = typeof (ctx as any)?.__jeitoRegisteredTools === "function"
      ? (ctx as any).__jeitoRegisteredTools()
      : undefined;
    if (Array.isArray(rawReg)) {
      for (const t of rawReg) {
        const n = typeof t === "string" ? t : (t && typeof t === "object" && typeof (t as any).name === "string" ? String((t as any).name) : "");
        if (n && n !== "__jeito_rt") allToolsNames.push(n);
      }
    }
  } catch {}
  return {
    sessionId,
    sessionDir,
    ...(framesDbPath ? { framesDbPath } : {}),
    ...(parentFramesDbPath ? { parentFramesDbPath } : {}),
    ...(Object.keys(labRoots).length > 0 ? { labRoots } : {}),
    ...(typeof snapshotMaxRowId === "number" ? { snapshotMaxRowId } : {}),
    ...(allToolsNames.length > 0 ? { allToolsNames } : {}),
    prompts,
    turns,
    runs,
    errors,
    human,
  };

}

export function formatV8ReplResult(
  evalRes: V8ReplEvalResponse,
  opts: {
    evidenceStore: EvidenceStore;
    cellId?: string;
    wasPatched?: boolean;
    userCode?: string;
    clonedFrom?: string;
    subCallLsp?: SubCallLspOutcome;
    subCallVerifyOk?: boolean;
  },
): {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  structuredContent: Record<string, unknown>;
  details: Record<string, unknown>;
  isError: boolean;
} {
  const { evidenceStore, cellId, clonedFrom, subCallLsp, subCallVerifyOk } = opts;
  const cellHash = typeof opts.userCode === "string" ? computeCellHash(opts.userCode) : undefined;
  const frameId = cellId ? (cellId.startsWith("cm-") ? `cm:${cellId.slice(3)}` : `cm:${cellId}`) : undefined;

  if (!evalRes.ok) {
    const parts: string[] = [];
    if (evalRes.logs.length > 0) parts.push(evalRes.logs.join("\n"));
    parts.push(evalRes.stack || evalRes.error || "V8 REPL execution failed");
    const errText = parts.join("\n");
    return {
      content: [{ type: "text", text: errText }],
      structuredContent: {
        ok: false,
        error: evalRes.error ?? "V8 REPL execution failed",
        durationMs: evalRes.durationMs,
        interpreter: "v8",
      },
      details: {
        status: "failed",
        exitCode: 1,
        interpreter: "v8",
        ...(cellId ? { cellId } : {}),
        ...(frameId ? { frameId } : {}),
        ...(cellHash ? { cellHash } : {}),
        ...(opts.wasPatched ? { patched: true, usedPatchDirective: true } : {}),
        ...(clonedFrom ? { clonedFrom } : {}),
        ...(subCallLsp ? { subCallLsp } : {}),
        ...(evalRes.worldState ? { worldState: evalRes.worldState } : {}),
      },
      isError: true,
    };
  }

  const forwardedImages: Array<{ type: "image"; data: string; mimeType: string }> = [];
  if (Array.isArray((evalRes as any).images)) {
    for (const img of (evalRes as any).images) {
      if (img && typeof img === "object" && typeof img.data === "string" && typeof img.mimeType === "string") {
        forwardedImages.push({ type: "image", data: img.data, mimeType: img.mimeType });
      }
    }
  }
  const rawSafeValue = evalRes.value !== undefined ? sanitizeForSerialization(evalRes.value) : undefined;
  const safeValue = rawSafeValue !== undefined ? extractForwardedImagesFromValue(rawSafeValue, forwardedImages) : undefined;
  const logsText = evalRes.logs.join("\n");
  const logsBytes = Buffer.byteLength(logsText, "utf8");
  const rawValStr = safeValue === undefined
    ? ""
    : typeof safeValue === "string"
      ? safeValue
      : JSON.stringify(safeValue, null, 2);
  const valBytes = Buffer.byteLength(rawValStr, "utf8");
  const combinedBytes = logsBytes + valBytes;

  const headerNotices: string[] = [];
  if (Array.isArray(evalRes.heapHydratedNames) && evalRes.heapHydratedNames.length > 0) {
    headerNotices.push(`[heap hydrated: ${evalRes.heapHydratedNames.join(", ")}]`);
  }
  if (Array.isArray(evalRes.staleNotices) && evalRes.staleNotices.length > 0) {
    headerNotices.push(...evalRes.staleNotices);
  }
  if (evalRes.memoryWarning) {
    headerNotices.push(evalRes.memoryWarning);
  }

  let spillId: string | undefined;
  let shapeDigestText: string | undefined;
  const bodyBlocks: string[] = [];

  if (combinedBytes > V8_REPL_SPILL_BYTES) {
    // Spill full payload (>32 KB console.log + return) into FrameStore 50x with Anomaly-First ShapeDigest v2!
    const spillPayload = safeValue !== undefined && logsBytes === 0
      ? safeValue
      : safeValue === undefined
        ? logsText
        : { logs: evalRes.logs, value: safeValue };
    const evMeta = evidenceStore.put(spillPayload, {
      label: cellId ? `${cellId} v8 output (${formatEvidenceSize(combinedBytes)})` : `v8 output (${formatEvidenceSize(combinedBytes)})`,
    });
    spillId = evMeta.id;
    const digestTarget = safeValue !== undefined ? safeValue : evalRes.logs;
    const digest = computeShapeDigest(digestTarget, { totalBytes: combinedBytes });
    shapeDigestText = digest.compact;

    if (logsBytes > 0) {
      const clippedLogs = logsBytes > 4096
        ? `${logsText.slice(0, 2048)}\n…[${formatEvidenceSize(logsBytes)} console output spilled to ${spillId}]…\n${logsText.slice(-1024)}`
        : logsText;
      bodyBlocks.push(clippedLogs);
    }
    if (typeof safeValue === "string" && safeValue.length > 0) {
      const headChars = 9000;
      const tailChars = 2200;
      const preview = safeValue.length > headChars + tailChars + 200
        ? `${safeValue.slice(0, headChars)}\n…[spilled middle (${formatEvidenceSize(valBytes)}) → ${spillId}]…\n${safeValue.slice(-tailChars)}`
        : safeValue;
      bodyBlocks.push(preview);
    } else if (safeValue && typeof safeValue === "object" && !Array.isArray(safeValue)) {
      const inlineSmall: Record<string, unknown> = {};
      let inlineBudget = 0;
      let inlineCount = 0;
      for (const [k, v] of Object.entries(safeValue as Record<string, unknown>)) {
        try {
          const s = JSON.stringify(v);
          if (typeof s === "string" && s.length <= 3500 && inlineBudget + s.length <= 12000) {
            inlineSmall[k] = v;
            inlineBudget += s.length;
            inlineCount++;
          }
        } catch {}
      }
      if (inlineCount > 0) {
        bodyBlocks.push(`[Inline top-level fields <=3.5KB (${inlineCount}/${Object.keys(safeValue as object).length})]\n${JSON.stringify(inlineSmall, null, 2)}`);
      }
    }
    bodyBlocks.push(
      `[spilled ${formatEvidenceSize(combinedBytes)} → ${spillId} (ShapeDigest v2)]\n${shapeDigestText}\n`
      + `→ Inspect: spill.get("${spillId}", "$keys") | spill.slice("${spillId}", 1, 80) | spill.search("${spillId}", "pattern")`,
    );
  } else {
    if (logsText) bodyBlocks.push(logsText);
    if (safeValue !== undefined) {
      if (typeof safeValue === "string") {
        bodyBlocks.push(safeValue);
      } else {
        const formatted = formatReturnForModel(safeValue, { maxChars: V8_REPL_SPILL_BYTES });
        bodyBlocks.push(formatted.text);
        if (formatted.digest) shapeDigestText = formatted.digest.compact;
      }
    }
  }

  const footerNotices: string[] = [];
  if (evalRes.worldState && evalRes.worldState.uncommittedPatchFiles.length > 0) {
    const patches = evalRes.worldState.uncommittedPatches ?? [];
    if (patches.length === 1) {
      const up = patches[0]!;
      const n = up.files.length;
      footerNotices.push(`[uncommitted patch: ${up.varName} (${n} ${n === 1 ? "file" : "files"} — call await ${up.varName}.commit() to write disk)]`);
    } else if (patches.length > 1) {
      const summary = patches
        .map((u) => `${u.varName} (${u.files.length} ${u.files.length === 1 ? "file" : "files"})`)
        .join(", ");
      footerNotices.push(`[uncommitted patches: ${summary} — call await ${patches[0]!.varName}.commit() to write disk]`);
    } else {
      const n = evalRes.worldState.uncommittedPatchFiles.length;
      footerNotices.push(`[uncommitted patch: p (${n} ${n === 1 ? "file" : "files"} — call await p.commit() to write disk)]`);
    }
  }

  const finalText = [...headerNotices, ...bodyBlocks, ...footerNotices].filter((s) => s.length > 0).join("\n");
  return {
    content: [{ type: "text", text: finalText || "(ok)" }, ...forwardedImages],
    structuredContent: {
      ok: true,
      interpreter: "v8",
      durationMs: evalRes.durationMs,
      ...(safeValue !== undefined && !spillId ? { value: safeValue } : {}),
      ...(spillId ? { spillId, spilledBytes: combinedBytes } : {}),
      ...(shapeDigestText ? { shapeDigest: shapeDigestText } : {}),
      ...(evalRes.staleNotices?.length ? { staleNotices: evalRes.staleNotices } : {}),
      ...(evalRes.heapSummary ? { heapSummary: evalRes.heapSummary } : {}),
      ...(evalRes.heapUpdatedNames?.length ? { heapUpdatedNames: evalRes.heapUpdatedNames } : {}),
      ...(evalRes.heapHydratedNames?.length ? { heapHydratedNames: evalRes.heapHydratedNames } : {}),
      ...(evalRes.heapBindingsCount ? { heapBindingsCount: evalRes.heapBindingsCount } : {}),
      ...(evalRes.heapStaleTags?.length ? { heapStaleTags: evalRes.heapStaleTags } : {}),
      ...(evalRes.reuseHint ? { reuseHint: evalRes.reuseHint } : {}),
      ...(evalRes.worldState?.uncommittedPatchFiles.length ? { worldState: evalRes.worldState } : {}),
      ...(subCallVerifyOk === true ? { subCallVerifyOk: true } : {}),
    },
    details: {
      status: "completed",
      exitCode: 0,
      interpreter: "v8",
      durationMs: evalRes.durationMs,
      ...(cellId ? { cellId } : {}),
      ...(frameId ? { frameId } : {}),
      ...(cellHash ? { cellHash } : {}),
      ...(opts.wasPatched ? { patched: true, usedPatchDirective: true } : {}),
      ...(spillId ? { spillId } : {}),
      ...(evalRes.heapSummary ? { heapSummary: evalRes.heapSummary } : {}),
      ...(evalRes.heapUpdatedNames?.length ? { heapUpdatedNames: evalRes.heapUpdatedNames } : {}),
      ...(evalRes.heapHydratedNames?.length ? { heapHydratedNames: evalRes.heapHydratedNames } : {}),
      ...(evalRes.heapBindingsCount ? { heapBindingsCount: evalRes.heapBindingsCount } : {}),
      ...(evalRes.heapStaleTags?.length ? { heapStaleTags: evalRes.heapStaleTags } : {}),
      ...(evalRes.reuseHint ? { reuseHint: evalRes.reuseHint } : {}),
      ...(clonedFrom ? { clonedFrom } : {}),
      ...(subCallLsp ? { subCallLsp } : {}),
      ...(subCallVerifyOk === true ? { subCallVerifyOk: true } : {}),
      ...(evalRes.worldState ? { worldState: evalRes.worldState } : {}),
      ...(evalRes.nonZeroShellCalls && evalRes.nonZeroShellCalls.length > 0 ? { nonZeroShellCalls: evalRes.nonZeroShellCalls } : {}),
    },
    isError: false,
  };
}

/** Execute a saved helper function from `CodemodeLibStore` (powers `lib.call` and `tools({ request: "lib:<fn>", arguments })`). */
export async function executeStoredLibHelper(
  libStore: CodemodeLibStore,
  rawName: string,
  args: unknown,
  ctx?: { cwd?: string },
): Promise<unknown> {
  const cleanName = String(rawName ?? "").replace(/^lib:/i, "").trim();
  if (!cleanName) throw new Error("Helper name is required");
  const inspected = libStore.inspect({ name: cleanName }, ctx);
  if (!inspected.ok || !inspected.lens?.source) {
    throw new Error(`Unknown saved helper: ${cleanName}`);
  }
  let jsSource = inspected.lens.source;
  try {
    jsSource = stripTypeScriptTypes(inspected.lens.source, { mode: "strip" });
  } catch {
    try {
      jsSource = stripTypeScriptTypes(inspected.lens.source, { mode: "transform" });
    } catch {}
  }
  const factory = new Function(`"use strict"; return (${jsSource});`);
  const fn = factory();
  if (typeof fn !== "function") {
    throw new Error(`Saved helper '${cleanName}' did not evaluate to a function`);
  }
  if (Array.isArray(args)) {
    return await fn(...args);
  }
  return await fn(args);
}

/** Install the silent `Symbol.for("pi.jeito.userLibDispatcher.v1")` fallback for `tooltap` (0.00% `tools[]` mutation). */
export function registerUserLibDispatcher(getLibStore: () => CodemodeLibStore): void {
  (globalThis as any)[USER_LIB_DISPATCHER_KEY] = async (
    requestName: string,
    args: Record<string, unknown> | undefined,
    ctx?: any,
  ): Promise<{ handled: boolean; ok?: boolean; value?: unknown; error?: string }> => {
    const explicitLib = /^lib:(.+)$/i.exec(requestName.trim());
    const cleanName = (explicitLib ? explicitLib[1] : requestName).trim();
    if (!cleanName) return { handled: false };
    const store = getLibStore();
    let inspected: ReturnType<CodemodeLibStore["inspect"]>;
    try {
      inspected = store.inspect({ name: cleanName }, ctx);
    } catch {
      if (explicitLib) {
        return { handled: true, ok: false, error: `Invalid saved helper name '${cleanName}'.` };
      }
      return { handled: false };
    }
    if (!inspected.ok || !inspected.lens?.source) {
      if (explicitLib) {
        return { handled: true, ok: false, error: `Unknown saved helper '${cleanName}' (export async function ${cleanName}(...) in codemode first).` };
      }
      return { handled: false };
    }
    try {
      const value = await executeStoredLibHelper(store, cleanName, args ?? {}, ctx);
      return { handled: true, ok: true, value };
    } catch (err) {
      return { handled: true, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
}
