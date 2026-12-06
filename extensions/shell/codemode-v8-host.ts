// Host-side bridge & ShapeDigest v2 formatter connecting the persistent Node 24 V8 `replMode: true`
// worker (`V8ReplClient`) to every `main @ 223a789` organ (`probe.*`, `verify.*`, `tx.*`, `refactor.*`,
// `git.*`, `gh.*`, `fs.*`, `frames.*`, `spill.*`, `lib.*`, `sessions.*`, `intent.*`, `ego.*`, `s1.*`,
// `FrameStore 50x`, and Pi tools) with >32 KB console.log + return spill into FrameStore.
import { stripTypeScriptTypes } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type EvidenceStore, formatEvidenceSize } from "./codemode-evidence.ts";
import type { CodemodeLibStore } from "./codemode-lib.ts";
import { computeCellHash } from "./codemode-patch.ts";
import { checkBridgeOpCapability, restoreStructuredToolPayload } from "./codemode-node-bridge.ts";
import { evaluateProbe, normalizeProbeCallArgs } from "./codemode-resilient-loader.ts";
import { executeHostS1Op } from "./codemode-s1-fallback.ts";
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
  const arr = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
  const a0 = arr[0];
  const a1 = arr[1];
  const a2 = arr[2];
  const obj0 = a0 && typeof a0 === "object" && !Array.isArray(a0) ? (a0 as Record<string, unknown>) : undefined;
  const obj1 = a1 && typeof a1 === "object" && !Array.isArray(a1) ? (a1 as Record<string, unknown>) : undefined;
  const obj2 = a2 && typeof a2 === "object" && !Array.isArray(a2) ? (a2 as Record<string, unknown>) : undefined;

  // git.* -> git_query
  if (op.startsWith("git.")) {
    const action = op.slice(4);
    if (action === "log" && typeof a0 === "number") return { bridgeOp: "git_query", payload: { action: "log", limit: a0, ...(obj1 ?? {}) } };
    if (action === "show") return { bridgeOp: "git_query", payload: { action: "show", rev: String(a0 ?? "HEAD"), ...(obj1 ?? {}) } };
    if (action === "blame") {
      const extra = obj1 ?? { ...(a1 !== undefined ? { startLine: a1 } : {}), ...(a2 !== undefined ? { endLine: a2 } : {}) };
      return { bridgeOp: "git_query", payload: { action: "blame", path: String(a0 ?? ""), ...extra } };
    }
    if (action === "status" && typeof a0 === "string") return { bridgeOp: "git_query", payload: { action: "status", scope: a0 } };
    if (action === "diff" && typeof a0 === "string") return { bridgeOp: "git_query", payload: { action: "diff", path: a0 } };
    return { bridgeOp: "git_query", payload: { action: action.toLowerCase(), ...(obj0 ?? {}) } };
  }

  // gh.* -> gh_query
  if (op.startsWith("gh.")) {
    const action = op.slice(3);
    return { bridgeOp: "gh_query", payload: { action, ...(obj0 ?? (a0 !== undefined ? { target: a0 } : {})) } };
  }

  // fs.*
  if (op === "fs.read" || op === "fs.readText") {
    return { bridgeOp: "fs.read", payload: typeof a0 === "string" ? { path: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "fs.readJson" || op === "fs.readLines" || op === "fs.readJsonl") {
    return { bridgeOp: op, payload: typeof a0 === "string" ? { path: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "fs.statBatch") {
    return { bridgeOp: "fs.statBatch", payload: Array.isArray(a0) ? { paths: a0 } : (obj0 ?? {}) };
  }
  if (op === "fs.stat" || op === "fs.exists") {
    return { bridgeOp: "fs.statBatch", payload: { paths: [String(a0 ?? "")] } };
  }
  if (op === "fs.writeJsonAtomic") {
    return { bridgeOp: "fs.writeJsonAtomic", payload: obj0 ?? {} };
  }
  if (op === "fs.writeBatchAtomic") {
    return { bridgeOp: "fs.writeBatchAtomic", payload: obj0 ?? {} };
  }
  if (op === "ws.saveTool") {
    return { bridgeOp: "ws.saveTool", payload: obj0 ?? {} };
  }

  // frames.* / spill.*
  if (op === "frames.get" || op === "spill.get") {
    if (typeof a0 === "string") {
      if (obj1) return { bridgeOp: "spill.get", payload: { id: a0, opts: obj1 } };
      return { bridgeOp: "spill.get", payload: { id: a0, ...(a1 !== undefined ? { path: a1 } : {}), ...(obj2 ? { opts: obj2 } : {}) } };
    }
    return { bridgeOp: "spill.get", payload: obj0 ?? {} };
  }
  if (op === "frames.slice" || op === "spill.slice") {
    const a3 = arr[3];
    return {
      bridgeOp: "spill.slice",
      payload: typeof a0 === "string"
        ? {
            id: a0,
            startLine: a1 ?? 1,
            ...(a2 !== undefined ? { endLine: a2 } : {}),
            ...(a3 !== undefined ? { fieldEndLine: a3 } : {}),
          }
        : (obj0 ?? {}),
    };
  }
  if (op === "frames.search" || op === "spill.search") {
    if (op === "frames.search" && (typeof a1 !== "string")) {
      return { bridgeOp: "frames.search", payload: typeof a0 === "string" ? { pattern: a0, opts: obj1 ?? {} } : (obj0 ?? {}) };
    }
    return { bridgeOp: "spill.search", payload: typeof a0 === "string" ? { id: a0, pattern: a1, opts: obj2 ?? {} } : (obj0 ?? {}) };
  }
  if (op === "frames.last") {
    return { bridgeOp: "frames.last", payload: typeof a0 === "string" ? { tool: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "frames.list" || op === "spill.list") {
    return { bridgeOp: "spill.list", payload: obj0 ?? {} };
  }
  if (op === "frames.put" || op === "spill.put") {
    return { bridgeOp: "spill.put", payload: { value: a0, ...(typeof a1 === "string" ? { label: a1 } : obj1 ?? {}) } };
  }
  if (op === "frames.pin") {
    return { bridgeOp: "frames.pin", payload: typeof a0 === "string" ? { summary: a0, opts: obj1 ?? {} } : (obj0 ?? {}) };
  }
  if (op === "frames.pins") {
    return { bridgeOp: "frames.pins", payload: { opts: obj0 ?? {} } };
  }
  if (op === "frames.pipe" || op === "spill.pipe") {
    return { bridgeOp: "frames.pipe", payload: typeof a0 === "string" ? { selector: a0, destPath: String(a1 ?? ""), ...(obj2 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "frames.bundle" || op === "spill.bundle") {
    return { bridgeOp: "spill.bundle", payload: obj0 ?? { header: a0, handles: a1, ...(obj2 ?? {}) } };
  }
  if (op === "frames.rank" || op === "spill.rank") {
    return {
      bridgeOp: "spill.rank",
      payload: typeof a0 === "string"
        ? { id: a0, rubric: String(a1 ?? ""), opts: typeof a2 === "number" ? { topK: a2 } : (obj2 ?? {}) }
        : (obj0 ?? {}),
    };
  }

  // probe.*
  if (op === "probe.test") {
    return { bridgeOp: "probe.test", payload: typeof a0 === "string" ? { code: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "probe.edit") {
    return { bridgeOp: "probe.edit", payload: typeof a0 === "string" ? { id: a0, patch: a1, runOpts: a2 } : (obj0 ?? {}) };
  }
  if (op === "probe.promote") {
    if (typeof a0 === "string" && typeof a1 === "string") {
      return { bridgeOp: "probe.promote", payload: { id: a0, destPath: a1, ...(obj2 ?? {}) } };
    }
    if (typeof a0 === "string") {
      return { bridgeOp: "probe.promote", payload: { id: "last", destPath: a0, ...(obj1 ?? {}) } };
    }
    return { bridgeOp: "probe.promote", payload: obj0 ?? {} };
  }
  if (op === "probe.why") {
    return {
      bridgeOp: "probe.why",
      payload: typeof a0 === "string" ? { cmd: a0, ...(obj1 ?? {}) } : { ...(obj0 ?? {}), ...(obj1 ?? {}) },
    };
  }
  if (op === "probe.diff") {
    return { bridgeOp: "probe.diff", payload: typeof a0 === "string" ? { target: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "probe.matrix") {
    return { bridgeOp: "probe.matrix", payload: typeof a0 === "string" ? { target: a0, factors: a1 ?? {}, ...(obj2 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "probe.save") {
    const src = typeof a1 === "function" ? Function.prototype.toString.call(a1) : String(a1 ?? "");
    return { bridgeOp: "probe.save", payload: typeof a0 === "string" ? { name: a0, source: src, ...(obj2 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "probe.remove") {
    return { bridgeOp: "probe.remove", payload: typeof a0 === "string" ? { name: a0 } : (obj0 ?? {}) };
  }
  if (op === "probe.runAll" || op === "probe.runSaved") {
    return { bridgeOp: "probe.runSaved", payload: obj0 ?? {} };
  }
  if (op === "probe.xray") {
    const known = new Set([
      "file", "line", "at", "runCmd", "cmd", "target", "args", "capture",
      "do", "cwd", "timeoutMs", "env", "cases", "compareWith", "labelA", "labelB",
    ]);
    let payload: Record<string, unknown>;
    if (typeof a0 === "function" || typeof a0 === "string") {
      const target = typeof a0 === "function" ? Function.prototype.toString.call(a0) : a0;
      const ex = obj2 ?? {};
      if (Array.isArray(a1)) {
        payload = { target, args: a1, ...ex };
      } else if (obj1) {
        if (obj1.cases && typeof obj1.cases === "object") {
          payload = { target, ...obj1, ...ex };
        } else {
          const ks = Object.keys(obj1);
          if (!ks.some((k) => known.has(k)) && ks.length >= 2 && ks.every((k) => Array.isArray(obj1[k]))) {
            payload = { target, cases: obj1, ...ex };
          } else if (ks.some((k) => known.has(k))) {
            payload = { target, ...obj1, ...ex };
          } else {
            payload = { target, args: [obj1], ...ex };
          }
        }
      } else if (a1 !== undefined) {
        payload = { target, args: [a1], ...ex };
      } else {
        payload = { target, args: [], ...ex };
      }
    } else {
      payload = obj0 ? { ...obj0 } : {};
      if (typeof payload.target === "function") payload.target = Function.prototype.toString.call(payload.target);
    }
    return { bridgeOp: "probe.xray", payload };
  }

  // ego.*
  if (op === "ego.run") {
    return { bridgeOp: "ego.run", payload: typeof a0 === "string" ? { code: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "ego.tabGoto") {
    return {
      bridgeOp: "ego.tabGoto",
      payload: typeof a0 === "string" ? { tab: a0, url: String(a1 ?? ""), ...(obj2 ?? {}) } : (obj0 ?? {}),
    };
  }
  if (op === "ego.tabAudit") {
    return {
      bridgeOp: "ego.tabAudit",
      payload: typeof a0 === "string" ? { tab: a0, ...(obj1 ?? {}) } : (obj0 ?? {}),
    };
  }
  if (op === "ego.tabEval") {
    return {
      bridgeOp: "ego.tabEval",
      payload: typeof a0 === "string" ? { tab: a0, code: String(a1 ?? ""), ...(obj2 ?? {}) } : (obj0 ?? {}),
    };
  }
  if (op === "ego.tabClickText") {
    return {
      bridgeOp: "ego.tabClickText",
      payload: typeof a0 === "string" ? { tab: a0, text: String(a1 ?? ""), ...(obj2 ?? {}) } : (obj0 ?? {}),
    };
  }
  if (op === "ego.act") {
    return { bridgeOp: "ego.act", payload: typeof a0 === "string" ? { ref: a0, action: a1, ...(obj2 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "ego.actSequence") {
    return { bridgeOp: "ego.actSequence", payload: Array.isArray(a0) ? { steps: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }

  // lib.*
  if (op === "lib.save") {
    const src = typeof a1 === "function" ? Function.prototype.toString.call(a1) : String(a1 ?? "");
    return {
      bridgeOp: "lib.save",
      payload: typeof a0 === "string"
        ? { name: a0, source: src, doc: typeof a2 === "string" ? a2 : "", ...(arr[3] && typeof arr[3] === "object" ? (arr[3] as Record<string, unknown>) : {}) }
        : (obj0 ?? {}),
    };
  }
  if (op === "lib.inspect" || op === "lib.remove") {
    return { bridgeOp: op, payload: typeof a0 === "string" ? { name: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }

  // sessions.*
  if (op === "sessions.digest" || op === "sessions.errors" || op === "sessions.turns" || op === "sessions.peek" || op === "sessions.xray") {
    return { bridgeOp: op, payload: typeof a0 === "string" ? { target: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }

  // intent.*
  if (op === "intent.why") {
    return { bridgeOp: op, payload: typeof a0 === "string" ? { target: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "intent.record" || op === "intent.assumption") {
    return { bridgeOp: op, payload: typeof a0 === "string" ? { summary: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }

  // verify.race
  if (op === "verify.race") {
    const o = obj1 ?? {};
    const base: Record<string, unknown> =
      typeof a0 === "string"
        ? { cmd: a0, command: a0 }
        : (obj0 ?? {});
    const rawSched = (o.schedule && typeof o.schedule === "object" ? (o.schedule as Record<string, unknown>) : {});
    const sched: Record<string, unknown> = {
      actors: o.actors ?? base.actors ?? 4,
      schedules: o.schedules ?? base.schedules ?? 8,
      stallThresholdMs: o.stallThresholdMs ?? base.stallThresholdMs ?? 100,
      ...(o.actorTimeoutMs !== undefined || base.actorTimeoutMs !== undefined
        ? { actorTimeoutMs: o.actorTimeoutMs ?? base.actorTimeoutMs }
        : {}),
      ...rawSched,
    };
    return { bridgeOp: "verify.test", payload: { ...base, ...o, schedule: sched } };
  }

  // refactor.rename / refactor.renameSymbol / refactor.moveFile
  if (op === "refactor.rename" || op === "refactor.renameSymbol") {
    if (obj0) return { bridgeOp: "refactor.renameSymbol", payload: { ...obj0 } };
    const raw = String(a0 ?? "");
    const lineMatch = /^(.+):(\d+)$/.exec(raw);
    if (lineMatch) {
      return {
        bridgeOp: "refactor.renameSymbol",
        payload: { path: lineMatch[1], line: Number(lineMatch[2]), newName: String(a1 ?? ""), ...(obj2 ?? {}) },
      };
    }
    const symMatch = /^(.+)::([A-Za-z_$][\w$]*)$/.exec(raw);
    if (symMatch) {
      return {
        bridgeOp: "refactor.renameSymbol",
        payload: { path: symMatch[1], symbol: symMatch[2], newName: String(a1 ?? ""), ...(obj2 ?? {}) },
      };
    }
    const singleSymMatch = /^(.+?\.[A-Za-z0-9]+):([A-Za-z_$][\w$.]*)$/.exec(raw);
    if (singleSymMatch) {
      return {
        bridgeOp: "refactor.renameSymbol",
        payload: { path: singleSymMatch[1], symbol: singleSymMatch[2], newName: String(a1 ?? ""), ...(obj2 ?? {}) },
      };
    }
    return {
      bridgeOp: "refactor.renameSymbol",
      payload: {
        path: raw,
        line: Number(a1 ?? 0),
        newName: String(a2 ?? ""),
        ...(arr[3] && typeof arr[3] === "object" ? (arr[3] as Record<string, unknown>) : {}),
      },
    };
  }
  if (op === "refactor.moveFile") {
    if (obj0) return { bridgeOp: "refactor.moveFile", payload: { ...obj0 } };
    return {
      bridgeOp: "refactor.moveFile",
      payload: { from: String(a0 ?? ""), to: String(a1 ?? ""), ...(obj2 ?? {}) },
    };
  }
  if (op === "refactor.extract") {
    if (obj0) return { bridgeOp: "refactor.extract", payload: { ...obj0 } };
    return {
      bridgeOp: "refactor.extract",
      payload: { from: String(a0 ?? ""), to: String(a1 ?? ""), ...(obj2 ?? {}) },
    };
  }

  // tx.fork / tx.shadow / tx.trim / tx.commitShadow
  if (op === "tx.fork") {
    const rawPlans = obj0 ?? {};
    const o = obj1 ?? {};
    const plans: Record<string, unknown> = {};
    for (const [name, spec] of Object.entries(rawPlans)) {
      if (typeof spec === "string") plans[name] = { input: spec, patch: spec };
      else if (spec && typeof spec === "object") plans[name] = { ...(spec as Record<string, unknown>) };
      else plans[name] = {};
    }
    if (o.preview) {
      return {
        bridgeOp: "world.forkPreview",
        payload: { plans, preview: o.preview, ...(o.cwd ? { cwd: o.cwd } : {}) },
      };
    }
    const testCmd = typeof o.test === "string" && o.test.trim()
      ? o.test.trim()
      : (typeof o.testCmd === "string" && o.testCmd.trim() ? o.testCmd.trim() : "");
    if (testCmd) {
      return {
        bridgeOp: "world.shootout",
        payload: {
          plans,
          testCmd,
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
          ...(o.runMutants !== undefined ? { runMutants: o.runMutants } : {}),
          ...(o.keepWorlds !== undefined ? { keepWorlds: o.keepWorlds } : {}),
          ...(o.cwd ? { cwd: o.cwd } : {}),
        },
      };
    }
    if (o.discriminate) {
      return {
        bridgeOp: "world.discriminate",
        payload: {
          plans,
          discriminate: o.discriminate,
          ...(o.scenarios ? { scenarios: o.scenarios } : {}),
          ...(o.cwd ? { cwd: o.cwd } : {}),
        },
      };
    }
    return { bridgeOp: "shadow.fork", payload: { plans, ...o } };
  }
  if (op === "tx.shadow") {
    const spec = typeof a0 === "string" ? { input: a0, patch: a0, ...(obj1 ?? {}) } : { ...(obj0 ?? {}), ...(obj1 ?? {}) };
    return { bridgeOp: "shadow.simulate", payload: spec };
  }
  if (op === "tx.trim") {
    const p = typeof a0 === "string"
      ? { testCmd: a0, ...(obj1 ?? {}) }
      : { ...(obj0 ?? {}), ...(typeof obj0?.test === "string" && !obj0?.testCmd ? { testCmd: obj0.test } : {}) };
    return { bridgeOp: "world.trim", payload: p };
  }
  if (op === "tx.commitShadow") {
    return { bridgeOp: "shadow.commit", payload: obj0 ?? { shadowId: String(a0 ?? ""), ...(obj1 ?? {}) } };
  }

  // world.*
  if (op === "world.fork") {
    return { bridgeOp: "world.fork", payload: typeof a0 === "string" ? { input: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "world.run") {
    return {
      bridgeOp: "world.run",
      payload: typeof a0 === "string" && typeof a1 === "string"
        ? { worldId: a0, command: a1, ...(obj2 ?? {}) }
        : (obj0 ?? {}),
    };
  }
  if (op === "world.cleanup") {
    return { bridgeOp: "world.cleanup", payload: typeof a0 === "string" ? { worldId: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "world.probeTest") {
    return { bridgeOp: "world.probeTest", payload: typeof a0 === "string" ? { code: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "world.trim") {
    return { bridgeOp: "world.trim", payload: typeof a0 === "string" ? { test: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }
  if (op === "world.baseline") {
    return { bridgeOp: "world.baseline", payload: typeof a0 === "string" ? { command: a0, ...(obj1 ?? {}) } : (obj0 ?? {}) };
  }

  // lab.*
  if (op === "lab.status" || op === "lab.reset") {
    return { bridgeOp: op, payload: obj0 ?? {} };
  }
  if (op === "lab.diff" || op === "lab.promote") {
    if (Array.isArray(a0)) return { bridgeOp: op, payload: { paths: a0, ...(obj1 ?? {}) } };
    if (typeof a0 === "string") return { bridgeOp: op, payload: { paths: [a0], ...(obj1 ?? {}) } };
    return { bridgeOp: op, payload: obj0 ?? {} };
  }

  // Generic fallback: first arg is object, else wrap
  return { bridgeOp: op, payload: obj0 ?? (a0 !== undefined ? { arg0: a0, ...(obj1 ?? {}) } : {}) };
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
  capabilityLedger?: { record: (callKey: string, cap: string) => void };
  lspCollector?: SubCallLspCollector;
  callKey?: string;
}): V8ReplHostToolHandler {
  const { execCtx, cwd, signal, resolveBridgeOp, libStore, evidenceStore, capabilityLedger, lspCollector, callKey } = opts;
  let liveRunSeq = 0;

  return async (tool: string, args: unknown) => {
    try {
      // Record V8 `sh()` command executions into FrameStore (`last:bash`)
      if (tool === "sh.recordFrame") {
        const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
        if (callKey) capabilityLedger?.record(callKey, "bash");
        const output = typeof rec.output === "string"
          ? rec.output
          : [typeof rec.stdout === "string" ? rec.stdout : "", typeof rec.stderr === "string" ? rec.stderr : ""]
              .filter(Boolean)
              .join("\n");
        const exitCodeNum = typeof rec.exitCode === "number" ? rec.exitCode : 0;
        if (evidenceStore) {
          try {
            evidenceStore.record({
              kind: "tool",
              tool: "bash",
              aliases: ["last:bash"],
              trust: "tool",
              payload: output || "(no output)",
              isError: exitCodeNum !== 0,
              ...(typeof rec.command === "string" && rec.command ? { inputText: rec.command } : {}),
              structuredJson: {
                id: rec.id,
                command: rec.command,
                exitCode: rec.exitCode,
                stdout: rec.stdout,
                stderr: rec.stderr,
                output,
                durationMs: rec.durationMs,
              },
            });
          } catch {}
        }
        const liveId = `r_live_${++liveRunSeq}`;
        return {
          ok: true,
          value: { recorded: true },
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
      const outcome = await execCtx.executeTool(tool, args ?? {}, { signal });
      const isError = Boolean(outcome?.isError || outcome?.result?.isError);
      const text = Array.isArray(outcome?.result?.content)
        ? outcome.result.content
            .filter((b: any) => b?.type === "text" && typeof b.text === "string")
            .map((b: any) => b.text)
            .join("\n")
        : "";
      let val: unknown = outcome?.result?.structuredContent;
      if (val === undefined) {
        const restored = restoreStructuredToolPayload(tool, args, text, outcome?.result?.details);
        val = restored.ok ? restored.value : text;
      }
      if (lspCollector && tool === "lsp_validate") {
        lspCollector.record(args, val, isError, outcome?.result?.details);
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
          isError: Boolean(meta.isError),
          createdAt: meta.createdAt,
        };
        runs.push(runRec);
        if (meta.isError) errors.push(runRec);
      }
    } catch {}
  }

  return {
    sessionId,
    sessionDir,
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
  },
): {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  structuredContent: Record<string, unknown>;
  details: Record<string, unknown>;
  isError: boolean;
} {
  const { evidenceStore, cellId, clonedFrom, subCallLsp } = opts;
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
        ...(clonedFrom ? { clonedFrom } : {}),
        ...(subCallLsp ? { subCallLsp } : {}),
      },
      isError: true,
    };
  }

  const forwardedImages: Array<{ type: "image"; data: string; mimeType: string }> = [];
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

  const finalText = [...headerNotices, ...bodyBlocks].filter((s) => s.length > 0).join("\n");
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
    },
    details: {
      status: "completed",
      exitCode: 0,
      interpreter: "v8",
      durationMs: evalRes.durationMs,
      ...(cellId ? { cellId } : {}),
      ...(frameId ? { frameId } : {}),
      ...(cellHash ? { cellHash } : {}),
      ...(spillId ? { spillId } : {}),
      ...(evalRes.heapSummary ? { heapSummary: evalRes.heapSummary } : {}),
      ...(evalRes.heapUpdatedNames?.length ? { heapUpdatedNames: evalRes.heapUpdatedNames } : {}),
      ...(evalRes.heapHydratedNames?.length ? { heapHydratedNames: evalRes.heapHydratedNames } : {}),
      ...(evalRes.heapBindingsCount ? { heapBindingsCount: evalRes.heapBindingsCount } : {}),
      ...(evalRes.heapStaleTags?.length ? { heapStaleTags: evalRes.heapStaleTags } : {}),
      ...(clonedFrom ? { clonedFrom } : {}),
      ...(subCallLsp ? { subCallLsp } : {}),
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
