// Counterexample Shrinking (`fc` + `Decimal` + `probe.fuzz`) & Perturbed-World Oracles
// (`verify.perturb`: Crash-Reopen Commutativity + Decimal-Midpoint Shadow Sweep + Changed-Line Mutants).
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type DecimalType from "decimal.js";
import type * as FastCheckType from "fast-check";
import type * as TsType from "typescript";
import { isSecretWorkspacePath, redactSecretsText } from "./secret-redactor.ts";
import { computeLineDiffHunks } from "./v8-patch-object.ts";
import { attachSqlDecorator, parseUnifiedDiffText, splitLogicalLines } from "./v8-tool-decorators.ts";
import { applySafeTwinOverlayEntry, runShellWithGroupTimeout } from "./v8-trace-engine.ts";

const nodeRequire = createRequire(import.meta.url);

// ============================================================================
// 1. Lazy Shadowable `fc` (fast-check v4 + v3 Compat Shims) & `Decimal`
// ============================================================================

export type FastCheckWithCompat = typeof FastCheckType & {
  unicodeString: (constraints?: Record<string, unknown>) => unknown;
  fullUnicodeString: (constraints?: Record<string, unknown>) => unknown;
  asciiString: (constraints?: Record<string, unknown>) => unknown;
  hexaString: (constraints?: Record<string, unknown>) => unknown;
  string16bits: (constraints?: Record<string, unknown>) => unknown;
  char: () => unknown;
  unicode: () => unknown;
  ascii: () => unknown;
  hexa: () => unknown;
  char16bits: () => unknown;
};

let cachedFc: FastCheckWithCompat | undefined;
function enrichFastCheckAssertionError(err: unknown): Error {
  const baseErr = err instanceof Error ? err : new Error(String(err));
  const msg = String(baseErr.message || "");
  const cause = (baseErr as { cause?: unknown }).cause;
  let causeLine = "";
  if (cause !== undefined) {
    if (cause instanceof Error) {
      const cleanCauseMsg = String(cause.message || "")
        .replace(/\s*\n\s*/g, " ")
        .replace(/\s{2,}/g, " ")
        .trim();
      causeLine = cleanCauseMsg
        ? `${cause.name || "Error"}: ${cleanCauseMsg}`
        : (cause.name || "Error");
    } else {
      causeLine = String(cause).replace(/\s*\n\s*/g, " ").trim();
    }
  }
  if (!causeLine) return baseErr;
  const lines = msg.split(/\r?\n/);
  const firstLine = (lines[0] || "Property failed").trim();
  const counterexampleLine = lines.find((l) => /^Counterexample:/i.test(l.trim()))?.trim();
  const headlineParts = [firstLine];
  if (counterexampleLine && !firstLine.includes(counterexampleLine)) {
    headlineParts.push(counterexampleLine);
  }
  headlineParts.push(`Cause: ${causeLine}`);
  const filteredRest = lines
    .slice(1)
    .filter((l) => !/^Hint:\s*Enable verbose mode/i.test(l.trim()))
    .join("\n")
    .trim();
  const nextMessage = filteredRest
    ? `${headlineParts.join(" — ")}\n${filteredRest}`
    : headlineParts.join(" — ");
  try {
    baseErr.message = nextMessage;
    if (typeof baseErr.stack === "string") {
      const nl = baseErr.stack.indexOf("\n");
      const restStack = nl >= 0 ? baseErr.stack.slice(nl) : "";
      baseErr.stack = `${baseErr.name || "Error"}: ${nextMessage}${restStack}`;
    }
    return baseErr;
  } catch {
    const wrapped = new Error(nextMessage, { cause });
    wrapped.name = baseErr.name || "Error";
    return wrapped;
  }
}

export function getLazyFastCheck(): FastCheckWithCompat {
  if (cachedFc) return cachedFc;
  const raw = nodeRequire("fast-check") as typeof FastCheckType;
  const fcObj: Record<string, unknown> = { ...raw };
  const fcAny = fcObj as any;

  // Always surface the inner AssertionError / cause message on line 1 instead of hiding behind "Hint: Enable verbose mode"
  if (typeof raw.assert === "function") {
    fcAny.assert = (...args: unknown[]) => {
      try {
        const out = (raw.assert as (...a: unknown[]) => unknown)(...args);
        if (out && typeof (out as PromiseLike<unknown>).then === "function") {
          return Promise.resolve(out).catch((err) => {
            throw enrichFastCheckAssertionError(err);
          });
        }
        return out;
      } catch (err) {
        throw enrichFastCheckAssertionError(err);
      }
    };
  }

  // v3 -> v4 compatibility shims so pretraining habits from either v3 or v4 never throw TypeError
  if (typeof fcAny.unicodeString !== "function") {
    fcAny.unicodeString = (c?: Record<string, unknown>) =>
      raw.string({ ...(c && typeof c === "object" ? c : {}), unit: "grapheme" });
  }
  if (typeof fcAny.fullUnicodeString !== "function") {
    fcAny.fullUnicodeString = (c?: Record<string, unknown>) =>
      raw.string({ ...(c && typeof c === "object" ? c : {}), unit: "grapheme" });
  }
  if (typeof fcAny.asciiString !== "function") {
    fcAny.asciiString = (c?: Record<string, unknown>) =>
      raw.string({ ...(c && typeof c === "object" ? c : {}), unit: "grapheme-ascii" });
  }
  if (typeof fcAny.hexaString !== "function") {
    const hexChar = raw.constantFrom(..."0123456789abcdef");
    fcAny.hexaString = (c?: Record<string, unknown>) =>
      raw.string({ ...(c && typeof c === "object" ? c : {}), unit: hexChar });
  }
  if (typeof fcAny.string16bits !== "function") {
    fcAny.string16bits = (c?: Record<string, unknown>) =>
      raw.string({ ...(c && typeof c === "object" ? c : {}), unit: "binary-ascii" });
  }
  if (typeof fcAny.char !== "function") {
    fcAny.char = () => raw.string({ minLength: 1, maxLength: 1 });
  }
  if (typeof fcAny.unicode !== "function") {
    fcAny.unicode = () => raw.string({ minLength: 1, maxLength: 1, unit: "grapheme" });
  }
  if (typeof fcAny.ascii !== "function") {
    fcAny.ascii = () => raw.integer({ min: 0, max: 127 }).map((n) => String.fromCharCode(n));
  }
  if (typeof fcAny.hexa !== "function") {
    fcAny.hexa = () => raw.constantFrom(..."0123456789abcdef");
  }
  if (typeof fcAny.char16bits !== "function") {
    fcAny.char16bits = () => raw.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n));
  }

  cachedFc = fcObj as unknown as FastCheckWithCompat;
  return cachedFc;
}

let cachedDecimal: typeof DecimalType | undefined;
export function getLazyDecimal(): typeof DecimalType {
  if (cachedDecimal) return cachedDecimal;
  const mod = nodeRequire("decimal.js");
  cachedDecimal = (mod?.Decimal ?? mod?.default ?? mod) as typeof DecimalType;
  return cachedDecimal;
}

let cachedTs: typeof TsType | null | undefined;
function getLazyTs(): typeof TsType | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = nodeRequire("typescript") as typeof TsType;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

// ============================================================================
// 2. `probe.fuzz(targetOrFn, arbitraries?, opts?)`
// ============================================================================

export interface ProbeFuzzOptions {
  numRuns?: number;
  runs?: number;
  timeoutMs?: number;
  seed?: number;
  cwd?: string;
  check?: ((output: unknown, ...inputs: unknown[]) => unknown) | string;
  property?: ((...inputs: unknown[]) => unknown) | string;
  arbitraries?: unknown;
}

export interface ProbeFuzzResult {
  ok: boolean;
  failed: boolean;
  target: string;
  numRuns: number;
  numSkips: number;
  numShrinks: number;
  seed: number;
  counterexample: unknown[] | null;
  counterexamplePath: string | null;
  error: string | null;
  durationMs: number;
}

function isFastCheckArbitrary(val: unknown): boolean {
  return Boolean(
    val
    && typeof val === "object"
    && typeof (val as Record<string, unknown>).generate === "function"
    && typeof (val as Record<string, unknown>).canShrinkWithoutContext === "function",
  );
}

function parseParamNamesFromFn(fn: Function): string[] {
  const src = Function.prototype.toString.call(fn);
  const paren = /^[^(]*\(([^)]*)\)/.exec(src);
  if (paren && paren[1] !== undefined) {
    return paren[1]
      .split(",")
      .map((p) => p.replace(/=[\s\S]*$/, "").replace(/:[\s\S]*$/, "").replace(/^\.\.\./, "").trim())
      .filter(Boolean);
  }
  const arrowSingle = /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/.exec(src);
  return arrowSingle?.[1] ? [arrowSingle[1]] : [];
}

function inferDefaultArbitrariesForFn(fn: Function, fc: FastCheckWithCompat): unknown[] {
  const names = parseParamNamesFromFn(fn);
  if (names.length === 0) {
    return [
      fc.oneof(
        fc.integer({ min: 0, max: 100_000 }).map((n) => n / 1000),
        fc.integer({ min: -10_000, max: 10_000 }),
        fc.double({ min: -1e5, max: 1e5, noNaN: true, noDefaultInfinity: true }),
      ),
    ];
  }
  return names.map((rawName) => {
    const name = rawName.toLowerCase();
    if (/^(?:str|text|name|id|key|slug|path|msg|message|code|currency|label|title|input|s)$/.test(name)) {
      return fc.string({ maxLength: 32 });
    }
    if (/^(?:flag|ok|enabled|active|strict|is[a-z]+|has[a-z]+|b)$/.test(name)) {
      return fc.boolean();
    }
    if (/^(?:arr|list|items|rows|values|xs|entries|records)$/.test(name)) {
      return fc.array(fc.integer({ min: -1000, max: 1000 }), { maxLength: 12 });
    }
    if (/^(?:count|index|idx|len|length|limit|size|decimals|scale|precision|retries|page)$/.test(name)) {
      return fc.integer({ min: 0, max: 100 });
    }
    // Numeric / money / general default: decimal-friendly 3dp grid + integers + doubles
    return fc.oneof(
      fc.integer({ min: -50_000, max: 50_000 }).map((n) => n / 1000),
      fc.integer({ min: -10_000, max: 10_000 }),
      fc.double({ min: -1e5, max: 1e5, noNaN: true, noDefaultInfinity: true }),
    );
  });
}

function resolveArbitrariesList(
  rawArbitraries: unknown,
  fn: Function,
  fc: FastCheckWithCompat,
): unknown[] {
  if (rawArbitraries === undefined || rawArbitraries === null) {
    return inferDefaultArbitrariesForFn(fn, fc);
  }
  if (typeof rawArbitraries === "function") {
    const out = (rawArbitraries as (f: FastCheckWithCompat) => unknown)(fc);
    return resolveArbitrariesList(out, fn, fc);
  }
  if (isFastCheckArbitrary(rawArbitraries)) {
    return [rawArbitraries];
  }
  if (Array.isArray(rawArbitraries)) {
    if (rawArbitraries.length === 0) return inferDefaultArbitrariesForFn(fn, fc);
    return rawArbitraries.map((item) => {
      if (isFastCheckArbitrary(item)) return item;
      if (typeof item === "string") return parseStringArbitraryDescriptor(item, fc);
      return fc.constant(item);
    });
  }
  if (typeof rawArbitraries === "string") {
    return [parseStringArbitraryDescriptor(rawArbitraries, fc)];
  }
  return inferDefaultArbitrariesForFn(fn, fc);
}

