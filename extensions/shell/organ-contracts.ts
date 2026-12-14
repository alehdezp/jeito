// Single Declarative Codemode Organ Contract Table (`extensions/shell/organ-contracts.ts`).
//
// Authoritative owner for all 17 codemode organ namespaces:
//   fs.*, git.*, gh.*, s1.*, frames.*, spill.*, sessions.*, probe.*, verify.*,
//   tx.*, world.*, lab.*, refactor.*, ego.*, visual.*, intent.*, lib.*
//
// Declares positional-to-object arg normalization, read-only `mutates` guards,
// function-serialization flags, image-forwarding flags, and `CARDS_HEADER` globals
// in ONE place — eliminating 4-runtime drift across v8, quickjs, node, and python3.

export type OrganArgRecord = Record<string, unknown>;

export interface NormalizedOrganCall {
  bridgeOp: string;
  payload: OrganArgRecord;
}

export interface OrganOpContract {
  /** Target host bridge op name (defaults to the contract key). */
  bridgeOp?: string;
  /** Whether this op mutates workspace/host state (enforced on read-only subagents). */
  mutates: boolean | ((payload: OrganArgRecord) => boolean);
  /** True when callback/function args must be serialized via `.toString()` before crossing IPC. */
  serializeFns?: boolean;
  /** True when the result may carry an image block forwarded via `image()`. */
  forwardImage?: boolean;
  /** Non-empty when client runtimes intercept this method with a local closure/hook. */
  clientHook?: string;
  /** Declarative positional-argument mapping when no custom normalizer is required. */
  positional?: readonly string[];
  /** Custom positional-to-payload normalizer for multi-form signatures. */
  normalize?: (args: unknown[]) => { bridgeOp?: string; payload: OrganArgRecord };
}

const asObj = (v: unknown): OrganArgRecord | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as OrganArgRecord) : undefined;

const fnOrString = (v: unknown): string =>
  typeof v === "function" ? Function.prototype.toString.call(v) : String(v ?? "");

const PROBE_XRAY_KNOWN_KEYS = new Set([
  "file", "line", "at", "runCmd", "cmd", "target", "args", "capture",
  "do", "cwd", "timeoutMs", "env", "cases", "compareWith", "labelA", "labelB",
]);

function normalizeGitAction(action: string, args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  if (action === "log" && typeof a0 === "number") {
    return { bridgeOp: "git_query", payload: { action: "log", limit: a0, ...(obj1 ?? {}) } };
  }
  if (action === "show") {
    return {
      bridgeOp: "git_query",
      payload: obj0
        ? { action: "show", ...obj0 }
        : { action: "show", rev: String(a0 ?? "HEAD"), ...(obj1 ?? {}) },
    };
  }
  if (action === "blame") {
    const extra = obj1 ?? {
      ...(a1 !== undefined ? { startLine: a1 } : {}),
      ...(a2 !== undefined ? { endLine: a2 } : {}),
    };
    return {
      bridgeOp: "git_query",
      payload: obj0 ? { action: "blame", ...obj0 } : { action: "blame", path: String(a0 ?? ""), ...extra },
    };
  }
  if (action === "status" && typeof a0 === "string") {
    return { bridgeOp: "git_query", payload: { action: "status", scope: a0, ...(obj1 ?? {}) } };
  }
  if (action === "diff" && typeof a0 === "string") {
    return { bridgeOp: "git_query", payload: { action: "diff", path: a0, ...(obj1 ?? {}) } };
  }
  if (action === "mergeBase") {
    return {
      bridgeOp: "git_query",
      payload: obj0
        ? { action: "mergebase", ...obj0 }
        : { action: "mergebase", a: a0 ?? "HEAD", ...(a1 !== undefined ? { b: a1 } : {}) },
    };
  }
  if (action === "rangeDiff") {
    return {
      bridgeOp: "git_query",
      payload: obj0
        ? { action: "rangediff", ...obj0 }
        : { action: "rangediff", a: a0, b: a1, ...(a2 !== undefined ? { c: a2 } : {}) },
    };
  }
  return { bridgeOp: "git_query", payload: { action: action.toLowerCase(), ...(obj0 ?? {}) } };
}

function normalizeGhAction(action: string, args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  return {
    bridgeOp: "gh_query",
    payload: {
      action: action.toLowerCase(),
      ...(obj0 ?? (a0 !== undefined ? { num: a0, target: a0 } : {})),
      ...(obj1 ?? {}),
    },
  };
}

function normalizeFramesGet(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  const obj2 = asObj(a2);
  if (typeof a0 === "string") {
    if (obj1) return { bridgeOp: "spill.get", payload: { id: a0, opts: obj1 } };
    return {
      bridgeOp: "spill.get",
      payload: { id: a0, ...(a1 !== undefined ? { path: a1 } : {}), ...(obj2 ? { opts: obj2 } : {}) },
    };
  }
  return { bridgeOp: "spill.get", payload: obj0 ?? {} };
}

function normalizeFramesSlice(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2, a3] = args;
  const obj0 = asObj(a0);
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

function normalizeFramesSearch(op: "frames.search" | "spill.search", args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  const obj2 = asObj(a2);
  if (typeof a1 !== "string") {
    if (op === "frames.search" || (op === "spill.search" && a1 === undefined) || (op === "spill.search" && obj1)) {
      return { bridgeOp: "frames.search", payload: typeof a0 === "string" ? { pattern: a0, opts: obj1 ?? {} } : (obj0 ?? {}) };
    }
  }
  return {
    bridgeOp: "spill.search",
    payload: typeof a0 === "string" ? { id: a0, pattern: a1, opts: obj2 ?? {} } : (obj0 ?? {}),
  };
}

function normalizeFramesBundle(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  const obj2 = asObj(a2);
  if (obj0) return { bridgeOp: "spill.bundle", payload: obj0 };
  if (Array.isArray(a0)) return { bridgeOp: "spill.bundle", payload: { handles: a0, opts: obj1 ?? {} } };
  return { bridgeOp: "spill.bundle", payload: { header: a0, handles: a1, ...(obj2 ?? {}) } };
}

function normalizeFramesDiff(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj2 = asObj(a2);
  if (obj0) return { bridgeOp: "spill.diff", payload: obj0 };
  return { bridgeOp: "spill.diff", payload: { idA: String(a0 ?? ""), idB: String(a1 ?? ""), opts: obj2 ?? {} } };
}

function normalizeFramesRank(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj2 = asObj(a2);
  return {
    bridgeOp: "spill.rank",
    payload: typeof a0 === "string"
      ? { id: a0, rubric: String(a1 ?? ""), opts: typeof a2 === "number" ? { topK: a2 } : (obj2 ?? {}) }
      : (obj0 ?? {}),
  };
}