function parseStringArbitraryDescriptor(desc: string, fc: FastCheckWithCompat): unknown {
  const s = desc.trim().toLowerCase();
  if (s === "int" || s === "integer") return fc.integer();
  if (s === "nat" || s === "uint") return fc.nat();
  if (s === "float" || s === "double" || s === "number") return fc.double({ noNaN: true, noDefaultInfinity: true });
  if (s === "decimal" || s === "money" || s === "amount") {
    return fc.integer({ min: 0, max: 100_000 }).map((n) => n / 1000);
  }
  if (s === "string" || s === "str") return fc.string();
  if (s === "unicode" || s === "unicodestring") return fc.unicodeString();
  if (s === "ascii" || s === "asciistring") return fc.asciiString();
  if (s === "hex" || s === "hexa" || s === "hexastring") return fc.hexaString();
  if (s === "bool" || s === "boolean") return fc.boolean();
  // Safe expression evaluation like "fc.integer({ min: 1, max: 100 })"
  if (s.startsWith("fc.")) {
    try {
      const fn = new Function("fc", `return (${desc});`);
      const arb = fn(fc);
      if (isFastCheckArbitrary(arb)) return arb;
    } catch {}
  }
  return fc.anything();
}

async function importTargetModuleSymbol(
  targetSpec: string,
  cwd: string,
): Promise<{ fn: Function; label: string; absPath: string; symbol: string }> {
  const clean = targetSpec.trim();
  const dbl = clean.indexOf("::");
  let relPath = "";
  let symbol = "";
  if (dbl > 0) {
    relPath = clean.slice(0, dbl).trim();
    symbol = clean.slice(dbl + 2).trim();
  } else {
    const colon = clean.lastIndexOf(":");
    if (colon > 0) {
      relPath = clean.slice(0, colon).trim();
      symbol = clean.slice(colon + 1).trim();
    }
  }
  if (!relPath || !symbol) {
    throw new Error(`Invalid probe.fuzz target '${targetSpec}' (expected 'path/to/mod.ts::fnName' or a live JS function)`);
  }
  const absPath = isAbsolute(relPath) ? resolve(relPath) : resolve(cwd, relPath);
  if (isSecretWorkspacePath(absPath)) {
    throw new Error(`Refused secret workspace path in probe.fuzz: ${relPath}`);
  }
  if (!existsSync(absPath)) {
    throw new Error(`probe.fuzz target file not found: ${relPath}`);
  }
  const url = `${pathToFileURL(absPath).href}?jeito_fuzz=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const mod = await import(url);
  const fn = mod[symbol] ?? mod.default?.[symbol] ?? (symbol === "default" ? mod.default : undefined);
  if (typeof fn !== "function") {
    const available = Object.keys(mod).filter((k) => typeof mod[k] === "function").slice(0, 10);
    throw new Error(`Export '${symbol}' not found as a function in ${relPath} (available: ${available.join(", ") || "none"})`);
  }
  return { fn, label: `${relPath}::${symbol}`, absPath, symbol };
}

function compileOptionalPredicate(
  raw: unknown,
  fc: FastCheckWithCompat,
  Decimal: typeof DecimalType,
): Function | undefined {
  if (typeof raw === "function") return raw;
  if (typeof raw === "string" && raw.trim()) {
    const fn = new Function("fc", "Decimal", `return (${raw});`)(fc, Decimal);
    if (typeof fn === "function") return fn;
  }
  return undefined;
}

export async function runProbeFuzz(
  targetOrFn: unknown,
  arbitrariesOrOpts?: unknown,
  maybeOpts?: ProbeFuzzOptions,
  ctx?: { cwd?: string },
): Promise<ProbeFuzzResult> {
  const startedAt = performance.now();
  const fc = getLazyFastCheck();
  const Decimal = getLazyDecimal();

  let target: unknown = targetOrFn;
  let rawArbitraries: unknown = arbitrariesOrOpts;
  let opts: ProbeFuzzOptions = (maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {}) as ProbeFuzzOptions;

  // Support options-object 1-arg call: `probe.fuzz({ target, arbitraries, check, numRuns, timeoutMs, seed })`
  if (
    targetOrFn
    && typeof targetOrFn === "object"
    && !Array.isArray(targetOrFn)
    && !isFastCheckArbitrary(targetOrFn)
    && ("target" in (targetOrFn as Record<string, unknown>) || "fn" in (targetOrFn as Record<string, unknown>))
  ) {
    const obj = targetOrFn as Record<string, unknown>;
    target = obj.target ?? obj.fn;
    rawArbitraries = obj.arbitraries ?? obj.arbs ?? arbitrariesOrOpts;
    opts = { ...(obj as ProbeFuzzOptions), ...opts };
  } else if (
    arbitrariesOrOpts
    && typeof arbitrariesOrOpts === "object"
    && !Array.isArray(arbitrariesOrOpts)
    && !isFastCheckArbitrary(arbitrariesOrOpts)
    && maybeOpts === undefined
  ) {
    // 2-arg call: `probe.fuzz(fn, { numRuns: 200, seed: 42 })`
    opts = arbitrariesOrOpts as ProbeFuzzOptions;
    rawArbitraries = opts.arbitraries;
  }

  const cwd = opts.cwd || ctx?.cwd || process.cwd();
  const numRuns = Math.max(1, Math.min(5000, Math.floor(Number(opts.numRuns ?? opts.runs ?? 200) || 200)));
  const timeoutMs = Math.max(20, Math.min(15_000, Math.floor(Number(opts.timeoutMs ?? 500) || 500)));

  let targetFn: Function;
  let targetLabel = "(fn)";
  let isModuleTarget = false;

  if (typeof target === "function") {
    targetFn = target;
    targetLabel = target.name || "(anonymous)";
  } else if (typeof target === "string") {
    const trimmed = target.trim();
    if (/^(?:async\s+)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(trimmed)) {
      const compiled = compileOptionalPredicate(trimmed, fc, Decimal);
      if (!compiled) throw new Error("probe.fuzz() could not compile inline function expression");
      targetFn = compiled;
      targetLabel = "(inline)";
    } else {
      const resolved = await importTargetModuleSymbol(trimmed, cwd);
      targetFn = resolved.fn;
      targetLabel = resolved.label;
      isModuleTarget = true;
    }
  } else {
    throw new TypeError("probe.fuzz(targetOrFn, arbitraries?, opts?) expects a function or 'path/to/mod.ts::fnName'");
  }

  const checkFn = compileOptionalPredicate(opts.check ?? opts.property, fc, Decimal);
  const arbs = resolveArbitrariesList(rawArbitraries, targetFn, fc);

  const invokePredicate = (...inputs: unknown[]): unknown => {
    if (checkFn && isModuleTarget) {
      const out = targetFn(...inputs);
      if (out && typeof (out as Promise<unknown>).then === "function") {
        return (out as Promise<unknown>).then((resolved) => checkFn(resolved, ...inputs));
      }
      return checkFn(out, ...inputs);
    }
    if (checkFn && !isModuleTarget) {
      const out = targetFn(...inputs);
      if (out && typeof (out as Promise<unknown>).then === "function") {
        return (out as Promise<unknown>).then((resolved) => checkFn(resolved, ...inputs));
      }
      return checkFn(out, ...inputs);
    }
    const res = targetFn(...inputs);
    if (isModuleTarget) {
      const validateOut = (v: unknown): boolean => {
        if (typeof v === "number" && Number.isNaN(v)) {
          throw new Error(`${targetLabel}(${inputs.map((x) => JSON.stringify(x)).join(", ")}) returned NaN`);
        }
        return true;
      };
      if (res && typeof (res as Promise<unknown>).then === "function") {
        return (res as Promise<unknown>).then(validateOut);
      }
      return validateOut(res);
    }
    return res;
  };

  const isAsync =
    targetFn.constructor?.name === "AsyncFunction"
    || checkFn?.constructor?.name === "AsyncFunction";

  const checkParams: Record<string, unknown> = {
    numRuns,
    interruptAfterTimeLimit: timeoutMs,
    markInterruptAsFailure: false,
    ...(typeof opts.seed === "number" && Number.isFinite(opts.seed) ? { seed: opts.seed } : {}),
  };

  let runDetails: any;
  if (isAsync) {
    const prop = (fc.asyncProperty as any)(...arbs, async (...inputs: unknown[]) => invokePredicate(...inputs));
    runDetails = await (fc.check as any)(prop, checkParams);
  } else {
    const prop = (fc.property as any)(...arbs, (...inputs: unknown[]) => invokePredicate(...inputs));
    runDetails = (fc.check as any)(prop, checkParams);
  }

  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
  const errMsg = runDetails.errorInstance instanceof Error
    ? runDetails.errorInstance.message
    : (runDetails.error ? String(runDetails.error) : null);

  return {
    ok: !runDetails.failed,
    failed: Boolean(runDetails.failed),
    target: targetLabel,
    numRuns: Number(runDetails.numRuns ?? 0),
    numSkips: Number(runDetails.numSkips ?? 0),
    numShrinks: Number(runDetails.numShrinks ?? 0),
    seed: Number(runDetails.seed ?? 0),
    counterexample: Array.isArray(runDetails.counterexample) ? runDetails.counterexample : null,
    counterexamplePath: typeof runDetails.counterexamplePath === "string" ? runDetails.counterexamplePath : null,
    error: errMsg,
    durationMs,
  };
}

export interface DisagreementWitness {
  index: number;
  input: unknown;
  outA: unknown;
  outB: unknown;
}

export interface ProbeDisagreeOptions {
  numRuns?: number;
  maxWitnesses?: number;
  seed?: number;
  timeoutMs?: number;
  spreadTuple?: boolean;
  cwd?: string;
}

export interface ProbeDisagreeResult {
  ok: true;
  equivalent: boolean;
  totalChecked: number;
  disagreeCount: number;
  firstWitness: DisagreementWitness | null;
  witnesses: DisagreementWitness[];
  durationMs: number;
}

function canonicalCompareKey(v: unknown): string {
  if (v === undefined) return "__undef__";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "__NaN__";
    if (Object.is(v, -0)) return "0";
  }
  if (typeof v === "bigint") return `${v.toString()}n`;
  try {
    return JSON.stringify(v, (_k, val) => {
      if (typeof val === "bigint") return `${val.toString()}n`;
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(val as Record<string, unknown>).sort()) {
          sorted[key] = (val as Record<string, unknown>)[key];
        }
        return sorted;
      }
      return val;
    });
  } catch {
    return String(v);
  }
}

export async function runProbeDisagree(
  targetA: unknown,
  targetB: unknown,
  inputsOrArbitraries?: unknown,
  maybeOpts?: ProbeDisagreeOptions,
  ctx?: { cwd?: string },
): Promise<ProbeDisagreeResult> {
  const startedAt = performance.now();
  const fc = getLazyFastCheck();
  const Decimal = getLazyDecimal();
  const opts: ProbeDisagreeOptions = (maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {}) as ProbeDisagreeOptions;
  const cwd = opts.cwd || ctx?.cwd || process.cwd();
  const maxWitnesses = Math.max(1, Math.min(200, Math.floor(Number(opts.maxWitnesses ?? 12) || 12)));

  const resolveCallable = async (t: unknown, labelName: string): Promise<Function> => {
    if (typeof t === "function") return t;
    if (typeof t === "string") {
      const trimmed = t.trim();
      if (/^(?:async\s+)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(trimmed)) {
        const compiled = compileOptionalPredicate(trimmed, fc, Decimal);
        if (!compiled) throw new Error(`probe.disagree could not compile ${labelName}`);
        return compiled;
      }
      const resolved = await importTargetModuleSymbol(trimmed, cwd);
      return resolved.fn;
    }
    throw new TypeError(`probe.disagree expects ${labelName} to be a function or 'path/to/mod.ts::fn'`);
  };

  const fnA = await resolveCallable(targetA, "fnA");
  const fnB = await resolveCallable(targetB, "fnB");
  const safeInvoke = async (fn: Function, callArgs: unknown[]): Promise<unknown> => {
    try {
      return await fn(...callArgs);
    } catch (err: any) {
      return { __threw: String(err?.message ?? err) };
    }
  };

  const witnesses: DisagreementWitness[] = [];
  let disagreeCount = 0;
  let totalChecked = 0;

  const isArbInput =
    inputsOrArbitraries === undefined
    || isFastCheckArbitrary(inputsOrArbitraries)
    || (Array.isArray(inputsOrArbitraries) && inputsOrArbitraries.length > 0 && inputsOrArbitraries.every((x) => isFastCheckArbitrary(x)));

  if (!isArbInput && Array.isArray(inputsOrArbitraries)) {
    for (let i = 0; i < inputsOrArbitraries.length; i++) {
      const item = inputsOrArbitraries[i];
      const callArgs = opts.spreadTuple && Array.isArray(item) ? item : [item];
      totalChecked++;
      const [outA, outB] = await Promise.all([safeInvoke(fnA, callArgs), safeInvoke(fnB, callArgs)]);
      if (canonicalCompareKey(outA) !== canonicalCompareKey(outB)) {
        disagreeCount++;
        if (witnesses.length < maxWitnesses) {
          witnesses.push({ index: i, input: item, outA, outB });
        }
      }
    }
  } else {
    const arbs = resolveArbitrariesList(inputsOrArbitraries, fnA, fc);
    const numRuns = Math.max(1, Math.min(5000, Math.floor(Number(opts.numRuns ?? 250) || 250)));
    const timeoutMs = Math.max(20, Math.min(15_000, Math.floor(Number(opts.timeoutMs ?? 1500) || 1500)));
    const prop = (fc.asyncProperty as any)(...arbs, async (...genInputs: unknown[]) => {
      totalChecked++;
      const [outA, outB] = await Promise.all([safeInvoke(fnA, genInputs), safeInvoke(fnB, genInputs)]);
      if (canonicalCompareKey(outA) !== canonicalCompareKey(outB)) {
        disagreeCount++;
        const packedInput = genInputs.length === 1 ? genInputs[0] : genInputs;
        if (witnesses.length < maxWitnesses) {
          witnesses.push({ index: totalChecked - 1, input: packedInput, outA, outB });
        }
        return false;
      }
      return true;
    });
    const details = await (fc.check as any)(prop, {
      numRuns,
      interruptAfterTimeLimit: timeoutMs,
      markInterruptAsFailure: false,
      ...(typeof opts.seed === "number" && Number.isFinite(opts.seed) ? { seed: opts.seed } : {}),
    });
    if (details.failed && Array.isArray(details.counterexample)) {
      const shrunkArgs = details.counterexample;
      const [shrunkA, shrunkB] = await Promise.all([safeInvoke(fnA, shrunkArgs), safeInvoke(fnB, shrunkArgs)]);
      const shrunkWitness: DisagreementWitness = {
        index: 0,
        input: shrunkArgs.length === 1 ? shrunkArgs[0] : shrunkArgs,
        outA: shrunkA,
        outB: shrunkB,
      };
      witnesses.unshift(shrunkWitness);
      if (witnesses.length > maxWitnesses) witnesses.length = maxWitnesses;
    }
  }

  const decoratedWitnesses = attachSqlDecorator(witnesses) as unknown as DisagreementWitness[];
  return {
    ok: true,
    equivalent: disagreeCount === 0,
    totalChecked,
    disagreeCount,
    firstWitness: witnesses[0] ?? null,
    witnesses: decoratedWitnesses,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  };
}

// ============================================================================
// 3. `verify.perturb(targetOrOptions?)` (`<400ms` Mechanical Blind-Spot Sweeper)
// ============================================================================

export type PerturbSweepName = "reopen" | "decimal" | "mutants";

export interface VerifyPerturbOptions {
  files?: string[];
  target?: string | string[];
  patch?: Record<string, string | null>;
  test?: string;
  testCmd?: string;
  cwd?: string;
  sweeps?: PerturbSweepName[];
  packs?: string[];
  maxMutants?: number;
  timeoutMs?: number;
}

export interface PerturbFinding {
  sweep: PerturbSweepName;
  severity: "error" | "warning";
  file: string;
  symbol?: string;
  line?: number;
  message: string;
  witness: Record<string, unknown>;
}

export interface VerifyPerturbResult {
  ok: boolean;
  status: "clean" | "partial" | "findings" | "no_targets";
  unverifiedSweeps?: PerturbSweepName[];
  durationMs: number;
  filesChecked: string[];
  findings: PerturbFinding[];
  sweeps: {
    reopen: { checked: number; failures: number; findings: PerturbFinding[] };
    decimal: { checked: number; failures: number; findings: PerturbFinding[] };
    mutants: {
      ran: boolean;
      testCommand?: string;
      total: number;
      killed: number;
      survived: number;
      survivors: Array<{ file: string; line: number; original: string; mutated: string; operator: string }>;
      skippedReason?: string;
    };
  };
  summary: string;
}

const JS_TS_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[^.]+$|(?:^|\/)(?:__tests__|tests)\/)/i;
const STORE_PARAM_RE = /(?:store|map|repo|repository|db|database|cache|ledger|state|storage|backend|client|journal|index)/i;
const MUTATING_METHOD_RE = /^(?:process|settle|create|add|append|submit|record|apply|enqueue|next|generate|issue|allocate|write|save|put|run|execute|debit|credit|transfer|book|register|ingest|handle|insert|upsert|emit|post|push|open|start)/i;

function discoverGitModifiedJsTsFiles(cwd: string): string[] {
  const found = new Set<string>();
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const status = line.slice(0, 2);
      if (status.includes("D")) continue;
      let rel = line.slice(3).trim();
      if (rel.includes(" -> ")) rel = rel.split(" -> ").pop()!.trim();
      rel = rel.replace(/^"|"$/g, "");
      if (JS_TS_SOURCE_EXT_RE.test(rel) && !TEST_FILE_RE.test(rel) && existsSync(resolve(cwd, rel))) {
        found.add(rel);
      }
    }
  } catch {}
  return [...found];
}

function getChangedLinesForFiles(
  cwd: string,
  relFiles: string[],
  patchOverlay?: Record<string, string | null>,
): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const rel of relFiles) {
    if (patchOverlay && Object.prototype.hasOwnProperty.call(patchOverlay, rel)) {
      const nextContent = patchOverlay[rel];
      if (typeof nextContent !== "string") continue;
      const abs = resolve(cwd, rel);
      const prevContent = existsSync(abs) ? readFileSync(abs, "utf8") : "";
      const hunks = computeLineDiffHunks(prevContent, nextContent);
      const lines: number[] = [];
      for (const h of hunks) {
        for (let i = 0; i < h.newCount; i++) lines.push(h.newStart + i);
      }
      if (lines.length > 0) out.set(rel, lines);
      continue;
    }

    // Try git diff -U0 HEAD -- rel
    let diffLines: number[] = [];
    try {
      const diffText = execFileSync("git", ["diff", "-U0", "HEAD", "--", rel], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      if (diffText.trim()) {
        const parsed = parseUnifiedDiffText(diffText);
        diffLines = parsed.changedLines[rel]?.added ?? [];
      }
    } catch {}

    // If untracked / newly added file with no HEAD diff, include its non-empty code lines
    if (diffLines.length === 0) {
      const abs = resolve(cwd, rel);
      if (existsSync(abs)) {
        const srcLines = splitLogicalLines(readFileSync(abs, "utf8"));
        diffLines = srcLines.map((_, idx) => idx + 1);
      }
    }
    if (diffLines.length > 0) out.set(rel, diffLines);
  }
  return out;
}

class UniversalMemoryStore extends Map<unknown, unknown> {
  private readonly listRecords: unknown[] = [];

  put(key: unknown, value?: unknown): unknown {
    if (arguments.length === 1 && key && typeof key === "object") {
      const rec = key as Record<string, unknown>;
      const k = rec.id ?? rec.key ?? `rec-${this.size + 1}`;
      this.set(k, rec);
      this.listRecords.push(rec);
      return rec;
    }
    this.set(key, value);
    return value;
  }

  save(keyOrObj: unknown, value?: unknown): unknown {
    return arguments.length === 1 ? this.put(keyOrObj) : this.put(keyOrObj, value);
  }

  insert(keyOrObj: unknown, value?: unknown): unknown {
    return arguments.length === 1 ? this.put(keyOrObj) : this.put(keyOrObj, value);
  }

  upsert(keyOrObj: unknown, value?: unknown): unknown {
    return arguments.length === 1 ? this.put(keyOrObj) : this.put(keyOrObj, value);
  }

  add(item: unknown): unknown {
    return this.put(item);
  }

  list(): unknown[] {
    return [...this.values()];
  }

  all(): unknown[] {
    return [...this.values()];
  }

  getAll(): unknown[] {
    return [...this.values()];
  }

  find(key: unknown): unknown {
    return this.get(key);
  }

  load(key: unknown): unknown {
    return this.get(key);
  }

  read(key: unknown): unknown {
    return this.get(key);
  }

  write(key: unknown, val: unknown): unknown {
    return this.put(key, val);
  }

  count(): number {
    return this.size;
  }

  get records(): unknown[] {
    return [...this.values()];
  }

  get items(): unknown[] {
    return [...this.values()];
  }
}

interface DecimalObjectFieldMeta {
  name: string;
  optional: boolean;
  kind: "number" | "string" | "boolean" | "array" | "unknown";
  literalValues?: Array<string | number | boolean>;
}

interface AstModuleInspection {
  reopenCandidates: Array<{
    name: string;
    kind: "class" | "factory";
    paramName: string;
    methodHints: Array<{ name: string; paramNames: string[]; objectProps: string[] }>;
  }>;
  storeClasses: string[];
  decimalCandidates: Array<{
    name: string;
    scale: number;
    direction: "toMinor" | "toMajor" | "round";
    paramNames: string[];
    objectFields: DecimalObjectFieldMeta[];
    usesJsRound: boolean;
    line: number;
  }>;
}

function resolveRelativeTsImportFile(fromAbsFile: string, specifier: string): string | null {
  if (!fromAbsFile || (!specifier.startsWith("./") && !specifier.startsWith("../"))) return null;
  const baseDir = dirname(fromAbsFile);
  const rawBase = resolve(baseDir, specifier);
  const candidates: string[] = [rawBase];
  // Support TS ESM `.js`/`.mjs`/`.cjs` import specifiers pointing to `.ts`/`.tsx`/`.mts`/`.cts`
  const strippedJs = rawBase.replace(/\.(?:[cm]?js|jsx)$/i, "");
  if (strippedJs !== rawBase) {
    candidates.push(`${strippedJs}.ts`, `${strippedJs}.tsx`, `${strippedJs}.mts`, `${strippedJs}.cts`, `${strippedJs}.d.ts`);
  }
  candidates.push(
    `${rawBase}.ts`,
    `${rawBase}.tsx`,
    `${rawBase}.mts`,
    `${rawBase}.cts`,
    `${rawBase}.d.ts`,
    join(rawBase, "index.ts"),
    join(rawBase, "index.tsx"),
    join(rawBase, "index.mts"),
    join(rawBase, "index.d.ts"),
  );
  for (const cand of candidates) {
    try {
      if (existsSync(cand) && lstatSync(cand).isFile() && !isSecretWorkspacePath(cand)) {
        return cand;
      }
    } catch {}
  }
  return null;
}

interface PerturbFileTypeEnv {
  absPath: string;
  sf: TsType.SourceFile;
  interfaces: Map<string, TsType.InterfaceDeclaration>;
  typeAliases: Map<string, TsType.TypeNode>;
  imports: Map<string, { spec: string; exportedName: string }>;
  reExports: string[];
}

function inspectModuleAstForPerturb(source: string, filePath: string, absFilePath?: string): AstModuleInspection {
  const result: AstModuleInspection = {
    reopenCandidates: [],
    storeClasses: [],
    decimalCandidates: [],
  };
  const ts = getLazyTs();
  if (!ts) return result;

  const scriptKindFor = (fp: string): TsType.ScriptKind =>
    /\.tsx$/i.test(fp)
      ? ts.ScriptKind.TSX
      : /\.jsx$/i.test(fp)
        ? ts.ScriptKind.JSX
        : /\.[cm]?js$/i.test(fp)
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const buildTypeEnv = (src: string, fp: string, resolvedAbs: string): PerturbFileTypeEnv => {
    const parsed = ts.createSourceFile(fp, src, ts.ScriptTarget.ES2022, true, scriptKindFor(fp));
    const interfaces = new Map<string, TsType.InterfaceDeclaration>();
    const typeAliases = new Map<string, TsType.TypeNode>();
    const imports = new Map<string, { spec: string; exportedName: string }>();
    const reExports: string[] = [];
    for (const stmt of parsed.statements) {
      if (ts.isInterfaceDeclaration(stmt) && stmt.name) {
        interfaces.set(stmt.name.text, stmt);
      } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name) {
        typeAliases.set(stmt.name.text, stmt.type);
      } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith("./") || spec.startsWith("../")) {
          const nb = stmt.importClause?.namedBindings;
          if (nb && ts.isNamedImports(nb)) {
            for (const el of nb.elements) {
              const localName = el.name.text;
              const exportedName = el.propertyName ? el.propertyName.text : localName;
              imports.set(localName, { spec, exportedName });
            }
          }
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.startsWith("./") || spec.startsWith("../")) {
          if (!stmt.exportClause) {
            reExports.push(spec);
          } else if (ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              const exportedName = el.name.text;
              const origName = el.propertyName ? el.propertyName.text : exportedName;
              imports.set(exportedName, { spec, exportedName: origName });
            }
          }
        }
      }
    }
    return { absPath: resolvedAbs, sf: parsed, interfaces, typeAliases, imports, reExports };
  };

  const envCache = new Map<string, PerturbFileTypeEnv | null>();
  const rootAbs = absFilePath || (isAbsolute(filePath) ? filePath : "");
  const rootEnv = buildTypeEnv(source, filePath, rootAbs);
  if (rootAbs) envCache.set(rootAbs, rootEnv);
  const sf = rootEnv.sf;

  const loadImportedEnv = (fromEnv: PerturbFileTypeEnv, spec: string): PerturbFileTypeEnv | null => {
    if (!fromEnv.absPath) return null;
    const targetAbs = resolveRelativeTsImportFile(fromEnv.absPath, spec);
    if (!targetAbs) return null;
    if (envCache.has(targetAbs)) return envCache.get(targetAbs) ?? null;
    if (envCache.size >= 32) return null;
    envCache.set(targetAbs, null);
    try {
      const targetSource = readFileSync(targetAbs, "utf8");
      const env = buildTypeEnv(targetSource, targetAbs, targetAbs);
      envCache.set(targetAbs, env);
      return env;
    } catch {
      return null;
    }
  };

  const resolveNamedTypeDecl = (
    name: string,
    env: PerturbFileTypeEnv,
    depth = 0,
    visited = new Set<string>(),
  ): { kind: "interface"; node: TsType.InterfaceDeclaration; env: PerturbFileTypeEnv }
    | { kind: "alias"; node: TsType.TypeNode; env: PerturbFileTypeEnv }
    | null => {
    if (depth > 6) return null;
    const visitKey = `${env.absPath || "root"}::${name}`;
    if (visited.has(visitKey)) return null;
    visited.add(visitKey);
    const localIface = env.interfaces.get(name);
    if (localIface) return { kind: "interface", node: localIface, env };
    const localAlias = env.typeAliases.get(name);
    if (localAlias) return { kind: "alias", node: localAlias, env };
    const imp = env.imports.get(name);
    if (imp) {
      const targetEnv = loadImportedEnv(env, imp.spec);
      if (targetEnv) {
        const found = resolveNamedTypeDecl(imp.exportedName, targetEnv, depth + 1, visited);
        if (found) return found;
      }
    }
    for (const reSpec of env.reExports) {
      const targetEnv = loadImportedEnv(env, reSpec);
      if (!targetEnv) continue;
      const found = resolveNamedTypeDecl(name, targetEnv, depth + 1, visited);
      if (found) return found;
    }
    return null;
  };

  const hasExportModifier = (node: TsType.Node): boolean => {
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };

  const classifyFieldType = (
    typeNode: TsType.TypeNode | undefined,
    env: PerturbFileTypeEnv = rootEnv,
    depth = 0,
  ): { kind: DecimalObjectFieldMeta["kind"]; literalValues?: Array<string | number | boolean> } => {
    if (!typeNode || depth > 4) return { kind: "unknown" };
    if (ts.isParenthesizedTypeNode(typeNode)) return classifyFieldType(typeNode.type, env, depth + 1);
    if (typeNode.kind === ts.SyntaxKind.NumberKeyword) return { kind: "number" };
    if (typeNode.kind === ts.SyntaxKind.StringKeyword) return { kind: "string" };
    if (typeNode.kind === ts.SyntaxKind.BooleanKeyword) return { kind: "boolean" };
    if (ts.isArrayTypeNode(typeNode) || ts.isTupleTypeNode(typeNode)) return { kind: "array" };
    if (
      ts.isTypeOperatorNode(typeNode)
      && typeNode.operator === ts.SyntaxKind.ReadonlyKeyword
      && (ts.isArrayTypeNode(typeNode.type) || ts.isTupleTypeNode(typeNode.type))
    ) {
      return { kind: "array" };
    }
    if (ts.isLiteralTypeNode(typeNode)) {
      const lit = typeNode.literal;
      if (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) {
        return { kind: "string", literalValues: [lit.text] };
      }
      if (ts.isNumericLiteral(lit)) {
        return { kind: "number", literalValues: [Number(lit.text)] };
      }
      if (lit.kind === ts.SyntaxKind.TrueKeyword) return { kind: "boolean", literalValues: [true] };
      if (lit.kind === ts.SyntaxKind.FalseKeyword) return { kind: "boolean", literalValues: [false] };
    }
    if (ts.isUnionTypeNode(typeNode)) {
      const literals: Array<string | number | boolean> = [];
      let inferredKind: DecimalObjectFieldMeta["kind"] = "unknown";
      for (const branch of typeNode.types) {
        if (branch.kind === ts.SyntaxKind.UndefinedKeyword || branch.kind === ts.SyntaxKind.NullKeyword) continue;
        const sub = classifyFieldType(branch, env, depth + 1);
        if (inferredKind === "unknown" && sub.kind !== "unknown") inferredKind = sub.kind;
        if (sub.literalValues) literals.push(...sub.literalValues);
      }
      return { kind: inferredKind, ...(literals.length > 0 ? { literalValues: literals } : {}) };
    }
    if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
      const refName = typeNode.typeName.text;
      if (refName === "Array" || refName === "ReadonlyArray") return { kind: "array" };
      const resolved = resolveNamedTypeDecl(refName, env, depth + 1);
      if (resolved && resolved.kind === "alias") {
        return classifyFieldType(resolved.node, resolved.env, depth + 1);
      }
    }
    return { kind: "unknown" };
  };

  const extractMembersToFields = (
    members: TsType.NodeArray<TsType.TypeElement>,
    env: PerturbFileTypeEnv = rootEnv,
  ): DecimalObjectFieldMeta[] => {
    const fields: DecimalObjectFieldMeta[] = [];
    for (const mem of members) {
      if (ts.isPropertySignature(mem) && mem.name && (ts.isIdentifier(mem.name) || ts.isStringLiteral(mem.name))) {
        const info = classifyFieldType(mem.type, env);
        fields.push({
          name: mem.name.text,
          optional: Boolean(mem.questionToken),
          kind: info.kind,
          ...(info.literalValues ? { literalValues: info.literalValues } : {}),
        });
      }
    }
    return fields;
  };

  const resolveInterfaceFields = (
    iface: TsType.InterfaceDeclaration,
    env: PerturbFileTypeEnv,
    depth: number,
    visitedIfaces: Set<string>,
  ): DecimalObjectFieldMeta[] => {
    if (depth > 6) return [];
    const key = `${env.absPath || "root"}::iface::${iface.name?.text || ""}`;
    if (visitedIfaces.has(key)) return [];
    visitedIfaces.add(key);
    const byName = new Map<string, DecimalObjectFieldMeta>();
    if (iface.heritageClauses) {
      for (const hc of iface.heritageClauses) {
        if (hc.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const exprWithArgs of hc.types) {
          if (!ts.isIdentifier(exprWithArgs.expression)) continue;
          const baseName = exprWithArgs.expression.text;
          const resolvedBase = resolveNamedTypeDecl(baseName, env, depth + 1);
          if (!resolvedBase) continue;
          const baseFields = resolvedBase.kind === "interface"
            ? resolveInterfaceFields(resolvedBase.node, resolvedBase.env, depth + 1, visitedIfaces)
            : resolveObjectTypeFields(resolvedBase.node, resolvedBase.env, depth + 1, visitedIfaces);
          for (const bf of baseFields) {
            byName.set(bf.name, bf);
          }
        }
      }
    }
    for (const ownField of extractMembersToFields(iface.members, env)) {
      byName.set(ownField.name, ownField);
    }
    return [...byName.values()];
  };

  const resolveObjectTypeFields = (
    typeNode: TsType.TypeNode | undefined,
    env: PerturbFileTypeEnv = rootEnv,
    depth = 0,
    visitedIfaces = new Set<string>(),
  ): DecimalObjectFieldMeta[] => {
    if (!typeNode || depth > 6) return [];
    if (ts.isParenthesizedTypeNode(typeNode)) return resolveObjectTypeFields(typeNode.type, env, depth + 1, visitedIfaces);
    if (ts.isTypeLiteralNode(typeNode)) return extractMembersToFields(typeNode.members, env);
    if (ts.isIntersectionTypeNode(typeNode)) {
      const merged: DecimalObjectFieldMeta[] = [];
      const seen = new Set<string>();
      for (const part of typeNode.types) {
        for (const f of resolveObjectTypeFields(part, env, depth + 1, visitedIfaces)) {
          if (!seen.has(f.name)) {
            seen.add(f.name);
            merged.push(f);
          }
        }
      }
      return merged;
    }
    if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
      const name = typeNode.typeName.text;
      const resolved = resolveNamedTypeDecl(name, env, depth + 1);
      if (resolved) {
        if (resolved.kind === "interface") {
          return resolveInterfaceFields(resolved.node, resolved.env, depth + 1, visitedIfaces);
        }
        return resolveObjectTypeFields(resolved.node, resolved.env, depth + 1, visitedIfaces);
      }
    }
    return [];
  };

  const extractParamMeta = (params: TsType.NodeArray<TsType.ParameterDeclaration>) => {
    const paramNames: string[] = [];
    const objectProps: string[] = [];
    const objectFields: DecimalObjectFieldMeta[] = [];
    for (const p of params) {
      if (ts.isIdentifier(p.name)) {
        paramNames.push(p.name.text);
        const fields = resolveObjectTypeFields(p.type);
        for (const f of fields) {
          objectProps.push(f.name);
          objectFields.push(f);
        }
      } else if (ts.isObjectBindingPattern(p.name)) {
        paramNames.push("_obj");
        const typeFields = new Map(resolveObjectTypeFields(p.type).map((f) => [f.name, f]));
        for (const el of p.name.elements) {
          if (ts.isIdentifier(el.name)) {
            const propName = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
            objectProps.push(propName);
            const existing = typeFields.get(propName);
            objectFields.push(
              existing ?? {
                name: propName,
                optional: Boolean(el.initializer),
                kind: "unknown",
              },
            );
          }
        }
      }
    }
    return { paramNames, objectProps, objectFields };
  };

  const checkDecimalFn = (
    name: string,
    bodyText: string,
    paramNames: string[],
    objectFields: DecimalObjectFieldMeta[],
    pos: number,
  ) => {
    const hasScaling =
      /\*\s*(?:100|1000|10_?000|10\s*\*\*|Math\.pow\(\s*10)/.test(bodyText)
      || /\/\s*(?:100|1000|10_?000|10\s*\*\*|Math\.pow\(\s*10)/.test(bodyText)
      || /\.toFixed\s*\(\s*\d/.test(bodyText)
      || (/(?:minor|cent|penny|subunit|round|money|currency|amount|price|decimal|total|subtotal|tax|discount|rate|fee|quote|invoice|item)/i.test(name)
        && /Math\.(?:round|floor|ceil|trunc)\(/.test(bodyText));
    if (!hasScaling) return;

    let scale = 2;
    const powM = /(?:10\s*\*\*|Math\.pow\(\s*10\s*,)\s*(\d+)/.exec(bodyText);
    const toFixedM = /\.toFixed\(\s*(\d+)\s*\)/.exec(bodyText);
    if (powM) scale = Number(powM[1]);
    else if (toFixedM) scale = Number(toFixedM[1]);
    else if (/\*\s*1000\b|\/\s*1000\b/.test(bodyText)) scale = 3;
    else if (/\*\s*10\b|\/\s*10\b/.test(bodyText)) scale = 1;

    const isDivOnly = /\/\s*(?:100|1000|10\s*\*\*|Math\.pow\(\s*10)/.test(bodyText)
      && !/\*\s*(?:100|1000|10\s*\*\*|Math\.pow\(\s*10)/.test(bodyText);
    const direction: "toMinor" | "toMajor" | "round" = isDivOnly
      ? "toMajor"
      : (toFixedM || /\/\s*(?:100|1000)/.test(bodyText) ? "round" : "toMinor");
    const usesJsRound = /Math\.(?:round|floor|ceil)\(|toFixed\(/.test(bodyText) && !/\bDecimal\b/.test(bodyText);
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
    result.decimalCandidates.push({ name, scale, direction, paramNames, objectFields, usesJsRound, line });
  };

  for (const stmt of sf.statements) {
    if (!hasExportModifier(stmt)) continue;

    if (ts.isClassDeclaration(stmt) && stmt.name) {
      const clsName = stmt.name.text;
      if (STORE_PARAM_RE.test(clsName)) {
        result.storeClasses.push(clsName);
      }
      let ctorParamName: string | null = null;
      const methodHints: Array<{ name: string; paramNames: string[]; objectProps: string[] }> = [];
      for (const mem of stmt.members) {
        if (ts.isConstructorDeclaration(mem) && mem.parameters.length >= 1) {
          const p0 = mem.parameters[0]!;
          const pName = ts.isIdentifier(p0.name) ? p0.name.text : "store";
          const pType = p0.type ? p0.type.getText(sf) : "";
          if (STORE_PARAM_RE.test(pName) || STORE_PARAM_RE.test(pType) || mem.parameters.length === 1) {
            ctorParamName = pName;
          }
        }
        if (ts.isMethodDeclaration(mem) && mem.name && ts.isIdentifier(mem.name)) {
          const mName = mem.name.text;
          const meta = extractParamMeta(mem.parameters);
          methodHints.push({ name: mName, ...meta });
        }
      }
      if (ctorParamName && !STORE_PARAM_RE.test(clsName)) {
        result.reopenCandidates.push({
          name: clsName,
          kind: "class",
          paramName: ctorParamName,
          methodHints,
        });
      }
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const fnName = stmt.name.text;
      const meta = extractParamMeta(stmt.parameters);
      const bodyText = stmt.body.getText(sf);
      checkDecimalFn(fnName, bodyText, meta.paramNames, meta.objectFields, stmt.getStart(sf));
      if (
        stmt.parameters.length >= 1
        && /^(?:create|make|new|open|build|init)/i.test(fnName)
        && STORE_PARAM_RE.test(meta.paramNames[0] || "")
      ) {
        result.reopenCandidates.push({
          name: fnName,
          kind: "factory",
          paramName: meta.paramNames[0]!,
          methodHints: [],
        });
      }
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const fnName = decl.name.text;
        if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
          const meta = extractParamMeta(decl.initializer.parameters);
          const bodyText = decl.initializer.body.getText(sf);
          checkDecimalFn(fnName, bodyText, meta.paramNames, meta.objectFields, decl.getStart(sf));
        }
      }
    }
  }

  return result;
}

function synthesizePerturbArgs(
  opIdx: number,
  paramNames: string[],
  objectProps: string[],
): unknown[] {
  const buildObj = (props: string[]) => {
    const obj: Record<string, unknown> = {
      id: `item-${opIdx}`,
      key: `key-${opIdx}`,
      orderId: `ord-${opIdx}`,
      accountId: `acct-${opIdx}`,
      currency: "USD",
      amount: opIdx * 100,
      amountMajor: opIdx * 10.5,
      amountMinor: opIdx * 1000,
      value: opIdx * 10,
      name: `entry-${opIdx}`,
      status: "pending",
    };
    for (const p of props) {
      if (!(p in obj)) {
        obj[p] = /amount|count|num|qty|price|total|fee|rate|minor|major|cents|size/i.test(p)
          ? opIdx * 10
          : `${p}-${opIdx}`;
      }
    }
    return obj;
  };

  if (paramNames.length === 0) return [];
  if (paramNames.length === 1) {
    const p0 = paramNames[0]!.toLowerCase();
    if (/^(?:amount|num|val|x|cents|minor|major|price|qty)$/.test(p0)) return [opIdx * 100];
    if (/^(?:id|key|name|slug|code|label|str|text)$/.test(p0)) return [`item-${opIdx}`];
    return [buildObj(objectProps)];
  }
  return paramNames.map((raw, i) => {
    const p = raw.toLowerCase();
    if (/amount|num|val|cents|minor|major|price|qty|count|fee|rate|total/.test(p)) return opIdx * 100;
    if (/currency|ccy/.test(p)) return "USD";
    if (/id|key|name|slug|code|label|acct|account|order|user|ref/.test(p)) return `${raw}-${opIdx}`;
    if (/flag|ok|enabled|force|dry/.test(p)) return false;
    return i === 0 ? buildObj(objectProps) : `arg-${i}-${opIdx}`;
  });
}

function extractIdentityToken(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "string" || typeof val === "number") return String(val);
  if (typeof val === "object" && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    for (const k of ["id", "settlementId", "txId", "transactionId", "orderId", "eventId", "batchId", "key", "seq", "sequence", "number", "ref", "receiptId"]) {
      if (rec[k] !== undefined && rec[k] !== null) return `${k}:${String(rec[k])}`;
    }
  }
  return null;
}

function createCollaboratorStore(mod: Record<string, unknown>, storeClasses: string[]): { store: any; getSize: () => number } {
  for (const clsName of storeClasses) {
    const Ctor = mod[clsName];
    if (typeof Ctor === "function") {
      try {
        const inst = new (Ctor as new () => any)();
        const getSize = () => {
          if (typeof inst.size === "number") return inst.size;
          if (typeof inst.count === "function") return Number(inst.count());
          if (typeof inst.list === "function") return Number(inst.list()?.length ?? 0);
          if (typeof inst.all === "function") return Number(inst.all()?.length ?? 0);
          if (Array.isArray(inst.records)) return inst.records.length;
          if (inst.map instanceof Map) return inst.map.size;
          if (inst.data instanceof Map) return inst.data.size;
          return -1;
        };
        return { store: inst, getSize };
      } catch {}
    }
  }
  const mem = new UniversalMemoryStore();
  return { store: mem, getSize: () => mem.size };
}

async function runCrashReopenSweep(
  files: Array<{ relPath: string; loadPath: string; source: string }>,
): Promise<{ checked: number; findings: PerturbFinding[] }> {
  const findings: PerturbFinding[] = [];
  let checked = 0;

  for (const file of files) {
    const ast = inspectModuleAstForPerturb(file.source, file.relPath, file.loadPath);
    if (ast.reopenCandidates.length === 0) continue;

    let mod: Record<string, unknown>;
    try {
      mod = await import(`${pathToFileURL(file.loadPath).href}?perturb_reopen=${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    } catch {
      continue;
    }

    for (const cand of ast.reopenCandidates) {
      const exported = mod[cand.name];
      if (typeof exported !== "function") continue;
      checked++;

      const instantiate = (store: unknown) =>
        cand.kind === "class"
          ? new (exported as new (s: unknown) => any)(store)
          : (exported as (s: unknown) => any)(store);

      let probeInst: any;
      try {
        probeInst = instantiate(createCollaboratorStore(mod, ast.storeClasses).store);
      } catch {
        continue;
      }
      if (!probeInst || typeof probeInst !== "object") continue;

      // Collect candidate mutating methods
      const protoMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(probeInst) || {})
        .filter((k) => k !== "constructor" && typeof probeInst[k] === "function");
      const ownMethods = Object.keys(probeInst).filter((k) => typeof probeInst[k] === "function");
      const allMethods = [...new Set([...protoMethods, ...ownMethods])];
      const mutating = allMethods.filter((m) => MUTATING_METHOD_RE.test(m));
      const methodsToTry = (mutating.length > 0 ? mutating : allMethods).slice(0, 4);

      for (const methodName of methodsToTry) {
        const hint = cand.methodHints.find((h) => h.name === methodName);
        const paramNames = hint?.paramNames ?? parseParamNamesFromFn(probeInst[methodName]);
        const objectProps = hint?.objectProps ?? [];

        const args1 = synthesizePerturbArgs(1, paramNames, objectProps);
        const args2 = synthesizePerturbArgs(2, paramNames, objectProps);
        const args3 = synthesizePerturbArgs(3, paramNames, objectProps);

        // Continuous run A: [op1, op2, op3] on single instance
        const storeA = createCollaboratorStore(mod, ast.storeClasses);
        let rA1: unknown;
        let rA2: unknown;
        let rA3: unknown;
        try {
          const instA = instantiate(storeA.store);
          rA1 = await instA[methodName](...args1);
          rA2 = await instA[methodName](...args2);
          rA3 = await instA[methodName](...args3);
        } catch {
          // Synthetic args did not fit this method's contract — skip cleanly without false positive
          continue;
        }

        // Crash-Reopen run B: [op1, op2], new instance on SAME storeB, [op3]
        const storeB = createCollaboratorStore(mod, ast.storeClasses);
        let rB1: unknown;
        let rB2: unknown;
        let rB3: unknown;
        let reopenErr: string | null = null;
        try {
          const instB1 = instantiate(storeB.store);
          rB1 = await instB1[methodName](...args1);
          rB2 = await instB1[methodName](...args2);
          const instB2 = instantiate(storeB.store);
          rB3 = await instB2[methodName](...args3);
        } catch (err) {
          reopenErr = err instanceof Error ? err.message : String(err);
        }

        const idA1 = extractIdentityToken(rA1);
        const idA2 = extractIdentityToken(rA2);
        const idA3 = extractIdentityToken(rA3);
        const idB1 = extractIdentityToken(rB1);
        const idB2 = extractIdentityToken(rB2);
        const idB3 = extractIdentityToken(rB3);
        const sizeA = storeA.getSize();
        const sizeB = storeB.getSize();

        const idCollidedWithPrior = Boolean(idB3 && (idB3 === idB1 || idB3 === idB2) && idA3 !== idA1 && idA3 !== idA2);
        const storeShrankOnReopen = sizeA >= 3 && sizeB >= 0 && sizeB < sizeA;
        const idDiverged = Boolean(idA3 && idB3 && idA3 !== idB3);

        if (reopenErr || idCollidedWithPrior || storeShrankOnReopen || idDiverged) {
          const reason = reopenErr
            ? `threw after reopen: ${reopenErr}`
            : idCollidedWithPrior
              ? `ID/sequence collision after reopen (${idB3} reused earlier ${idB1 === idB3 ? "op1" : "op2"}; continuous produced ${idA3})`
              : storeShrankOnReopen
                ? `store lost entries after reopen (size ${sizeB} vs continuous ${sizeA})`
                : `output identity diverged after reopen (${idB3} vs continuous ${idA3})`;
          findings.push({
            sweep: "reopen",
            severity: "error",
            file: file.relPath,
            symbol: `${cand.name}.${methodName}`,
            message: `Crash-reopen commutativity violation on ${cand.name}.${methodName}: ${reason}`,
            witness: {
              continuousOp3: rA3,
              reopenOp3: reopenErr ? { error: reopenErr } : rB3,
              priorIds: [idB1, idB2].filter(Boolean),
              ...(sizeA >= 0 ? { storeSizeContinuous: sizeA, storeSizeAfterReopen: sizeB } : {}),
            },
          });
          break;
        }
      }
    }
  }

  return { checked, findings };
}

const DECIMAL_MIDPOINT_PROBES = [
  1.005,
  2.675,
  35.855,
  1.015,
  10.075,
  0.145,
  0.285,
  0.1 + 0.2,
  19.99,
  -1.005,
];

const BPS_FLOAT_DRIFT_TRAPS: ReadonlyArray<{ cents: number; bps: number }> = [
  { cents: 1000, bps: 8555 }, // 1000 * (1 - 0.8555) = 144.49999999999997 in IEEE-754 (exact: 144.5)
  { cents: 1000, bps: 8545 }, // 1000 * (1 - 0.8545) = 145.50000000000003 in IEEE-754 (exact: 145.5)
  { cents: 100, bps: 8550 },  // 100 * (1 - 0.855) = 14.500000000000002
  { cents: 100, bps: 7150 },  // 100 * (1 - 0.715) = 28.499999999999996 (exact: 28.5 -> 29, JS rounds to 28!)
  { cents: 100, bps: 7050 },  // 100 * (1 - 0.705) = 29.499999999999996 (exact: 29.5 -> 30, JS rounds to 29!)
  { cents: 5, bps: 7000 },    // 5 * (1 - 0.7) = 1.5000000000000002
];

function extractNumericFromReturn(val: unknown): { value: number; key?: string } | null {
  if (typeof val === "number") return Number.isFinite(val) ? { value: val } : null;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    return Number.isFinite(n) ? { value: n } : null;
  }
  if (val && typeof val === "object" && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    const preferredKeys = [
      "totalCents", "netCents", "finalCents", "amountCents", "totalMinor", "minor", "cents",
      "total", "netTotal", "amount", "subtotalCents", "subtotal", "value", "result",
    ];
    for (const k of preferredKeys) {
      if (k in rec) {
        const n = typeof rec[k] === "number" ? rec[k] as number : (typeof rec[k] === "string" ? Number(rec[k]) : NaN);
        if (Number.isFinite(n)) return { value: n, key: k };
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v === "number" && Number.isFinite(v)) return { value: v, key: k };
    }
  }
  return null;
}