function normalizeProbeXray(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  const obj2 = asObj(a2);
  let payload: OrganArgRecord;
  if (typeof a0 === "function" || typeof a0 === "string") {
    const target = fnOrString(a0);
    const ex = obj2 ?? {};
    if (Array.isArray(a1)) {
      payload = { target, args: a1, ...ex };
    } else if (obj1) {
      if (obj1.cases && typeof obj1.cases === "object") {
        payload = { target, ...obj1, ...ex };
      } else {
        const ks = Object.keys(obj1);
        if (!ks.some((k) => PROBE_XRAY_KNOWN_KEYS.has(k)) && ks.length >= 2 && ks.every((k) => Array.isArray(obj1[k]))) {
          payload = { target, cases: obj1, ...ex };
        } else if (ks.some((k) => PROBE_XRAY_KNOWN_KEYS.has(k))) {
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
    if (typeof payload.target === "function") payload.target = fnOrString(payload.target);
  }
  return { bridgeOp: "probe.xray", payload };
}

function normalizeVerifyRace(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1] = args;
  const obj0 = asObj(a0);
  const o = asObj(a1) ?? {};
  const base: OrganArgRecord = typeof a0 === "string"
    ? { cmd: a0, command: a0 }
    : typeof a0 === "function"
      ? { fn: fnOrString(a0) }
      : (obj0 ?? {});
  const rawSched = asObj(o.schedule) ?? {};
  const sched: OrganArgRecord = {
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

function normalizeRefactorRename(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1, a2, a3] = args;
  const obj0 = asObj(a0);
  const obj2 = asObj(a2);
  const obj3 = asObj(a3);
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
    payload: { path: raw, line: Number(a1 ?? 0), newName: String(a2 ?? ""), ...(obj3 ?? {}) },
  };
}

function normalizeTxFork(args: unknown[]): { bridgeOp: string; payload: OrganArgRecord } {
  const [a0, a1] = args;
  const rawPlans = asObj(a0) ?? {};
  const o = asObj(a1) ?? {};
  const plans: OrganArgRecord = {};
  for (const [name, spec] of Object.entries(rawPlans)) {
    if (typeof spec === "string") plans[name] = { input: spec, patch: spec };
    else if (spec && typeof spec === "object") plans[name] = { ...(spec as OrganArgRecord) };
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

function normalizeLabBranchOrOpts(args: unknown[]): { payload: OrganArgRecord } {
  const [a0, a1] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  if (typeof a0 === "string" && a0.trim()) {
    return { payload: { branch: a0.trim(), ...(obj1 ?? {}) } };
  }
  return { payload: obj0 ?? {} };
}

function normalizeLabPathsOrOpts(args: unknown[]): { payload: OrganArgRecord } {
  const [a0, a1] = args;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  if (Array.isArray(a0)) return { payload: { paths: a0, ...(obj1 ?? {}) } };
  if (typeof a0 === "string") return { payload: { paths: [a0], ...(obj1 ?? {}) } };
  return { payload: obj0 ?? {} };
}

/**
 * Single authoritative contract table for all 17 primary codemode organ namespaces.
 * Every op declares its target `bridgeOp`, read-only `mutates` rule, positional normalization,
 * function serialization flag, and image-forwarding metadata in ONE place.
 */
export const ORGAN_CONTRACTS = {
  // 1. fs.*
  "fs.read": { mutates: false, positional: ["path"] },
  "fs.readText": { bridgeOp: "fs.read", mutates: false, positional: ["path"] },
  "fs.readJson": { mutates: false, positional: ["path"] },
  "fs.readLines": { mutates: false, positional: ["path"] },
  "fs.readJsonl": { mutates: false, positional: ["path"] },
  "fs.exists": {
    bridgeOp: "fs.statBatch",
    mutates: false,
    normalize: ([a0]) => ({ bridgeOp: "fs.statBatch", payload: { paths: [String(a0 ?? "")] } }),
  },
  "fs.stat": {
    bridgeOp: "fs.statBatch",
    mutates: false,
    normalize: ([a0]) => ({ bridgeOp: "fs.statBatch", payload: { paths: [String(a0 ?? "")] } }),
  },
  "fs.statBatch": {
    mutates: false,
    normalize: ([a0]) => ({ payload: Array.isArray(a0) ? { paths: a0 } : (asObj(a0) ?? {}) }),
  },
  "fs.list": { bridgeOp: "nav.ls", mutates: false, positional: ["path"] },
  "fs.readdir": { mutates: false, positional: ["path"] },
  "fs.mkdir": { mutates: true, positional: ["path"] },
  "fs.copy": { mutates: true, positional: ["src", "dest"] },
  "fs.write": {
    mutates: true,
    normalize: ([a0, a1, a2]) => {
      const obj0 = asObj(a0);
      const obj2 = asObj(a2);
      return {
        payload: obj0
          ? { ...obj0 }
          : { path: String(a0 ?? ""), ...(a1 !== undefined ? { content: a1 } : {}), ...(obj2 ?? {}) },
      };
    },
  },
  "fs.rm": {
    mutates: false,
    normalize: ([a0, a1]) => {
      const obj0 = asObj(a0);
      const obj1 = asObj(a1);
      return {
        payload: obj0
          ? { ...obj0 }
          : { path: String(a0 ?? ""), ...(obj1 ?? {}) },
      };
    },
  },
  "fs.updateJson": { bridgeOp: "fs.writeJsonAtomic", mutates: true, clientHook: "fs.updateJson" },
  "fs.transform": { bridgeOp: "fs.writeBatchAtomic", mutates: true, clientHook: "fs.transform" },

  // 2. git.*
  "git.status": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("status", a) },
  "git.diff": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("diff", a) },
  "git.log": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("log", a) },
  "git.show": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("show", a) },
  "git.blame": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("blame", a) },
  "git.mergeBase": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("mergeBase", a) },
  "git.rangeDiff": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("rangeDiff", a) },
  "git.stack": { bridgeOp: "git_query", mutates: false, normalize: (a) => normalizeGitAction("stack", a) },
  "git.resolveConflict": {
    bridgeOp: "git.resolveConflict",
    mutates: (p) => p.apply === true,
    positional: ["path"],
  },

  // 3. gh.*
  "gh.pr": { bridgeOp: "gh_query", mutates: false, normalize: (a) => normalizeGhAction("pr", a) },
  "gh.checks": { bridgeOp: "gh_query", mutates: false, normalize: (a) => normalizeGhAction("checks", a) },
  "gh.reviewThreads": { bridgeOp: "gh_query", mutates: false, normalize: (a) => normalizeGhAction("reviewThreads", a) },

  // 4. s1.*
  "s1.bool": { mutates: false, clientHook: "s1" },
  "s1.choice": { mutates: false, clientHook: "s1" },
  "s1.score": { mutates: false, clientHook: "s1" },
  "s1.filter": { mutates: false, clientHook: "s1" },
  "s1.rank": { mutates: false, clientHook: "s1" },

  // 5. frames.*
  "frames.get": { bridgeOp: "spill.get", mutates: false, normalize: normalizeFramesGet },
  "frames.slice": { bridgeOp: "spill.slice", mutates: false, normalize: normalizeFramesSlice },
  "frames.search": { bridgeOp: "frames.search", mutates: false, normalize: (a) => normalizeFramesSearch("frames.search", a) },
  "frames.rank": { bridgeOp: "spill.rank", mutates: false, normalize: normalizeFramesRank },
  "frames.bundle": { bridgeOp: "spill.bundle", mutates: false, normalize: normalizeFramesBundle },
  "frames.diff": { bridgeOp: "spill.diff", mutates: false, normalize: normalizeFramesDiff },
  "frames.list": { bridgeOp: "spill.list", mutates: false, positional: [] },
  "frames.pipe": {
    bridgeOp: "frames.pipe",
    mutates: true,
    normalize: ([a0, a1, a2]) => ({
      bridgeOp: "frames.pipe",
      payload: typeof a0 === "string" ? { selector: a0, destPath: String(a1 ?? ""), ...(asObj(a2) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "frames.pin": {
    bridgeOp: "frames.pin",
    mutates: false,
    normalize: ([a0, a1]) => ({
      bridgeOp: "frames.pin",
      payload: typeof a0 === "string" ? { summary: a0, opts: asObj(a1) ?? {} } : (asObj(a0) ?? {}),
    }),
  },
  "frames.pins": {
    bridgeOp: "frames.pins",
    mutates: false,
    normalize: ([a0]) => ({ bridgeOp: "frames.pins", payload: { opts: asObj(a0) ?? {} } }),
  },
  "frames.last": {
    bridgeOp: "frames.last",
    mutates: false,
    normalize: ([a0, a1]) => ({
      bridgeOp: "frames.last",
      payload: typeof a0 === "string"
        ? { tool: a0, ...(typeof a1 === "string" ? { path: a1 } : (asObj(a1) ?? {})) }
        : (asObj(a0) ?? {}),
    }),
  },

  // 6. spill.*
  "spill.put": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: { value: a0, ...(typeof a1 === "string" ? { label: a1 } : (asObj(a1) ?? {})) },
    }),
  },
  "spill.get": { mutates: false, normalize: normalizeFramesGet },
  "spill.slice": { mutates: false, normalize: normalizeFramesSlice },
  "spill.search": { mutates: false, normalize: (a) => normalizeFramesSearch("spill.search", a) },
  "spill.rank": { mutates: false, normalize: normalizeFramesRank },
  "spill.bundle": { mutates: false, normalize: normalizeFramesBundle },
  "spill.diff": { mutates: false, normalize: normalizeFramesDiff },
  "spill.list": { mutates: false, positional: [] },
  "spill.pipe": {
    bridgeOp: "frames.pipe",
    mutates: true,
    normalize: ([a0, a1, a2]) => ({
      bridgeOp: "frames.pipe",
      payload: typeof a0 === "string" ? { selector: a0, destPath: String(a1 ?? ""), ...(asObj(a2) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },

  // 7. sessions.*
  "sessions.list": { mutates: false, positional: [] },
  "sessions.live": { mutates: false, positional: [] },
  "sessions.digest": { mutates: false, positional: ["target"] },
  "sessions.errors": { mutates: false, positional: ["target"] },
  "sessions.turns": { mutates: false, positional: ["target"] },
  "sessions.peek": { mutates: false, positional: ["target"] },
  "sessions.xray": { mutates: false, positional: ["target"] },

  // 8. probe.*
  "probe.test": {
    mutates: (p) => typeof p.promoteTo === "string" && p.promoteTo.trim().length > 0,
    positional: ["code"],
  },
  "probe.edit": {
    mutates: false,
    normalize: ([a0, a1, a2]) => ({
      payload: typeof a0 === "string" ? { id: a0, patch: a1, ...(a2 !== undefined ? { runOpts: a2 } : {}) } : (asObj(a0) ?? {}),
    }),
  },
  "probe.promote": {
    mutates: true,
    normalize: ([a0, a1, a2]) => {
      if (typeof a0 === "string" && typeof a1 === "string") {
        return { payload: { id: a0, destPath: a1, ...(asObj(a2) ?? {}) } };
      }
      if (typeof a0 === "string") {
        return { payload: { id: "last", destPath: a0, ...(asObj(a1) ?? {}) } };
      }
      return { payload: asObj(a0) ?? {} };
    },
  },
  "probe.why": {
    mutates: false,
    serializeFns: true,
    normalize: ([a0, a1]) => ({
      payload: typeof a0 === "string" ? { cmd: a0, ...(asObj(a1) ?? {}) } : { ...(asObj(a0) ?? {}), ...(asObj(a1) ?? {}) },
    }),
  },
  "probe.diff": { mutates: false, positional: ["target"] },
  "probe.matrix": {
    mutates: false,
    serializeFns: true,
    normalize: ([a0, a1, a2]) => ({
      payload: typeof a0 === "string" ? { target: a0, factors: a1 ?? {}, ...(asObj(a2) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "probe.fuzz": {
    mutates: false,
    serializeFns: true,
    normalize: ([a0, a1, a2]) => {
      if (typeof a0 === "string" || typeof a0 === "function") {
        const target = typeof a0 === "function" ? fnOrString(a0) : a0;
        if (a1 && typeof a1 === "object" && !Array.isArray(a1) && a2 === undefined) {
          return { payload: { target, ...(a1 as OrganArgRecord) } };
        }
        return { payload: { target, ...(a1 !== undefined ? { arbitraries: a1 } : {}), ...(asObj(a2) ?? {}) } };
      }
      return { payload: asObj(a0) ?? {} };
    },
  },
  "probe.xray": { mutates: false, serializeFns: true, normalize: normalizeProbeXray },
  "probe.save": {
    mutates: false,
    serializeFns: true,
    normalize: ([a0, a1, a2]) => ({
      payload: typeof a0 === "string" ? { name: a0, source: fnOrString(a1), ...(asObj(a2) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "probe.list": { mutates: false, positional: [] },
  "probe.remove": { mutates: false, positional: ["name"] },
  "probe.runAll": { bridgeOp: "probe.runSaved", mutates: false, positional: [] },

  // 9. verify.*
  "verify.test": { mutates: false, positional: ["command"] },
  "verify.race": { bridgeOp: "verify.test", mutates: false, serializeFns: true, normalize: normalizeVerifyRace },
  "verify.claims": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: Array.isArray(a0)
        ? { claims: a0, ...(asObj(a1) ?? {}) }
        : typeof a0 === "string"
          ? { claims: [a0], ...(asObj(a1) ?? {}) }
          : (asObj(a0) ?? {}),
    }),
  },
  "verify.lsp": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: Array.isArray(a0)
        ? { paths: a0, ...(asObj(a1) ?? {}) }
        : typeof a0 === "string"
          ? { paths: [a0], ...(asObj(a1) ?? {}) }
          : (asObj(a0) ?? {}),
    }),
  },
  "verify.testAudit": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: Array.isArray(a0)
        ? { paths: a0, ...(asObj(a1) ?? {}) }
        : typeof a0 === "string"
          ? { paths: [a0], ...(asObj(a1) ?? {}) }
          : (asObj(a0) ?? {}),
    }),
  },
  "verify.failBeforeFix": {
    mutates: false,
    normalize: ([a0, a1, a2]) => ({
      payload: typeof a0 === "string" && typeof a1 === "string"
        ? { testPath: a0, command: a1, ...(asObj(a2) ?? {}) }
        : typeof a0 === "string"
          ? { command: a0, ...(asObj(a1) ?? {}) }
          : (asObj(a0) ?? {}),
    }),
  },
  "verify.closeout": { mutates: false, positional: [] },
  "verify.diffSemantics": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: typeof a0 === "string" ? { target: a0, path: a0, ...(asObj(a1) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "verify.perturb": {
    mutates: false,
    normalize: ([a0, a1]) => {
      if (typeof a0 === "string") return { payload: { files: [a0], ...(asObj(a1) ?? {}) } };
      if (Array.isArray(a0)) return { payload: { files: a0, ...(asObj(a1) ?? {}) } };
      return { payload: { ...(asObj(a0) ?? {}), ...(asObj(a1) ?? {}) } };
    },
  },
  "verify.prosecute": {
    mutates: true,
    normalize: ([a0, a1]) => ({
      payload: Array.isArray(a0)
        ? { faults: a0, ...(typeof a1 === "string" || Array.isArray(a1) ? { suites: a1 } : (asObj(a1) ?? {})) }
        : { ...(asObj(a0) ?? {}), ...(asObj(a1) ?? {}) },
    }),
  },

  // 10. tx.*
  "tx.transaction": { bridgeOp: "tx.begin", mutates: true, clientHook: "tx.transaction" },
  "tx.shadow": {
    bridgeOp: "shadow.simulate",
    mutates: false,
    clientHook: "tx.shadow",
    normalize: ([a0, a1]) => ({
      bridgeOp: "shadow.simulate",
      payload: typeof a0 === "string" ? { input: a0, patch: a0, ...(asObj(a1) ?? {}) } : { ...(asObj(a0) ?? {}), ...(asObj(a1) ?? {}) },
    }),
  },
  "tx.fork": { bridgeOp: "shadow.fork", mutates: false, clientHook: "tx.fork", normalize: normalizeTxFork },
  "tx.trim": {
    bridgeOp: "world.trim",
    mutates: false,
    normalize: ([a0, a1]) => {
      const obj0 = asObj(a0);
      return {
        bridgeOp: "world.trim",
        payload: typeof a0 === "string"
          ? { testCmd: a0, ...(asObj(a1) ?? {}) }
          : { ...(obj0 ?? {}), ...(typeof obj0?.test === "string" && !obj0?.testCmd ? { testCmd: obj0.test } : {}) },
      };
    },
  },
  "tx.commitShadow": {
    bridgeOp: "shadow.commit",
    mutates: true,
    normalize: ([a0, a1]) => ({
      bridgeOp: "shadow.commit",
      payload: asObj(a0) ?? { shadowId: String(a0 ?? ""), ...(asObj(a1) ?? {}) },
    }),
  },

  // 11. world.*
  "world.fork": { mutates: false, positional: ["input"] },
  "world.run": {
    mutates: false,
    normalize: ([a0, a1, a2]) => ({
      payload: typeof a0 === "string" && typeof a1 === "string"
        ? { worldId: a0, command: a1, ...(asObj(a2) ?? {}) }
        : (asObj(a0) ?? {}),
    }),
  },
  "world.cleanup": { mutates: false, positional: ["worldId"] },
  "world.shootout": { mutates: false, positional: [] },
  "world.probeTest": { mutates: false, positional: ["code"] },
  "world.trim": { mutates: false, positional: ["test"] },

  // 12. lab.*
  "lab.status": { mutates: false, normalize: normalizeLabBranchOrOpts },
  "lab.list": { mutates: false, positional: [] },
  "lab.diff": { mutates: false, normalize: normalizeLabPathsOrOpts },
  "lab.promote": { mutates: true, normalize: normalizeLabPathsOrOpts },
  "lab.sync": { mutates: false, normalize: normalizeLabBranchOrOpts },
  "lab.reset": { mutates: false, normalize: normalizeLabBranchOrOpts },
  "lab.compare": {
    mutates: false,
    normalize: ([a0, a1]) => {
      const obj1 = asObj(a1) ?? {};
      if (Array.isArray(a0)) return { payload: { branches: a0, ...obj1 } };
      const obj0 = asObj(a0);
      if (obj0 && !("branches" in obj0) && !("patches" in obj0) && !("test" in obj0) && !("lsp" in obj0) && !("bench" in obj0)) {
        return { payload: { patches: obj0, ...obj1 } };
      }
      return { payload: { ...(obj0 ?? {}), ...obj1 } };
    },
  },
  "lab.bisect": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: typeof a0 === "string"
        ? { check: a0, ...(asObj(a1) ?? {}) }
        : { ...(asObj(a0) ?? {}), ...(asObj(a1) ?? {}) },
    }),
  },

  // 13. refactor.*
  "refactor.rename": { bridgeOp: "refactor.renameSymbol", mutates: true, normalize: normalizeRefactorRename },
  "refactor.renameSymbol": { bridgeOp: "refactor.renameSymbol", mutates: true, normalize: normalizeRefactorRename },
  "refactor.moveFile": { mutates: true, positional: ["from", "to"] },
  "refactor.extract": { mutates: true, positional: ["from", "to"] },

  // 14. ego.*
  "ego.run": {
    mutates: false,
    forwardImage: true,
    serializeFns: true,
    normalize: ([a0, a1]) => {
      if (typeof a0 === "function") {
        return { payload: { code: Function.prototype.toString.call(a0), isFn: true, ...(asObj(a1) ?? {}) } };
      }
      if (typeof a0 === "string") {
        return { payload: { code: a0, ...(asObj(a1) ?? {}) } };
      }
      return { payload: asObj(a0) ?? {} };
    },
  },
  "ego.xray": { mutates: false, forwardImage: true, positional: [] },
  "ego.captureStrip": { mutates: false, forwardImage: true, positional: [] },
  "ego.visualDiff": { mutates: false, forwardImage: true, positional: [] },
  "ego.compare": { mutates: false, forwardImage: true, positional: [] },
  "ego.snapshot": { mutates: false, positional: [] },
  "ego.act": {
    mutates: false,
    forwardImage: true,
    normalize: ([a0, a1, a2]) => ({
      payload: typeof a0 === "string" ? { ref: a0, action: a1, ...(asObj(a2) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "ego.inspect": { mutates: false, positional: ["url"] },
  "ego.actSequence": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: Array.isArray(a0) ? { steps: a0, ...(asObj(a1) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "ego.baselineLock": { mutates: false, forwardImage: true, positional: ["url"] },
  "ego.lockBaseline": { mutates: false, forwardImage: true, positional: ["url"] },
  "ego.state": { mutates: false, positional: [] },
  "ego.reset": { mutates: false, positional: [] },
  "ego.available": { mutates: false, positional: [] },
  "ego.tab": { mutates: false, clientHook: "ego.tab" },
  "ego.space": { mutates: false, clientHook: "ego.space" },

  // 15. visual.*
  "visual.compare": { mutates: false, forwardImage: true, positional: [] },

  // 16. intent.*
  "intent.why": { mutates: false, positional: ["target"] },
  "intent.record": { mutates: true, positional: ["summary"] },
  "intent.assumption": { mutates: true, positional: ["summary"] },
  "intent.spar": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: typeof a0 === "string" ? { question: a0, ...(asObj(a1) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },
  "intent.poke": {
    mutates: false,
    normalize: ([a0, a1, a2]) => {
      const obj0 = asObj(a0);
      if (obj0) return { payload: obj0 };
      if (typeof a0 === "string" && typeof a1 === "string") return { payload: { id: a0, challenge: a1, ...(asObj(a2) ?? {}) } };
      if (typeof a0 === "string" && asObj(a1)) return { payload: { challenge: a0, ...(asObj(a1) ?? {}) } };
      return { payload: { challenge: String(a0 ?? "") } };
    },
  },
  "intent.collide": {
    mutates: false,
    normalize: ([a0, a1, a2]) => {
      const obj0 = asObj(a0);
      if (obj0) return { payload: obj0 };
      if (typeof a0 === "string" && typeof a1 === "string") return { payload: { id: a0, challenge: a1, ...(asObj(a2) ?? {}) } };
      if (typeof a0 === "string" && asObj(a1)) return { payload: { challenge: a0, ...(asObj(a1) ?? {}) } };
      return { payload: { challenge: String(a0 ?? "") } };
    },
  },

  "intent.spine": { mutates: false, positional: [] },
  "intent.current": { mutates: false, positional: [] },
  "intent.pin": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: typeof a0 === "string" ? { outcome: a0, ...(asObj(a1) ?? {}) } : (asObj(a0) ?? {}),
    }),
  },

  // 17. lib.*
  "lib.save": {
    mutates: false,
    serializeFns: true,
    normalize: ([a0, a1, a2, a3]) => ({
      payload: typeof a0 === "string"
        ? {
            name: a0,
            source: fnOrString(a1),
            doc: typeof a2 === "string" ? a2 : "",
            ...(asObj(a3) ?? {}),
          }
        : (asObj(a0) ?? {}),
    }),
  },
  "lib.call": { mutates: false, clientHook: "lib.call" },
  "lib.list": { mutates: false, positional: [] },
  "lib.inspect": { mutates: false, positional: ["name"] },
  "lib.remove": { mutates: false, positional: ["name"] },
} as const satisfies Record<string, OrganOpContract>;

export type OrganOpName = keyof typeof ORGAN_CONTRACTS;

/** Internal host bridge ops (not directly user-facing organ methods) with normalization & mutation flags. */
export const INTERNAL_BRIDGE_CONTRACTS: Record<string, OrganOpContract> = {
  "fs.writeJsonAtomic": { mutates: true, positional: [] },
  "fs.writeBatchAtomic": { mutates: true, positional: [] },
  "ws.saveTool": { mutates: true, positional: [] },
  "ego.tabGoto": { mutates: false, forwardImage: true, positional: ["tab", "url"] },
  "ego.tabAudit": { mutates: false, forwardImage: true, positional: ["tab"] },
  "ego.tabEval": { mutates: false, forwardImage: true, positional: ["tab", "code"] },
  "ego.tabClickText": { mutates: false, forwardImage: true, positional: ["tab", "text"] },
  "ego.tabFillReact": { mutates: false, forwardImage: true, positional: ["tab", "selector", "value"] },
  "patch.lsp": { mutates: false, positional: [] },
  "trace.run": {
    mutates: false,
    normalize: ([a0, a1]) => ({
      payload: typeof a0 === "string" ? { run: a0, ...(asObj(a1) ?? {}) } : { ...(asObj(a0) ?? {}), ...(asObj(a1) ?? {}) },
    }),
  },
  "trace.diff": {
    mutates: false,
    normalize: ([a0, a1, a2]) => {
      const obj0 = asObj(a0);
      if (obj0 && "base" in obj0 && "candidate" in obj0 && a1 === undefined) return { payload: obj0 };
      return { payload: { base: a0, candidate: a1, ...(asObj(a2) ?? {}) } };
    },
  },
  "probe.runSaved": { mutates: false, positional: [] },
  "world.baseline": { mutates: false, positional: ["command"] },
  "tx.begin": { mutates: true, positional: [] },
  "tx.capture": { mutates: true, positional: [] },
  "tx.commit": { mutates: true, positional: [] },
  "tx.rollback": { mutates: true, positional: [] },
  "tx.normalizeEdit": { mutates: true, positional: [] },
  "shadow.commit": { mutates: true, positional: ["shadowId"] },
  "delta.noteAdd": { mutates: true, positional: ["path"] },
  "delta.send": { mutates: true, positional: ["thread", "message"] },
  "delta.fork": { mutates: true, positional: [] },
  "delta.merge": { mutates: true, positional: ["child"] },
  "delta.aliasCommit": { mutates: true, positional: ["newRev", "oldRev"] },
};

/** Ordered list of the 17 declared codemode organ namespaces. */
export const ORGAN_NAMESPACES: readonly string[] = [
  ...new Set(Object.keys(ORGAN_CONTRACTS).map((k) => k.split(".")[0]!)),
];

/** Map of `namespace -> declared method names[]` derived directly from `ORGAN_CONTRACTS`. */
export function getOrganNamespaceMethods(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const fullKey of Object.keys(ORGAN_CONTRACTS)) {
    const dot = fullKey.indexOf(".");
    if (dot <= 0) continue;
    const ns = fullKey.slice(0, dot);
    const method = fullKey.slice(dot + 1);
    (out[ns] ??= []).push(method);
  }
  return out;
}

/**
 * Single authoritative global-name inventory for `CARDS_HEADER` (`codemode-textbook.ts`).
 * Order is preserved for backward-compatible `CARDS_HEADER.replace("`store`,", ...)` injection.
 */
export const CODEMODE_GLOBAL_NAMES = [
  "read", "grep", "find", "ls", "refs", "diff", "docs_search", "edit", "write", "lsp_validate",
  "sh", "jobs", "batch", "all",
  "fs", "git", "gh", "s", "s1", "frames", "spill", "refactor", "probe", "verify",
  "tx", "world", "lab", "ego", "ws", "visual", "web", "sessions", "intent", "lib",
  "council",
  "store", "load", "$last", "pack()", "shape()", "data",
] as const;

export function formatCodemodeGlobalsHeader(): string {
  return `Globals: ${CODEMODE_GLOBAL_NAMES.map((g) => `\`${g}\``).join(", ")}.`;
}

/**
 * Single positional-to-payload normalizer for all codemode organ ops (replaces duplicated
 * per-op switches in `codemode-v8-host.ts` and keeps V8/QuickJS/Node/Python aligned).
 */
export function normalizeOrganOpArgs(op: string, rawArgs: unknown): NormalizedOrganCall {
  const arr = Array.isArray(rawArgs) ? rawArgs : [rawArgs];
  const spec: OrganOpContract | undefined =
    (ORGAN_CONTRACTS as Record<string, OrganOpContract>)[op] ?? INTERNAL_BRIDGE_CONTRACTS[op];

  if (spec?.normalize) {
    const res = spec.normalize(arr);
    return {
      bridgeOp: res.bridgeOp ?? spec.bridgeOp ?? op,
      payload: res.payload,
    };
  }

  const [a0, a1, a2] = arr;
  const obj0 = asObj(a0);
  const obj1 = asObj(a1);
  const obj2 = asObj(a2);

  if (spec) {
    const targetOp = spec.bridgeOp ?? op;
    const pos = spec.positional;
    if (pos && pos.length === 1) {
      const k0 = pos[0]!;
      return {
        bridgeOp: targetOp,
        payload: typeof a0 === "string" ? { [k0]: a0, ...(obj1 ?? {}) } : (obj0 ?? {}),
      };
    }
    if (pos && pos.length === 2) {
      const [k0, k1] = pos;
      return {
        bridgeOp: targetOp,
        payload: obj0
          ? { ...obj0 }
          : { [k0!]: String(a0 ?? ""), [k1!]: String(a1 ?? ""), ...(obj2 ?? {}) },
      };
    }
    return { bridgeOp: targetOp, payload: obj0 ?? {} };
  }

  // Fallback for undeclared/dynamic ops (e.g. git.*, gh.*, custom bridge ops).
  if (op.startsWith("git.")) return normalizeGitAction(op.slice(4), arr);
  if (op.startsWith("gh.")) return normalizeGhAction(op.slice(3), arr);
  return {
    bridgeOp: op,
    payload: obj0 ?? (a0 !== undefined ? { arg0: a0, ...(obj1 ?? {}) } : {}),
  };
}

const READ_ONLY_FS_OPS = new Set(
  (Object.entries(ORGAN_CONTRACTS) as Array<[string, OrganOpContract]>)
    .filter(([k, spec]) => k.startsWith("fs.") && spec.mutates === false)
    .flatMap(([k, spec]) => (spec.bridgeOp ? [k, spec.bridgeOp] : [k])),
);

/**
 * Single authoritative read-only mutation guard for `checkBridgeOpCapability`.
 * Consults `ORGAN_CONTRACTS` + `INTERNAL_BRIDGE_CONTRACTS` so no new mutating organ op
 * can silently bypass read-only subagent enforcement.
 */
export function isMutatingOrganOp(op: string, args?: unknown): boolean {
  const payload = asObj(args) ?? {};
  const direct =
    (ORGAN_CONTRACTS as Record<string, OrganOpContract>)[op] ?? INTERNAL_BRIDGE_CONTRACTS[op];
  if (direct) {
    return typeof direct.mutates === "function" ? direct.mutates(payload) : direct.mutates;
  }
  if (op.startsWith("tx.")) return true;
  if (op.startsWith("fs.") && !READ_ONLY_FS_OPS.has(op)) return true;
  return false;
}

/**
 * Derive QuickJS/prelude detection regexes directly from `ORGAN_CONTRACTS` so newly added
 * organ namespaces or `fs.*` methods (like `fs.transform`, `lab.sync`, `lab.list`) are
 * never forgotten in `PRELUDE_TOOL_RE` / `BRIDGE_NS_RE` / `FS_BRIDGE_RE`.
 */
export function buildOrganPreludeRegexes(): {
  PRELUDE_TOOL_RE: RegExp;
  BRIDGE_NS_RE: RegExp;
  FS_BRIDGE_RE: RegExp;
} {
  const fsMethods = Object.keys(ORGAN_CONTRACTS)
    .filter((k) => k.startsWith("fs."))
    .map((k) => k.slice(3));
  const fsBridgeMethods = fsMethods.filter((m) => m !== "read" && m !== "readText" && m !== "readJson");
  const extraNamespaces = ["survey", "code", "docs", "graph", "web", "sh", "delta"];
  const allPreludeNamespaces = [
    ...new Set([
      ...ORGAN_NAMESPACES.filter((ns) => ns !== "fs" && ns !== "probe"),
      ...extraNamespaces,
    ]),
  ];
  const allBridgeNamespaces = [
    ...new Set([
      ...ORGAN_NAMESPACES.filter((ns) => ns !== "fs" && ns !== "probe" && ns !== "tx"),
      "code", "docs", "graph", "delta",
    ]),
  ];
  const nsAlt = allPreludeNamespaces.map((n) => `${n}\\.`).join("|");
  const bridgeAlt = allBridgeNamespaces.join("|");
  return {
    PRELUDE_TOOL_RE: new RegExp(
      `\\b(?:fs\\.(?:${fsMethods.join("|")})|survey\\.(?:code|corpus)|${nsAlt})\\b|(?<![.$\\w])(?:read|grep|find|ls|refs|diff|sh|batch|probe|docs_search|edit|write|lsp_validate|jobs)\\s*(?:\\(|\\.)|(?<![.$\\w])\\$last\\b`,
    ),
    BRIDGE_NS_RE: new RegExp(`\\b(?:${bridgeAlt})\\s*\\.|(?<![.$\\w])probe\\s*(?:\\(|\\.)`),
    FS_BRIDGE_RE: new RegExp(`\\bfs\\.(?:${fsBridgeMethods.join("|")})\\b`),
  };
}

/** Zero-newline JS snippet creating `globalThis.lab` from the shared contract (used in QuickJS & Node 24). */
export function buildLabClientJsSnippet(): string {
  return (
    `if(!globalThis.lab){` +
    `const _lB=(a,b)=>typeof a==="string"&&a.trim()?{branch:a.trim(),...(b&&typeof b==="object"?b:{})}:(a&&typeof a==="object"?a:{});` +
    `const _lP=(a,b)=>Array.isArray(a)?{paths:a,...(b&&typeof b==="object"?b:{})}:typeof a==="string"?{paths:[a],...(b&&typeof b==="object"?b:{})}:(a&&typeof a==="object"?a:{});` +
    `globalThis.lab={` +
    `async status(a,b){return await _rt("lab.status",_lB(a,b));},` +
    `async list(opts={}){return await _rt("lab.list",opts&&typeof opts==="object"?opts:{});},` +
    `async diff(a,b){return await _rt("lab.diff",_lP(a,b));},` +
    `async promote(a,b){return await _rt("lab.promote",_lP(a,b));},` +
    `async sync(a,b){return await _rt("lab.sync",_lB(a,b));},` +
    `async reset(a,b){return await _rt("lab.reset",_lB(a,b));},` +
    `async compare(a,b){const o=b&&typeof b==="object"?b:{};const p=Array.isArray(a)?{branches:a,...o}:(a&&typeof a==="object"?{...a,...o}:o);return await _rt("lab.compare",p);},` +
    `async bisect(a,b){const o=b&&typeof b==="object"?b:{};const p=typeof a==="string"?{check:a,...o}:(a&&typeof a==="object"?{...a,...o}:o);return await _rt("lab.bisect",p);}` +
    `};}`
  );
}

/**
 * Python 3 organ namespace parity block derived from `ORGAN_CONTRACTS`.
 * Ensures every declared organ namespace (`fs`, `s1`, `gh`, `lib`, `lab`, etc.) and every
 * declared method (`camelCase` + `snake_case`) is present in `interpreter: "python3"`.
 */
export function buildPythonOrganParitySnippet(): string {
  const manifestJson = JSON.stringify(getOrganNamespaceMethods());
  return `
_ORGAN_MANIFEST = json.loads(${JSON.stringify(manifestJson)})

class _FsNs:
    def read(self, path, **opts):
        r = _rpc("bridge", "fs.read", {"path": str(path), **opts})
        if isinstance(r, dict):
            if r.get("ok") is False:
                raise RuntimeError(r.get("error") or "fs.read failed")
            if isinstance(r.get("text"), str):
                return r["text"]
            if isinstance(r.get("value"), str):
                return r["value"]
        return r if isinstance(r, str) else str(r if r is not None else "")
    def readText(self, path, **opts):
        return self.read(path, **opts)
    read_text = readText
    def readJson(self, path):
        return fs_read_json(path)
    read_json = readJson
    def readLines(self, path, **opts):
        r = _rpc("bridge", "fs.readLines", {"path": str(path), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.readLines failed")
        return r
    read_lines = readLines
    def readJsonl(self, path, **opts):
        r = _rpc("bridge", "fs.readJsonl", {"path": str(path), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.readJsonl failed")
        return r
    read_jsonl = readJsonl
    def statBatch(self, paths):
        r = _rpc("bridge", "fs.statBatch", {"paths": [str(p) for p in (paths or [])]})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.statBatch failed")
        return r.get("results") if isinstance(r, dict) and isinstance(r.get("results"), list) else r
    stat_batch = statBatch
    def stat(self, path):
        res = self.statBatch([path])
        return res[0] if isinstance(res, list) and res else res
    def exists(self, path):
        st = self.stat(path)
        return bool(isinstance(st, dict) and st.get("exists") and not st.get("refused"))
    def list(self, path="."):
        r = _rpc("bridge", "nav.ls", {"path": str(path)})
        return r.get("entries", []) if isinstance(r, dict) else r
    def readdir(self, path=".", **opts):
        r = _rpc("bridge", "fs.readdir", {"path": str(path), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.readdir failed")
        return r.get("entries", []) if isinstance(r, dict) else r
    def mkdir(self, path, **opts):
        r = _rpc("bridge", "fs.mkdir", {"path": str(path), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.mkdir failed")
        return r
    def copy(self, src, dest, **opts):
        r = _rpc("bridge", "fs.copy", {"src": str(src), "dest": str(dest), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.copy failed")
        return r
    def write(self, path, content, **opts):
        r = _rpc("bridge", "fs.write", {"path": str(path), "content": content, **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.write failed")
        return r
    def rm(self, path, **opts):
        r = _rpc("bridge", "fs.rm", {"path": str(path), **opts})
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.rm failed")
        return r
    def updateJson(self, path, mutator_fn, **opts):
        if not callable(mutator_fn):
            raise TypeError("fs.updateJson(path, mutator_fn) requires a callable")
        doc = self.readJson(path)
        ret = mutator_fn(doc)
        next_doc = doc if ret is None else ret
        payload = {"path": str(path), "nextJson": json.dumps(next_doc)}
        if opts.get("allowRedactedWrite") is True or opts.get("allow_redacted_write") is True:
            payload["allowRedactedWrite"] = True
        r = _rpc("bridge", "fs.writeJsonAtomic", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.updateJson failed")
        return r
    update_json = updateJson
    def transform(self, paths_or_list, fn, **opts):
        if not callable(fn):
            raise TypeError("fs.transform(paths, fn) requires a callable")
        raw_list = paths_or_list if isinstance(paths_or_list, (list, tuple)) else [paths_or_list]
        paths = []
        seen = set()
        for it in raw_list:
            p = it.strip() if isinstance(it, str) else (it.get("path", "").strip() if isinstance(it, dict) else "")
            if p and p not in seen:
                seen.add(p)
                paths.append(p)
        edits = []
        unchanged = 0
        for p in paths:
            raw = self.read(p)
            nxt = fn(raw, p)
            if nxt is None or nxt == raw:
                unchanged += 1
                continue
            edits.append({"path": p, "before": raw, "after": str(nxt)})
        if not edits:
            return {"ok": True, "files": [], "modified": 0, "unchanged": unchanged}
        payload = {"edits": edits}
        if opts.get("dryRun") is True or opts.get("dry_run") is True:
            payload["dryRun"] = True
        if opts.get("allowSyntax") is True or opts.get("allow_syntax") is True:
            payload["allowSyntax"] = True
        r = _rpc("bridge", "fs.writeBatchAtomic", payload)
        if isinstance(r, dict) and r.get("ok") is False:
            raise RuntimeError(r.get("error") or "fs.transform failed")
        return {**(r if isinstance(r, dict) else {"ok": True}), "unchanged": unchanged}

class _S1Ns:
    def bool(self, state, instructions, **opts):
        return s1_bool(state, instructions, **opts)
    def choice(self, state, instructions, criteria, **opts):
        return s1_choice(state, instructions, criteria, **opts)
    def score(self, state, instructions, criteria=None, **opts):
        return s1_score(state, instructions, criteria, **opts)
    def filter(self, items, instructions, **opts):
        return s1_filter(items, instructions, **opts)
    def rank(self, items, rubric, top_k_or_opts=None, **opts):
        return s1_rank(items, rubric, top_k_or_opts, **opts)

class _GhNs:
    def pr(self, num=None, **opts):
        payload = {"action": "pr", **opts}
        if isinstance(num, dict):
            payload.update(num)
        elif num is not None:
            payload["num"] = num
        return _rpc("bridge", "gh_query", payload)
    def checks(self, num=None, **opts):
        payload = {"action": "checks", **opts}
        if isinstance(num, dict):
            payload.update(num)
        elif num is not None:
            payload["num"] = num
        return _rpc("bridge", "gh_query", payload)
    def reviewThreads(self, num=None, **opts):
        payload = {"action": "reviewthreads", **opts}
        if isinstance(num, dict):
            payload.update(num)
        elif num is not None:
            payload["num"] = num
        return _rpc("bridge", "gh_query", payload)
    review_threads = reviewThreads

class _LibNs:
    def save(self, name, source, doc="", **opts):
        return _rpc("bridge", "lib.save", {"name": str(name), "source": str(source), "doc": str(doc or ""), **opts})
    def call(self, name, *args):
        return _rpc("bridge", "lib.call", {"name": str(name), "args": list(args)})
    def list(self):
        return _rpc("bridge", "lib.list", {})
    def inspect(self, name, **opts):
        return _rpc("bridge", "lib.inspect", {"name": str(name), **opts})
    def remove(self, name, **opts):
        return _rpc("bridge", "lib.remove", {"name": str(name), **opts})

def _spill_rank(ev_id, rubric, top_k_or_opts=None, **opts):
    if isinstance(top_k_or_opts, (int, float)) and not isinstance(top_k_or_opts, bool):
        opts = {"topK": int(top_k_or_opts), **opts}
    elif isinstance(top_k_or_opts, dict):
        opts = {**top_k_or_opts, **opts}
    r = _rpc("bridge", "spill.rank", {"id": str(ev_id), "rubric": str(rubric or ""), "opts": opts})
    if isinstance(r, dict) and r.get("ok") is False:
        raise RuntimeError(r.get("error") or "spill.rank failed")
    items = (r.get("items") or []) if isinstance(r, dict) else []
    if not items:
        return []
    ranked = s1_rank([f"{it.get('label', '')}\\n{it.get('text', '')}" for it in items], rubric, opts)
    return [{"label": items[x["index"]].get("label"), "item": items[x["index"]].get("value", items[x["index"]].get("text")), "score": x["score"], "index": x["index"]} for x in ranked]

_SpillNs.rank = staticmethod(_spill_rank)
_FramesNs.rank = staticmethod(_spill_rank)

def _tx_transaction(self, fn):
    b = _rpc("bridge", "tx.begin", {})
    if not isinstance(b, dict) or b.get("ok") is False or not b.get("txId"):
        raise RuntimeError((b or {}).get("error") if isinstance(b, dict) else "tx.begin failed")
    tx_id = b["txId"]
    class _TxHandle:
        def read(self, p, **kw):
            return read(p, **kw)
        def write(self, path, content, overwrite=True):
            _rpc("bridge", "tx.capture", {"txId": tx_id, "path": str(path)})
            res = write(path, content, overwrite=overwrite)
            _rpc("bridge", "tx.capture", {"txId": tx_id, "path": str(path), "phase": "after"})
            return res
        def edit(self, input_or_obj, **kw):
            payload = {"input": input_or_obj, **kw} if isinstance(input_or_obj, str) else {**input_or_obj, **kw}
            for m in re.finditer(r"^\\[([^\\]#\\r\\n]+)#[^\\]]+\\]", str(payload.get("input", "")), re.M):
                _rpc("bridge", "tx.capture", {"txId": tx_id, "path": m.group(1).strip()})
            res = edit(payload)
            return res
    try:
        out = fn(_TxHandle())
        _rpc("bridge", "tx.commit", {"txId": tx_id})
        return out
    except Exception:
        try:
            _rpc("bridge", "tx.rollback", {"txId": tx_id})
        except Exception:
            pass
        raise

_TxNs.transaction = _tx_transaction

def _verify_lsp(self, paths=None, **opts):
    payload = dict(opts)
    if isinstance(paths, (list, tuple)):
        payload["paths"] = [str(p) for p in paths]
    elif isinstance(paths, str):
        payload["paths"] = [paths]
    elif isinstance(paths, dict):
        payload.update(paths)
    return _rpc("bridge", "verify.lsp", payload)

def _verify_test_audit(self, paths=None, **opts):
    payload = dict(opts)
    if isinstance(paths, (list, tuple)):
        payload["paths"] = [str(p) for p in paths]
    elif isinstance(paths, str):
        payload["paths"] = [paths]
    elif isinstance(paths, dict):
        payload.update(paths)
    return _rpc("bridge", "verify.testAudit", payload)

def _verify_fail_before_fix(self, test_path_or_cmd=None, command=None, **opts):
    payload = dict(opts)
    if isinstance(test_path_or_cmd, dict):
        payload.update(test_path_or_cmd)
    elif isinstance(test_path_or_cmd, str) and isinstance(command, str):
        payload.update({"testPath": test_path_or_cmd, "command": command})
    elif isinstance(test_path_or_cmd, str):
        payload["command"] = test_path_or_cmd
    return _rpc("bridge", "verify.failBeforeFix", payload)

_VerifyNs.lsp = _verify_lsp
_VerifyNs.testAudit = _verify_test_audit
_VerifyNs.test_audit = _verify_test_audit
_VerifyNs.failBeforeFix = _verify_fail_before_fix
_VerifyNs.fail_before_fix = _verify_fail_before_fix

def _verify_perturb(self, target_or_opts=None, **opts):
    payload = dict(opts)
    if isinstance(target_or_opts, dict):
        payload.update(target_or_opts)
    elif isinstance(target_or_opts, (list, tuple)):
        payload["files"] = [str(p) for p in target_or_opts]
    elif isinstance(target_or_opts, str):
        payload["files"] = [target_or_opts]
    return _rpc("bridge", "verify.perturb", payload)

def _probe_fuzz(self, target_or_opts=None, arbitraries=None, **opts):
    payload = dict(opts)
    if isinstance(target_or_opts, dict) and arbitraries is None:
        payload.update(target_or_opts)
    else:
        if target_or_opts is not None:
            payload["target"] = str(target_or_opts)
        if arbitraries is not None:
            payload["arbitraries"] = arbitraries
    return _rpc("bridge", "probe.fuzz", payload)

_VerifyNs.perturb = _verify_perturb
def _verify_prosecute(self, faults_or_opts=None, suites=None, **opts):
    payload = dict(opts)
    if isinstance(faults_or_opts, dict):
        payload.update(faults_or_opts)
    elif isinstance(faults_or_opts, (list, tuple)):
        payload["faults"] = list(faults_or_opts)
    if suites is not None:
        payload["suites"] = suites
    return _rpc("bridge", "verify.prosecute", payload)
_VerifyNs.prosecute = _verify_prosecute
_ProbeNs.fuzz = _probe_fuzz

fs = _FsNs()
s1 = _S1Ns()
gh = _GhNs()
lib = _LibNs()
`;
}