function synthesizeDefaultOptionBag(
  fields: readonly DecimalObjectFieldMeta[],
  overrideLiteralIdx = 0,
): Record<string, unknown> {
  const bag: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.kind === "array") {
      if (!f.optional) bag[f.name] = [];
      continue;
    }
    if (f.literalValues && f.literalValues.length > 0) {
      bag[f.name] = f.literalValues[overrideLiteralIdx % f.literalValues.length];
      continue;
    }
    const lower = f.name.toLowerCase();
    // Leave optional numeric fields undefined so auxiliary fields (e.g. `shippingCents?: number`, `flatFee?: number`)
    // never shift baseline `out0` away from `100` in Mode B (bpsField is passed explicitly by Mode B).
    if (
      f.optional
      && (f.kind === "number"
        || (f.kind === "unknown"
          && /cents|minor|subunit|penny|amount|price|total|subtotal|cost|fee|value|major|dollars|bps|basis|rate|pct|percent|qty|quantity|count|units|scale|digits|precision|decimals/.test(lower)))
    ) {
      continue;
    }
    if (f.kind === "boolean" || /^(?:is|has|include|enable|apply|round|taxable|exempt)/.test(lower)) {
      bag[f.name] = false;
    } else if (f.kind === "string" || /currency|ccy|mode|type|country|region|code|sku|id|name/.test(lower)) {
      if (/currency|ccy/.test(lower)) bag[f.name] = "USD";
      else if (/tax.*mode|mode/.test(lower)) bag[f.name] = "exclusive";
      else bag[f.name] = "standard";
    } else if (/qty|quantity|count|units/.test(lower)) {
      bag[f.name] = 1;
    } else if (/bps|basis/.test(lower)) {
      bag[f.name] = 0;
    } else if (/tax.*rate|discount.*rate|rate|pct|percent/.test(lower)) {
      bag[f.name] = 0;
    } else if (/cents|minor|subunit|penny/.test(lower)) {
      bag[f.name] = 100;
    } else if (/scale|digits|precision|decimals/.test(lower)) {
      bag[f.name] = 2;
    } else if (f.kind === "number" || /amount|price|total|subtotal|cost|fee|value|major|dollars/.test(lower)) {
      bag[f.name] = 2;
    } else if (!f.optional) {
      bag[f.name] = 1;
    }
  }
  return bag;
}

async function runDecimalMidpointSweep(
  files: Array<{ relPath: string; loadPath: string; source: string }>,
): Promise<{ checked: number; findings: PerturbFinding[] }> {
  const findings: PerturbFinding[] = [];
  let checked = 0;
  const Decimal = getLazyDecimal();

  for (const file of files) {
    const ast = inspectModuleAstForPerturb(file.source, file.relPath, file.loadPath);
    if (ast.decimalCandidates.length === 0) continue;

    let mod: Record<string, unknown>;
    try {
      mod = await import(`${pathToFileURL(file.loadPath).href}?perturb_dec=${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    } catch {
      continue;
    }

    for (const cand of ast.decimalCandidates) {
      const fn = mod[cand.name];
      if (typeof fn !== "function") continue;

      // Options-object signature support (e.g. `calculateItemTotal(input: { unitCents, qty, discountBps?, taxMode })`)
      if (cand.paramNames.length === 1 && cand.objectFields.length > 0) {
        const baseBag = synthesizeDefaultOptionBag(cand.objectFields, 0);
        const isMajorCandidate = (f: DecimalObjectFieldMeta): boolean =>
          f.kind !== "array"
          && !/cents|minor|bps|basis|qty|quantity|count|scale|digits|precision/i.test(f.name)
          && (f.kind === "number" || /amount|price|major|dollars|cost|fee|value|total|subtotal/i.test(f.name));
        const majorField = cand.objectFields.find((f) => !f.optional && isMajorCandidate(f))
          ?? cand.objectFields.find(isMajorCandidate);
        const isCentsCandidate = (f: DecimalObjectFieldMeta): boolean =>
          f.kind !== "array" && /cents|minor|subunit/i.test(f.name);
        const centsField = cand.objectFields.find((f) => !f.optional && isCentsCandidate(f))
          ?? cand.objectFields.find(isCentsCandidate);
        const bpsField = cand.objectFields.find((f) => /bps|basis/i.test(f.name));

        let exercised = false;
        // Mode A: Major-unit decimal field inside options bag (e.g. `{ amount: 1.005 }` / `{ unitPrice: 2.675 }`)
        if (majorField) {
          const factor = new Decimal(10).pow(cand.scale);
          const callBag = (x: number): unknown => (fn as (o: Record<string, unknown>) => unknown)({ ...baseBag, [majorField.name]: x });
          let sanityOut: unknown;
          try {
            sanityOut = callBag(2);
          } catch {
            sanityOut = undefined;
          }
          const extractedSanity = extractNumericFromReturn(sanityOut);
          if (extractedSanity) {
            exercised = true;
            const isToMinorActual = Math.abs(extractedSanity.value - 2 * factor.toNumber()) < 1e-9;
            const isRoundActual = Math.abs(extractedSanity.value - 2) < 1e-9;
            if (isToMinorActual || isRoundActual) {
              const divergences: Array<{ input: Record<string, unknown>; actual: number; expectedHalfUp: number; expectedHalfEven: number }> = [];
              let allMatchHalfEven = true;
              for (const x of DECIMAL_MIDPOINT_PROBES) {
                let out: unknown;
                try {
                  out = callBag(x);
                } catch {
                  continue;
                }
                const ext = extractNumericFromReturn(out);
                if (!ext) continue;
                const d = new Decimal(x);
                const expectedHalfUp = isToMinorActual
                  ? d.mul(factor).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber()
                  : d.toDecimalPlaces(cand.scale, Decimal.ROUND_HALF_UP).toNumber();
                const expectedHalfEven = isToMinorActual
                  ? d.mul(factor).toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toNumber()
                  : d.toDecimalPlaces(cand.scale, Decimal.ROUND_HALF_EVEN).toNumber();
                if (ext.value !== expectedHalfEven) allMatchHalfEven = false;
                if (ext.value !== expectedHalfUp) {
                  divergences.push({ input: { ...baseBag, [majorField.name]: x }, actual: ext.value, expectedHalfUp, expectedHalfEven });
                }
              }
              if (divergences.length > 0 && !allMatchHalfEven) {
                const first = divergences[0]!;
                findings.push({
                  sweep: "decimal",
                  severity: "error",
                  file: file.relPath,
                  symbol: cand.name,
                  line: cand.line,
                  message: `IEEE-754 decimal midpoint drift in ${cand.name}(${JSON.stringify(first.input)}) -> ${first.actual} (exact Decimal half-up: ${first.expectedHalfUp})`,
                  witness: {
                    input: first.input,
                    actual: first.actual,
                    expectedDecimalHalfUp: first.expectedHalfUp,
                    totalDivergences: divergences.length,
                    samples: divergences.slice(0, 4),
                  },
                });
              }
            }
          }
        }

        // Mode B: Integer cents + BPS / tax / discount options bag (e.g. `calculateItemTotal({ unitCents, qty, discountBps?, taxMode })`)
        if (centsField) {
          const literalVariants = (() => {
            const unionField = cand.objectFields.find((f) => f.literalValues && f.literalValues.length > 1);
            if (!unionField || !unionField.literalValues) return [baseBag];
            return unionField.literalValues.slice(0, 4).map((lit) => ({ ...baseBag, [unionField.name]: lit }));
          })();
          let variantReported = false;
          for (const variantBase of literalVariants) {
            let baseOut: unknown;
            try {
              baseOut = (fn as (o: Record<string, unknown>) => unknown)(variantBase);
            } catch {
              continue;
            }
            const baseExt = extractNumericFromReturn(baseOut);
            if (!baseExt) continue;
            exercised = true;

            // If function has a BPS discount/fee field, check exact cents*(1 - bps/10000) midpoint traps!
            if (bpsField && !variantReported) {
              let out0: ReturnType<typeof extractNumericFromReturn> = null;
              let out1000: ReturnType<typeof extractNumericFromReturn> = null;
              try {
                out0 = extractNumericFromReturn((fn as (o: Record<string, unknown>) => unknown)({ ...variantBase, [centsField.name]: 100, [bpsField.name]: 0 }));
                out1000 = extractNumericFromReturn((fn as (o: Record<string, unknown>) => unknown)({ ...variantBase, [centsField.name]: 100, [bpsField.name]: 1000 }));
              } catch {}
              const isDirectDiscount = Boolean(out0 && out1000 && out0.value === 100 && out1000.value === 90);
              const isDirectMarkup = Boolean(out0 && out1000 && out0.value === 100 && out1000.value === 110);
              if (isDirectDiscount || isDirectMarkup) {
                const divergences: Array<{ input: Record<string, unknown>; actual: number; expectedHalfUp: number; expectedHalfEven: number }> = [];
                let allMatchHalfEven = true;
                for (const trap of BPS_FLOAT_DRIFT_TRAPS) {
                  const probeBag = { ...variantBase, [centsField.name]: trap.cents, [bpsField.name]: trap.bps };
                  let pOut: unknown;
                  try {
                    pOut = (fn as (o: Record<string, unknown>) => unknown)(probeBag);
                  } catch {
                    continue;
                  }
                  const ext = extractNumericFromReturn(pOut);
                  if (!ext) continue;
                  const exactDec = isDirectDiscount
                    ? new Decimal(trap.cents).mul(10_000 - trap.bps).div(10_000)
                    : new Decimal(trap.cents).mul(10_000 + trap.bps).div(10_000);
                  const expectedHalfUp = exactDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
                  const expectedHalfEven = exactDec.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toNumber();
                  if (ext.value !== expectedHalfEven) allMatchHalfEven = false;
                  if (ext.value !== expectedHalfUp) {
                    divergences.push({ input: probeBag, actual: ext.value, expectedHalfUp, expectedHalfEven });
                  }
                }
                if (divergences.length > 0 && !allMatchHalfEven) {
                  const first = divergences[0]!;
                  findings.push({
                    sweep: "decimal",
                    severity: "error",
                    file: file.relPath,
                    symbol: cand.name,
                    line: cand.line,
                    message: `IEEE-754 decimal midpoint drift in ${cand.name}(${JSON.stringify(first.input)}) -> ${first.actual} (exact Decimal half-up: ${first.expectedHalfUp})`,
                    witness: {
                      input: first.input,
                      actual: first.actual,
                      expectedDecimalHalfUp: first.expectedHalfUp,
                      totalDivergences: divergences.length,
                      samples: divergences.slice(0, 4),
                    },
                  });
                  variantReported = true;
                }
              } else if (Number.isInteger(baseExt.value)) {
                // Still check for non-integer floating-point dust when cents output should be integer
                for (const trap of BPS_FLOAT_DRIFT_TRAPS.slice(0, 3)) {
                  const probeBag = { ...variantBase, [centsField.name]: trap.cents, [bpsField.name]: trap.bps };
                  try {
                    const ext = extractNumericFromReturn((fn as (o: Record<string, unknown>) => unknown)(probeBag));
                    if (ext && !Number.isInteger(ext.value)) {
                      findings.push({
                        sweep: "decimal",
                        severity: "error",
                        file: file.relPath,
                        symbol: cand.name,
                        line: cand.line,
                        message: `Non-integer floating-point cent output in ${cand.name}(${JSON.stringify(probeBag)}) -> ${ext.value}`,
                        witness: { input: probeBag, actual: ext.value },
                      });
                      variantReported = true;
                      break;
                    }
                  } catch {}
                }
              }
            }
          }
        }

        if (exercised) checked++;
        continue;
      }

      const factor = new Decimal(10).pow(cand.scale);
      const callWith = (x: number): unknown => {
        if (cand.paramNames.length <= 1) return (fn as (a: number) => unknown)(x);
        const p1 = (cand.paramNames[1] || "").toLowerCase();
        if (/currency|ccy/.test(p1)) return (fn as (a: number, b: string) => unknown)(x, "USD");
        if (/scale|dec|prec|digits/.test(p1)) return (fn as (a: number, b: number) => unknown)(x, cand.scale);
        return (fn as (a: number) => unknown)(x);
      };

      // Quick sanity check on exact integer input (e.g. 2 -> 200 for toMinor, 2 -> 2 for round)
      let sanityOut: unknown;
      try {
        sanityOut = callWith(2);
      } catch {
        continue;
      }
      const sanityNum = typeof sanityOut === "string" ? Number(sanityOut) : (typeof sanityOut === "number" ? sanityOut : NaN);
      if (!Number.isFinite(sanityNum)) continue;
      checked++;

      const isToMinorActual = Math.abs(sanityNum - 2 * factor.toNumber()) < 1e-9;
      const isRoundActual = Math.abs(sanityNum - 2) < 1e-9;
      if (!isToMinorActual && !isRoundActual) continue;

      const divergences: Array<{ input: number; actual: number; expectedHalfUp: number; expectedHalfEven: number }> = [];
      let allMatchHalfEven = true;

      for (const x of DECIMAL_MIDPOINT_PROBES) {
        let out: unknown;
        try {
          out = callWith(x);
        } catch {
          continue;
        }
        const actual = typeof out === "string" ? Number(out) : (typeof out === "number" ? out : NaN);
        if (!Number.isFinite(actual)) continue;

        const d = new Decimal(x);
        const expectedHalfUp = isToMinorActual
          ? d.mul(factor).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber()
          : d.toDecimalPlaces(cand.scale, Decimal.ROUND_HALF_UP).toNumber();
        const expectedHalfEven = isToMinorActual
          ? d.mul(factor).toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN).toNumber()
          : d.toDecimalPlaces(cand.scale, Decimal.ROUND_HALF_EVEN).toNumber();

        if (actual !== expectedHalfEven) allMatchHalfEven = false;
        if (actual !== expectedHalfUp) {
          divergences.push({ input: x, actual, expectedHalfUp, expectedHalfEven });
        }
      }

      // Flag if binary float drift disagrees with exact Decimal (ignoring clean banker's-rounding implementations!)
      if (divergences.length > 0 && !allMatchHalfEven) {
        const first = divergences[0]!;
        findings.push({
          sweep: "decimal",
          severity: "error",
          file: file.relPath,
          symbol: cand.name,
          line: cand.line,
          message: `IEEE-754 decimal midpoint drift in ${cand.name}(${first.input}) -> ${first.actual} (exact Decimal half-up: ${first.expectedHalfUp})`,
          witness: {
            input: first.input,
            actual: first.actual,
            expectedDecimalHalfUp: first.expectedHalfUp,
            totalDivergences: divergences.length,
            samples: divergences.slice(0, 4),
          },
        });
      }
    }
  }

  return { checked, findings };
}

interface LineMutantCandidate {
  file: string;
  line: number;
  original: string;
  mutated: string;
  operator: string;
}

const MUTATION_RULES: Array<{ name: string; re: RegExp; replace: (m: RegExpExecArray) => string }> = [
  { name: "strict-eq", re: /===/, replace: () => "!==" },
  { name: "strict-neq", re: /!==/, replace: () => "===" },
  { name: "lte-lt", re: /<=/, replace: () => "<" },
  { name: "gte-gt", re: />=/, replace: () => ">" },
  { name: "lt-lte", re: /(?<![<=-])<(?![=<])/, replace: () => "<=" },
  { name: "gt-gte", re: /(?<![>=-])>(?![=>])/, replace: () => ">=" },
  { name: "and-or", re: /&&/, replace: () => "||" },
  { name: "or-and", re: /\|\|/, replace: () => "&&" },
  { name: "bool-true", re: /\btrue\b/, replace: () => "false" },
  { name: "bool-false", re: /\bfalse\b/, replace: () => "true" },
  { name: "arith-plus", re: /(\s)\+(\s)/, replace: (m) => `${m[1]}-${m[2]}` },
  { name: "arith-minus", re: /(\s)-(\s)/, replace: (m) => `${m[1]}+${m[2]}` },
];

function generateChangedLineMutants(
  files: Array<{ relPath: string; source: string }>,
  changedLinesMap: Map<string, number[]>,
  maxMutants: number,
): LineMutantCandidate[] {
  const candidates: LineMutantCandidate[] = [];
  for (const file of files) {
    const changed = new Set(changedLinesMap.get(file.relPath) ?? []);
    if (changed.size === 0) continue;
    const lines = splitLogicalLines(file.source);
    for (const lineNo of [...changed].sort((a, b) => a - b)) {
      if (candidates.length >= maxMutants) break;
      const line = lines[lineNo - 1];
      if (!line) continue;
      const trimmed = line.trim();
      // Skip comments, imports, type declarations, empty lines
      if (
        !trimmed
        || trimmed.startsWith("//")
        || trimmed.startsWith("*")
        || trimmed.startsWith("/*")
        || /^import\b|^export\s+type\b|^interface\b|^type\s+[A-Za-z]/.test(trimmed)
      ) {
        continue;
      }
      for (const rule of MUTATION_RULES) {
        const m = rule.re.exec(line);
        if (!m) continue;
        // Avoid mutating inside comments after `//`
        const commentIdx = line.indexOf("//");
        if (commentIdx >= 0 && m.index >= commentIdx) continue;
        // Avoid mutating `=>` arrow syntax
        if (rule.name === "gt-gte" && m.index > 0 && line[m.index - 1] === "=") continue;
        const mutated = line.slice(0, m.index) + rule.replace(m) + line.slice(m.index + m[0].length);
        if (mutated === line) continue;
        candidates.push({
          file: file.relPath,
          line: lineNo,
          original: trimmed,
          mutated: mutated.trim(),
          operator: rule.name,
        });
        break;
      }
    }
  }
  return candidates.slice(0, maxMutants);
}

const SKIP_TWIN_DIRS = new Set([
  ".git",
  ".runtime",
  ".pi",
  ".cache",
  "dist",
  "target",
  "coverage",
  ".venv",
  "__pycache__",
  ".next",
]);

function materializeEphemeralTwin(
  srcCwd: string,
  patchOverlay?: Record<string, string | null>,
): string {
  const twinDir = mkdtempSync(join(tmpdir(), "jeito-perturb-twin-"));
  const copyDir = (fromDir: string, toDir: string, depth: number) => {
    if (depth > 8) return;
    mkdirSync(toDir, { recursive: true });
    let entries;
    try {
      entries = readdirSync(fromDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (SKIP_TWIN_DIRS.has(ent.name)) continue;
      const srcPath = join(fromDir, ent.name);
      const dstPath = join(toDir, ent.name);
      if (ent.name === "node_modules") {
        try {
          symlinkSync(realpathSync(srcPath), dstPath, "dir");
        } catch {}
        continue;
      }
      if (ent.isSymbolicLink()) {
        try {
          const st = lstatSync(srcPath);
          if (st.isSymbolicLink()) symlinkSync(realpathSync(srcPath), dstPath);
        } catch {}
      } else if (ent.isDirectory()) {
        copyDir(srcPath, dstPath, depth + 1);
      } else if (ent.isFile()) {
        try {
          copyFileSync(srcPath, dstPath);
        } catch {}
      }
    }
  };
  copyDir(srcCwd, twinDir, 0);

  if (patchOverlay) {
    for (const [rel, content] of Object.entries(patchOverlay)) {
      applySafeTwinOverlayEntry(twinDir, rel, content);
    }
  }
  return twinDir;
}

function autoDetectFastTestCommand(cwd: string, relFiles: string[]): string | null {
  // 1. Check sibling/matching test files first for speed (<100ms)
  const testMatches: string[] = [];
  for (const rel of relFiles) {
    const dir = dirname(resolve(cwd, rel));
    const stem = basename(rel, extname(rel));
    for (const suffix of [".test.mjs", ".test.ts", ".test.js", ".spec.mjs", ".spec.ts", ".spec.js"]) {
      const cand = join(dir, `${stem}${suffix}`);
      if (existsSync(cand)) {
        testMatches.push(relative(cwd, cand).replace(/\\/g, "/"));
      }
    }
  }
  if (testMatches.length > 0) {
    const quoted = testMatches.map((p) => JSON.stringify(p)).join(" ");
    return `${JSON.stringify(process.execPath)} --experimental-strip-types --test ${quoted}`;
  }

  // 2. Check top-level or tests/ *.test.* files in small workspaces
  for (const searchDir of [cwd, join(cwd, "tests"), join(cwd, "test"), join(cwd, "src")]) {
    if (!existsSync(searchDir)) continue;
    try {
      const found = readdirSync(searchDir)
        .filter((f) => /\.(?:test|spec)\.[cm]?[jt]s$/i.test(f))
        .slice(0, 6)
        .map((f) => relative(cwd, join(searchDir, f)).replace(/\\/g, "/"));
      if (found.length > 0) {
        const quoted = found.map((p) => JSON.stringify(p)).join(" ");
        return `${JSON.stringify(process.execPath)} --experimental-strip-types --test ${quoted}`;
      }
    } catch {}
  }

  // 3. Fallback to package.json scripts.test if not default error stub
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const script = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : "";
      if (script && !/no test specified/i.test(script)) {
        return script;
      }
    } catch {}
  }
  return null;
}

async function runShellAsync(cmd: string, cwd: string, timeoutMs: number): Promise<{ ok: boolean; exitCode: number; output: string }> {
  const res = await runShellWithGroupTimeout({
    command: cmd,
    cwd,
    timeoutMs,
    maxOutputBytes: 2 * 1024 * 1024,
  });
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    output: redactSecretsText([res.stdout || "", res.stderr || ""].filter(Boolean).join("\n")).slice(-1000),
  };
}

export async function runVerifyPerturb(
  targetOrOpts?: unknown,
  ctx?: { cwd?: string },
): Promise<VerifyPerturbResult> {
  const startedAt = performance.now();
  let opts: VerifyPerturbOptions = {};
  if (typeof targetOrOpts === "string") {
    opts = { files: [targetOrOpts] };
  } else if (Array.isArray(targetOrOpts)) {
    opts = { files: targetOrOpts.map(String) };
  } else if (targetOrOpts && typeof targetOrOpts === "object") {
    const rec = targetOrOpts as Record<string, unknown>;
    // Support passing a LiveV8Patch directly (duck-typed via exportStagedMap)
    if (typeof rec.exportStagedMap === "function") {
      opts = { patch: (rec.exportStagedMap as () => Record<string, string | null>)() };
    } else {
      opts = { ...(rec as VerifyPerturbOptions) };
      if (rec.patch && typeof rec.patch === "object" && typeof (rec.patch as any).exportStagedMap === "function") {
        opts.patch = ((rec.patch as any).exportStagedMap as () => Record<string, string | null>)();
      }
    }
  }

  const cwd = resolve(opts.cwd || ctx?.cwd || process.cwd());
  const normalizeSweepName = (raw: string): PerturbSweepName | null => {
    const s = String(raw ?? "").trim().toLowerCase();
    if (s === "reopen" || s === "crash-reopen") return "reopen";
    if (s === "decimal" || s === "decimal-midpoint") return "decimal";
    if (s === "mutants" || s === "changed-line-mutants") return "mutants";
    return null;
  };
  const rawSweeps = Array.isArray(opts.sweeps) && opts.sweeps.length > 0
    ? opts.sweeps
    : (Array.isArray(opts.packs) && opts.packs.length > 0 ? opts.packs : ["reopen", "decimal", "mutants"]);
  const normalizedSweeps = rawSweeps
    .map((s) => normalizeSweepName(String(s)))
    .filter((s): s is PerturbSweepName => s !== null);
  const sweepsSet = new Set<PerturbSweepName>(
    normalizedSweeps.length > 0 ? normalizedSweeps : ["reopen", "decimal", "mutants"],
  );
  const maxMutants = Math.max(1, Math.min(6, Math.floor(Number(opts.maxMutants ?? 6) || 6)));
  const timeoutMs = Math.max(200, Math.min(15_000, Math.floor(Number(opts.timeoutMs ?? 4000) || 4000)));

  let relFiles: string[] = [];
  const explicitFiles = Array.isArray(opts.files) && opts.files.length > 0
    ? opts.files
    : (typeof opts.target === "string" && opts.target.trim()
        ? [opts.target.trim()]
        : (Array.isArray(opts.target) && opts.target.length > 0 ? opts.target.map(String) : []));
  if (explicitFiles.length > 0) {
    relFiles = explicitFiles
      .map((f) => (isAbsolute(f) ? relative(cwd, f).replace(/\\/g, "/") : f.replace(/\\/g, "/")))
      .filter((f) => JS_TS_SOURCE_EXT_RE.test(f));
  } else if (opts.patch && Object.keys(opts.patch).length > 0) {
    relFiles = Object.keys(opts.patch).filter((f) => opts.patch![f] !== null && JS_TS_SOURCE_EXT_RE.test(f) && !TEST_FILE_RE.test(f));
  } else {
    relFiles = discoverGitModifiedJsTsFiles(cwd);
  }
  relFiles = [...new Set(relFiles)].filter((f) => !isSecretWorkspacePath(resolve(cwd, f)));

  let twinDir: string | null = null;
  const loadedFiles: Array<{ relPath: string; loadPath: string; source: string }> = [];

  try {
    if (opts.patch || sweepsSet.has("mutants")) {
      twinDir = materializeEphemeralTwin(cwd, opts.patch);
    }

    for (const rel of relFiles) {
      const loadPath = twinDir ? resolve(twinDir, rel) : resolve(cwd, rel);
      if (!existsSync(loadPath)) continue;
      loadedFiles.push({
        relPath: rel,
        loadPath,
        source: readFileSync(loadPath, "utf8"),
      });
    }

    const allFindings: PerturbFinding[] = [];

    // 1. Crash-Reopen Commutativity Sweep
    const reopenRes = sweepsSet.has("reopen")
      ? await runCrashReopenSweep(loadedFiles)
      : { checked: 0, findings: [] };
    allFindings.push(...reopenRes.findings);

    // 2. Exact-Decimal Midpoint Shadow Sweep
    const decimalRes = sweepsSet.has("decimal")
      ? await runDecimalMidpointSweep(loadedFiles)
      : { checked: 0, findings: [] };
    allFindings.push(...decimalRes.findings);

    // 3. Changed-Line Mutant Proof (inside ephemeral twin!)
    const mutantsOut: VerifyPerturbResult["sweeps"]["mutants"] = {
      ran: false,
      total: 0,
      killed: 0,
      survived: 0,
      survivors: [],
    };
    if (sweepsSet.has("mutants") && loadedFiles.length > 0 && twinDir) {
      const testCmd = (opts.test || opts.testCmd || "").trim() || autoDetectFastTestCommand(twinDir, relFiles);
      if (!testCmd) {
        mutantsOut.skippedReason = "No test command provided or auto-detected for changed files";
      } else {
        mutantsOut.testCommand = testCmd;
        const changedLinesMap = getChangedLinesForFiles(cwd, relFiles, opts.patch);
        const candidates = generateChangedLineMutants(loadedFiles, changedLinesMap, maxMutants);
        if (candidates.length === 0) {
          mutantsOut.skippedReason = "No mutable operators/guards found on changed lines";
        } else {
          const baseline = await runShellAsync(testCmd, twinDir, timeoutMs);
          if (!baseline.ok) {
            mutantsOut.skippedReason = `Baseline test command failed (exit ${baseline.exitCode}); skipped mutant sweep`;
          } else {
            mutantsOut.ran = true;
            for (const cand of candidates) {
              const targetAbs = resolve(twinDir, cand.file);
              const originalContent = readFileSync(targetAbs, "utf8");
              const lines = originalContent.split(/\r?\n/);
              const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
              const idx = cand.line - 1;
              if (idx < 0 || idx >= lines.length) continue;
              const origLine = lines[idx]!;
              const indent = /^([ \t]*)/.exec(origLine)?.[1] ?? "";
              lines[idx] = `${indent}${cand.mutated}`;
              writeFileSync(targetAbs, lines.join(eol), "utf8");
              mutantsOut.total++;
              try {
                const run = await runShellAsync(testCmd, twinDir, timeoutMs);
                if (run.ok) {
                  mutantsOut.survived++;
                  mutantsOut.survivors.push({
                    file: cand.file,
                    line: cand.line,
                    original: cand.original,
                    mutated: cand.mutated,
                    operator: cand.operator,
                  });
                  allFindings.push({
                    sweep: "mutants",
                    severity: "warning",
                    file: cand.file,
                    line: cand.line,
                    message: `Surviving changed-line mutant at ${cand.file}:${cand.line} (${cand.operator}): '${cand.original}' -> '${cand.mutated}' still passed tests`,
                    witness: {
                      file: cand.file,
                      line: cand.line,
                      original: cand.original,
                      mutated: cand.mutated,
                      operator: cand.operator,
                      testCommand: testCmd,
                    },
                  });
                } else {
                  mutantsOut.killed++;
                }
              } finally {
                writeFileSync(targetAbs, originalContent, "utf8");
              }
            }
          }
        }
      }
    }

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const ok = allFindings.length === 0;
    const reopenRequested = sweepsSet.has("reopen");
    const decimalRequested = sweepsSet.has("decimal");
    const mutantsRequested = sweepsSet.has("mutants");
    const explicitSweepsRequested = Array.isArray(opts.sweeps) || Array.isArray(opts.packs);
    const unverifiedSweeps: PerturbSweepName[] = [];
    if (explicitSweepsRequested) {
      if (reopenRequested && reopenRes.checked === 0) unverifiedSweeps.push("reopen");
      if (decimalRequested && decimalRes.checked === 0) unverifiedSweeps.push("decimal");
      if (mutantsRequested && (!mutantsOut.ran || mutantsOut.total === 0)) unverifiedSweeps.push("mutants");
    }
    const anyTargetChecked =
      reopenRes.checked > 0
      || decimalRes.checked > 0
      || (mutantsOut.ran && mutantsOut.total > 0);
    const isPartial = ok && anyTargetChecked && unverifiedSweeps.length > 0;
    const summaryStatusLabel = !ok
      ? "FINDINGS"
      : (!anyTargetChecked ? "NO_TARGETS" : (isPartial ? `PARTIAL (unchecked: ${unverifiedSweeps.join(", ")})` : "CLEAN"));
    const summaryParts = [
      reopenRequested && reopenRes.checked === 0
        ? `reopen: 0 targets matched (skipped)`
        : (reopenRequested ? `reopen:${reopenRes.findings.length}/${reopenRes.checked}` : `reopen:skipped`),
      decimalRequested && decimalRes.checked === 0
        ? `decimal:0/0 (no matching signature)`
        : `decimal:${decimalRes.findings.length}/${decimalRes.checked}`,
      mutantsOut.ran
        ? `mutants:${mutantsOut.killed}/${mutantsOut.total} killed (${mutantsOut.survived} survived)`
        : `mutants:skipped`,
    ];

    return {
      ok,
      status: !ok ? "findings" : (!anyTargetChecked ? "no_targets" : (isPartial ? "partial" : "clean")),
      ...(unverifiedSweeps.length > 0 ? { unverifiedSweeps } : {}),
      durationMs,
      filesChecked: loadedFiles.map((f) => f.relPath),
      findings: allFindings,
      sweeps: {
        reopen: {
          checked: reopenRes.checked,
          failures: reopenRes.findings.length,
          findings: reopenRes.findings,
        },
        decimal: {
          checked: decimalRes.checked,
          failures: decimalRes.findings.length,
          findings: decimalRes.findings,
        },
        mutants: mutantsOut,
      },
      summary: `[verify.perturb ${summaryStatusLabel} · ${durationMs}ms] ${summaryParts.join(" · ")}`,
    };
  } finally {
    if (twinDir) {
      try { rmSync(twinDir, { recursive: true, force: true }); } catch {}
    }
  }
}
