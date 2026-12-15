// Wave D4/N2 + Wave E3 + Wave H1 + Piece A — Deterministic L0–L3 Proof Provenance,
// Honest Epistemic Handoffs (incl. HONEST_CEILING_ESCALATION), & JTMS Belief Tracking.
// Enforces the Strict pi-onlooker Zero-False-Alarm Law:
//   - Recognizes valid handoff modes: VERIFIED_CLOSED, FORK_READY_FOR_USER, BOUNDED_ASSUMPTION_LANDED, HONEST_CEILING_ESCALATION.
//   - Tracks highest achieved evidence tier (L0_NONE -> L1_STATIC -> L2_PROXY_OR_MOCK -> L3_LIVE_PROVEN).
//   - Fires at most ONCE per user turn (disabled when isCompacting or user aborted).

import {
  extractEditedPaths,
  getProvenExitZeroSegmentIndices,
  getProvenExitZeroSegments,
  isBashFailure,
  isLspValidateFailure,
  isToolError,
  normalizeShellSegment,
  splitShellSegmentsWithOps,
  type ToolResultLike,
} from "./append-salience.ts";
import { getUnpromotedLabWorkspaceFiles, isLabCwdSpec } from "./lab-workspace.ts";
import { execFileSync } from "node:child_process";

export const COMPLETION_CLAIM_GATE_ENTRY_TYPE = "harness-completion-claim-gate";
export const COMPLETION_CLAIM_GATE_TAG = "[completion-claim-gate]";
export const LAB_UNPROMOTED_TAG = "[lab-unpromoted]";
export const PATCH_UNCOMMITTED_TAG = "[patch-uncommitted]";

export type EvidenceTier = "L0_NONE" | "L1_STATIC" | "L2_PROXY_OR_MOCK" | "L2_IN_REPO_TEST" | "L3_LIVE_PROVEN";
export type HandoffMode =
  | "VERIFIED_CLOSED"
  | "FORK_READY_FOR_USER"
  | "BOUNDED_ASSUMPTION_LANDED"
  | "HONEST_CEILING_ESCALATION";

export interface AssistantMessageLike {
  role?: string;
  stopReason?: string;
  content?: string | ReadonlyArray<{ type?: string; text?: string }>;
  timestamp?: number;
}

export interface JustifiedBelief {
  id: string;
  seq: number;
  toolName: string;
  toolCallId?: string;
  expectExpr: string;
  seamKind?: string;
  files: string[];
  status: "justified" | "violated" | "unproven_negative" | "retracted" | "seam_alert" | "resolved";
  retractedAtSeq?: number;
  retractedByPath?: string;
  retractedReason?: string;
  resolvedAtSeq?: number;
}

export interface CompletionGateEvaluation {
  shouldNudge: boolean;
  reason:
    | "unverified-completion-claim"
    | "unresolved-failing-test"
    | "unresolved-flaky-suite"
    | "unresolved-lsp-errors"
    | "lab-unpromoted"
    | "virtual-patch-uncommitted"
    | "proof-calibration"
    | "fork-ready-for-user"
    | "honest-ceiling-escalation"
    | "bounded-assumption-landed"
    | "no-unverified-mutation"
    | "no-completion-claim"
    | "already-nudged-this-turn"
    | "aborted"
    | "compacting"
    | "no-assistant-message";
  handoffMode?: HandoffMode;
  evidenceTier: EvidenceTier;
  matchedClaim?: string;
  lastMutationSeq: number;
  lastVerifiedSeq: number;
  unverifiedFiles: string[];
  unresolvedFailedTestFiles: string[];
  unresolvedLspErrorFiles?: string[];
  unresolvedFlakySuites?: UnresolvedBroadSuiteEntry[];
  unresolvedBroadSuites?: UnresolvedBroadSuiteEntry[];
  unpromotedLabFiles?: string[];
  uncommittedPatchFiles?: string[];
  retractedBeliefs: JustifiedBelief[];
  nudgeMessage?: string;
}

export interface UnresolvedFailedTestEntry {
  file: string;
  failedAtSeq: number;
  status: "failed" | "pendingReverify";
  omittedFromLaterPass: boolean;
  droppedByOmission?: boolean;
  prefixDir?: string;
}

export interface UnresolvedBroadSuiteEntry {
  broadSuiteKey: string;
  canonicalCwd: string;
  broadCmd: string;
  prefixDir?: string;
  files: string[];
  failingKeys: string[];
  failCount: number;
  failedAtSeq: number;
  narrowedPasses: Array<{ cmd: string; seq: number }>;
  lastNarrowedCmd?: string;
  passedFiles?: string[];
  canClearByFileAccumulation?: boolean;
}

export interface CompletionGateSnapshot {
  seq: number;
  firstMutationSeq: number;
  hasObservedWorkspaceMutation: boolean;
  lastMutationSeq: number;
  lastVerifiedSeq: number;
  maxEvidenceTier: EvidenceTier;
  nudgedThisTurn: boolean;
  mutatedFiles: string[];
  unresolvedFailedTestFiles: string[];
  unresolvedLspErrorFiles: string[];
  unresolvedFlakySuites: UnresolvedBroadSuiteEntry[];
  unresolvedBroadSuites: UnresolvedBroadSuiteEntry[];
  preEditBaselineFailures: string[];
  beliefs: JustifiedBelief[];
  retractedBeliefs: JustifiedBelief[];
}
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractResultText(content: ToolResultLike["content"]): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

function extractAssistantText(message: AssistantMessageLike | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

function normalizeTrackPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/::.*$/, "")
    .replace(/:(?:\d+(?:\.\.\d+|-\d*|\+\d+)?|full|raw)$/, "")
    .replace(/#[^/]+$/, "");
}

function pathsMatch(a: string, b: string): boolean {
  const na = normalizeTrackPath(a);
  const nb = normalizeTrackPath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)) return true;
  return false;
}

function extractObservedFiles(event: ToolResultLike): string[] {
  const out = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val !== "string") return;
    const norm = normalizeTrackPath(val);
    if (norm) out.add(norm);
  };
  const input = asRecord(event.input);
  add(input?.path);
  add(input?.target);
  if (Array.isArray(input?.paths)) {
    for (const p of input.paths) add(p);
  } else if (typeof input?.paths === "string") {
    for (const part of input.paths.split(",")) add(part);
  }
  for (const container of [asRecord(event.structuredContent), asRecord(event.details)]) {
    if (!container) continue;
    add(container.path);
    add(container.target);
    if (Array.isArray(container.files)) {
      for (const f of container.files) {
        if (typeof f === "string") add(f);
        else if (f && typeof f === "object") add((f as { path?: unknown }).path);
      }
    }
  }
  return Array.from(out);
}

function extractVerifyOk(event: ToolResultLike): boolean | undefined {
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    const verify = asRecord(container?.verify);
    if (verify && typeof verify.ok === "boolean") return verify.ok;
  }
  return undefined;
}

const STATIC_ONLY_CMD_RE =
  /(?:^|[;&|]\s*|\s)(?:(?:(?:[^\s;&|]*\/)?(?:npx|bunx)\s+|(?:[^\s;&|]*\/))?(?:tsc|eslint|biome|prettier\s+--check)\b|(?:[^\s;&|]*\/)?(?:npm|pnpm|yarn|bun)\s+(?:(?:--prefix\s+\S+\s+)?run\s+(?:typecheck|lint))\b|(?:[^\s;&|]*\/)?(?:mypy|pyright|ruff\s+check|flake8)\b|(?:[^\s;&|]*\/)?cargo\s+(?:check|clippy)\b|(?:[^\s;&|]*\/)?go\s+vet\b)/i;

const EGO_BROWSER_CODE_RE =
  /\bego\s*\.\s*(?:run|xray|captureStrip|visualDiff|snapshot|act)\s*\(/;

const PLAYWRIGHT_CMD_RE =
  /\bplaywright\b/i;

const LIVE_E2E_TEST_CMD_RE =
  /(?:\b(?:e2e|end[-_]?to[-_]?end|real[-_]?binary|live[-_.]?test|browser[-_.]?test|acceptance)\b|(?:^|\/|-)(?:e2e|e2e[-_]live)(?:[-_./]|$))/i;

const MOCK_TEST_CONTENT_RE =
  /\b(?:vi\.mock|jest\.mock|mock\.patch|sinon\.stub|createMock|mockCli|mockAdapter)\b/;

const EVIDENCE_TIER_RANK: Record<EvidenceTier, number> = {
  L0_NONE: 0,
  L1_STATIC: 1,
  L2_PROXY_OR_MOCK: 2,
  L2_IN_REPO_TEST: 3,
  L3_LIVE_PROVEN: 4,
};

function maxTier(a: EvidenceTier, b: EvidenceTier): EvidenceTier {
  return EVIDENCE_TIER_RANK[b] > EVIDENCE_TIER_RANK[a] ? b : a;
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i += 1;
      continue;
    }
    if (tok === "env") {
      i += 1;
      while (i < tokens.length) {
        const envTok = tokens[i]!;
        if (envTok === "-u" && i + 1 < tokens.length) {
          i += 2;
          continue;
        }
        if (envTok === "-i" || envTok === "--ignore-environment" || envTok === "--") {
          i += 1;
          if (envTok === "--") break;
          continue;
        }
        break;
      }
      continue;
    }
    if (tok === "timeout") {
      let j = i + 1;
      while (j < tokens.length) {
        const tFlag = tokens[j]!;
        if ((tFlag === "-k" || tFlag === "-s" || tFlag === "--kill-after" || tFlag === "--signal") && j + 1 < tokens.length) {
          j += 2;
          continue;
        }
        if (tFlag.startsWith("-")) {
          j += 1;
          continue;
        }
        break;
      }
      if (j < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[j]!)) {
        i = j + 1;
        continue;
      }
    }
    break;
  }
  return tokens.slice(i);
}

const STATIC_ONLY_TOOLS = new Set([
  "tsc",
  "eslint",
  "biome",
  "pyright",
  "mypy",
  "flake8",
  "pylint",
]);

const JS_RUNTIME_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--env-file",
  "--conditions",
  "-C",
  "--cwd",
  "--tsconfig",
]);

const NODE_MODULES_OR_BIN_RE = /(?:^|\/)(?:node_modules|\.bin)(?:\/|$)/i;
const UNIT_TEST_SCRIPT_RE = /(?:\.(?:test|spec)\.[^./]+$|(?:^|\/)test_[^/]+\.py$|_test\.py$)/i;

function isJsRuntimeSyntaxCheckFlag(arg: string): boolean {
  return arg === "--check" || arg.startsWith("--check=") || arg === "-c";
}

function isDisqualifyingJsRuntimeFlag(arg: string): boolean {
  return (
    isJsRuntimeSyntaxCheckFlag(arg)
    || arg === "--test"
    || arg === "-e"
    || arg === "--eval"
    || arg === "-p"
    || arg === "--print"
    || arg === "--version"
    || arg === "-v"
    || arg === "--help"
    || arg === "-h"
  );
}

function unwrapCommandInvocation(tokens: readonly string[]): {
  bin: string;
  baseBin: string;
  args: string[];
} | null {
  if (tokens.length === 0) return null;
  let bin = tokens[0]!;
  let args = tokens.slice(1);
  let baseBin = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();

  for (let depth = 0; depth < 4; depth += 1) {
    if ((baseBin === "npx" || baseBin === "bunx") && args.length > 0) {
      const npxValueFlags = new Set(["-p", "--package", "-c", "--call", "--cache", "--userconfig", "--prefix", "-C", "--cwd", "--workspace", "-w", "--dir"]);
      let idx = 0;
      while (idx < args.length) {
        const tok = args[idx]!;
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (npxValueFlags.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx < args.length) {
        bin = args[idx]!;
        args = args.slice(idx + 1);
        baseBin = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();
        continue;
      }
    } else if ((baseBin === "pnpm" || baseBin === "yarn" || baseBin === "npm") && args.length >= 2) {
      let idx = 0;
      while (idx < args.length) {
        const tok = args[idx]!;
        if (PM_VALUE_FLAGS.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      const sub = args[idx];
      const isExecSub =
        ((baseBin === "pnpm" || baseBin === "yarn") && (sub === "exec" || sub === "dlx"))
        || (baseBin === "npm" && sub === "exec");
      if (isExecSub) {
        idx += 1;
        if (args[idx] === "--") idx += 1;
        if (idx < args.length) {
          bin = args[idx]!;
          args = args.slice(idx + 1);
          baseBin = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();
          continue;
        }
      }
    } else if ((baseBin === "uv" || baseBin === "poetry" || baseBin === "pipenv" || baseBin === "pdm") && args[0] === "run" && args.length >= 2) {
      const runnerValueFlags = new Set(["--with", "--python", "-p", "--directory", "-C", "--group", "--extra", "--project"]);
      let idx = 1;
      while (idx < args.length) {
        const tok = args[idx]!;
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (runnerValueFlags.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        break;
      }
      if (idx < args.length) {
        bin = args[idx]!;
        args = args.slice(idx + 1);
        baseBin = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();
        continue;
      }
    }
    break;
  }

  return { bin, baseBin, args };
}

function isStaticToolCall(toolBase: string, toolArgs: readonly string[]): boolean {
  if (STATIC_ONLY_TOOLS.has(toolBase)) return true;
  if (toolBase === "ruff") {
    return toolArgs[0] === "check" || toolArgs.includes("--check");
  }
  if (toolBase === "prettier") {
    return toolArgs.some((a) => a === "--check" || a === "-c" || a === "--list-different" || a === "-l");
  }
  return false;
}

function isStaticOnlySegment(rawSegment: string): boolean {
  const norm = normalizeShellSegment(rawSegment);
  if (!norm) return false;
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellCommand(norm));
  const inv = unwrapCommandInvocation(tokens);
  if (!inv) return false;
  const { baseBin, args } = inv;

  if (baseBin === "node" || baseBin === "tsx" || baseBin === "ts-node" || baseBin === "bun") {
    const effectiveArgs = baseBin === "bun" && args[0] === "run" ? args.slice(1) : args;
    if (effectiveArgs.some(isJsRuntimeSyntaxCheckFlag)) return true;
    let idx = 0;
    while (idx < effectiveArgs.length) {
      const a = effectiveArgs[idx]!;
      if (JS_RUNTIME_VALUE_FLAGS.has(a)) {
        idx += 2;
        continue;
      }
      if (a.startsWith("-")) {
        idx += 1;
        continue;
      }
      if (NODE_MODULES_OR_BIN_RE.test(a)) {
        const toolBase = (a.includes("/") ? a.split("/").pop() ?? a : a)
          .replace(/\.[cm]?[jt]s$/i, "")
          .toLowerCase();
        if (isStaticToolCall(toolBase, effectiveArgs.slice(idx + 1))) return true;
      }
      break;
    }
  }

  if (isStaticToolCall(baseBin, args)) return true;

  if (/^python(?:3(?:\.\d+)?)?$/i.test(baseBin) && args[0] === "-m" && args[1]) {
    const mod = args[1].toLowerCase();
    if (mod === "py_compile" || isStaticToolCall(mod, args.slice(2))) return true;
  }

  if (baseBin === "cargo" && (args[0] === "check" || args[0] === "clippy")) return true;
  if (baseBin === "go" && args[0] === "vet") return true;

  if (baseBin === "npm" || baseBin === "pnpm" || baseBin === "yarn" || baseBin === "bun") {
    const pmValueFlags = new Set(["--prefix", "-C", "--cwd", "--workspace", "-w", "--filter", "-F"]);
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (pmValueFlags.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = args[idx];
    const script = args[idx + 1];
    if (sub === "run" && script && /^(?:typecheck|lint)(?::|$)/i.test(script)) return true;
    if ((baseBin === "yarn" || baseBin === "pnpm") && sub && /^(?:typecheck|lint)(?::|$)/i.test(sub)) return true;
  }

  return false;
}

function isScriptArgPath(arg: string, scriptExtRe: RegExp): boolean {
  if (!arg || arg.startsWith("-")) return false;
  if (NODE_MODULES_OR_BIN_RE.test(arg)) return false;
  if (UNIT_TEST_SCRIPT_RE.test(arg) && !LIVE_E2E_TEST_CMD_RE.test(arg)) return false;
  if (scriptExtRe.test(arg)) return true;
  if (/^(?:\.?\/|\/tmp\/|bin\/|scripts\/|dist\/|build\/)/.test(arg)) return true;
  return false;
}

function isLiveExecutionSegment(rawSegment: string): boolean {
  const norm = normalizeShellSegment(rawSegment);
  if (!norm) return false;
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellCommand(norm));
  if (tokens.length === 0) return false;
  let bin = tokens[0]!;
  let args = tokens.slice(1);

  const initialBase = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();
  if ((initialBase === "uv" || initialBase === "poetry") && args[0] === "run" && args.length >= 2) {
    const unwrapped = unwrapCommandInvocation(tokens);
    if (unwrapped) {
      bin = unwrapped.bin;
      args = unwrapped.args;
    }
  }

  const baseBin = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();

  // 1. Direct compiled/local binary invocation: ./target/(debug|release)/<bin>, ./bin/<bin>, ./dist/<bin>, /tmp/<bin>
  if (
    !NODE_MODULES_OR_BIN_RE.test(bin)
    && (
      /(?:^|\/)target\/(?:debug|release)\/[^/\s]+$/.test(bin)
      || /^\.\/(?:bin|dist|build)\/[^/\s]+$/.test(bin)
      || /^\/tmp\/[^/\s]+$/.test(bin)
    )
  ) {
    return true;
  }

  // 2. `go run ...` or `cargo run ...`
  if ((baseBin === "go" || baseBin === "cargo") && args[0] === "run") {
    return true;
  }

  // 3. `node <script>` / `tsx <script>` / `ts-node <script>` / `bun <script>`
  if (baseBin === "node" || baseBin === "tsx" || baseBin === "ts-node" || baseBin === "bun") {
    const startIdx = baseBin === "bun" && args[0] === "run" ? 1 : 0;
    const effectiveArgs = args.slice(startIdx);
    // Scan ALL tokens/args upfront for disqualifying flags before inspecting positional script paths.
    if (effectiveArgs.some(isDisqualifyingJsRuntimeFlag)) {
      return false;
    }
    let idx = 0;
    while (idx < effectiveArgs.length) {
      const a = effectiveArgs[idx]!;
      if (JS_RUNTIME_VALUE_FLAGS.has(a)) {
        idx += 2;
        continue;
      }
      if (a.startsWith("-")) {
        idx += 1;
        continue;
      }
      return isScriptArgPath(a, /\.[cm]?[jt]sx?$/i);
    }
    return false;
  }

  // 4. `python <script>` / `python3 <script>` / `.venv/bin/python3.12 <script>`
  if (/^python(?:3(?:\.\d+)?)?$/i.test(baseBin)) {
    const valueFlags = new Set(["-W", "-X"]);
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx]!;
      if (
        a === "-c" || a === "-m" || a === "-V" || a === "--version"
        || a === "-h" || a === "--help"
      ) {
        return false;
      }
      if (valueFlags.has(a)) {
        idx += 2;
        continue;
      }
      if (a.startsWith("-")) {
        idx += 1;
        continue;
      }
      return isScriptArgPath(a, /\.py$/i);
    }
    return false;
  }

  return false;
}

export function isLiveExecutionCommand(cmd: string): boolean {
  if (!cmd) return false;
  return getProvenExitZeroSegments(cmd).some((seg) => isLiveExecutionSegment(seg));
}

const DIRECT_TEST_RUNNER_BINS = new Set(["vitest", "jest", "mocha", "ava", "pytest", "py.test"]);
const VERSION_OR_HELP_FLAGS = new Set(["-v", "-V", "--version", "-h", "--help"]);
const PM_VALUE_FLAGS = new Set(["--prefix", "-C", "--cwd", "--workspace", "-w", "--filter", "-F", "--dir"]);
const MAKE_VALUE_FLAGS = new Set(["-C", "--directory", "-f", "--file", "--makefile", "-j", "--jobs", "-I", "--include-dir", "-o", "--old-file", "-W", "--what-if"]);

interface HeadVerificationResult {
  isTestRunner: boolean;
  tier: EvidenceTier;
}

function isVersionOrHelpOnlyInvocation(args: readonly string[]): boolean {
  return args.length > 0 && args.every((a) => VERSION_OR_HELP_FLAGS.has(a));
}

function classifyUnwrappedVerificationCall(
  baseBin: string,
  args: readonly string[],
  norm: string,
): HeadVerificationResult | null {
  // 1. Direct test runner binaries (`pytest`, `vitest`, `jest`, `mocha`, `ava`, `py.test`)
  if (DIRECT_TEST_RUNNER_BINS.has(baseBin)) {
    if (isVersionOrHelpOnlyInvocation(args)) return null;
    return {
      isTestRunner: true,
      tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
    };
  }

  // 2. Playwright test runner (`playwright test ...` — never `echo playwright`, `playwright install`, or `--version`)
  if (baseBin === "playwright") {
    const firstPos = args.find((a) => !a.startsWith("-"))?.toLowerCase();
    if (firstPos === "test") {
      return { isTestRunner: true, tier: "L3_LIVE_PROVEN" };
    }
    return null;
  }

  // 3. Package managers (`npm`, `pnpm`, `yarn`, `bun`)
  if (baseBin === "npm" || baseBin === "pnpm" || baseBin === "yarn" || baseBin === "bun") {
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (PM_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = args[idx]?.toLowerCase();
    const script = args[idx + 1]?.toLowerCase();
    const isPmTestSub =
      sub === "test"
      || (sub === "run" && Boolean(script) && /^(?:test|verify)(?::|$)/i.test(script!))
      || ((baseBin === "yarn" || baseBin === "pnpm") && Boolean(sub) && /^(?:test|verify)(?::|$)/i.test(sub!));
    if (isPmTestSub) {
      const isLive =
        LIVE_E2E_TEST_CMD_RE.test(norm)
        || Boolean(script && /\bplaywright\b/i.test(script))
        || Boolean(sub && /\bplaywright\b/i.test(sub));
      return {
        isTestRunner: true,
        tier: isLive ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
      };
    }
    const isPmBuildOrCheck =
      (sub === "run" && Boolean(script) && /^(?:check|build|typecheck|lint)(?::|$)/i.test(script!))
      || ((baseBin === "yarn" || baseBin === "pnpm") && Boolean(sub) && /^(?:check|build|typecheck|lint)(?::|$)/i.test(sub!));
    if (isPmBuildOrCheck) {
      return { isTestRunner: false, tier: "L2_PROXY_OR_MOCK" };
    }
    if (baseBin !== "bun") return null;
  }

  // 4. JS/TS runtimes (`node --test`, `node/tsx/ts-node/bun <*.test.*|*.spec.*>`, `node ./node_modules/.bin/<runner>`)
  if (baseBin === "node" || baseBin === "tsx" || baseBin === "ts-node" || baseBin === "bun") {
    let idx = 0;
    let sawNodeTestFlag = false;
    while (idx < args.length) {
      const a = args[idx]!;
      if (a === "--") {
        idx += 1;
        break;
      }
      if (
        isJsRuntimeSyntaxCheckFlag(a)
        || a === "-e" || a === "--eval"
        || a === "-p" || a === "--print"
        || VERSION_OR_HELP_FLAGS.has(a)
      ) {
        return null;
      }
      if (baseBin === "node" && a === "--test") {
        sawNodeTestFlag = true;
        idx += 1;
        continue;
      }
      if (JS_RUNTIME_VALUE_FLAGS.has(a)) {
        idx += 2;
        continue;
      }
      if (a.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    if (sawNodeTestFlag) {
      return {
        isTestRunner: true,
        tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
      };
    }
    if (idx < args.length) {
      const pos = args[idx]!;
      if (NODE_MODULES_OR_BIN_RE.test(pos)) {
        const toolBase = (pos.includes("/") ? pos.split("/").pop() ?? pos : pos)
          .replace(/\.[cm]?[jt]s$/i, "")
          .toLowerCase();
        if (toolBase && toolBase !== baseBin) {
          return classifyUnwrappedVerificationCall(toolBase, args.slice(idx + 1), norm);
        }
      }
      if (/\.(?:test|spec)\.[^./]+$/i.test(pos)) {
        return {
          isTestRunner: true,
          tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
        };
      }
    }
    return null;
  }

  // 5. Python runtimes (`python -m pytest|unittest`, `python test_*.py` / `*_test.py` — NEVER `python -c ...`)
  if (/^python(?:3(?:\.\d+)?)?$/i.test(baseBin)) {
    const pyValueFlags = new Set(["-W", "-X"]);
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx]!;
      if (a === "-c" || VERSION_OR_HELP_FLAGS.has(a)) {
        return null;
      }
      if (a === "-m") {
        const mod = args[idx + 1]?.toLowerCase();
        if (mod === "pytest" || mod === "unittest") {
          if (isVersionOrHelpOnlyInvocation(args.slice(idx + 2))) return null;
          return {
            isTestRunner: true,
            tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
          };
        }
        return null;
      }
      if (pyValueFlags.has(a)) {
        idx += 2;
        continue;
      }
      if (a.startsWith("-")) {
        idx += 1;
        continue;
      }
      if (/(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(a)) {
        return {
          isTestRunner: true,
          tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
        };
      }
      return null;
    }
    return null;
  }

  // 6. Cargo (`cargo test`, including `cargo +nightly test`)
  if (baseBin === "cargo") {
    const cargoValueFlags = new Set(["--color", "--config", "-Z"]);
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (tok.startsWith("+")) {
        idx += 1;
        continue;
      }
      if (cargoValueFlags.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        idx += 1;
        continue;
      }
      break;
    }
    const sub = args[idx]?.toLowerCase();
    if (sub === "test") {
      return {
        isTestRunner: true,
        tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
      };
    }
    return null;
  }

  // 7. Go (`go test`, `go build`)
  if (baseBin === "go") {
    const sub = args[0]?.toLowerCase();
    if (sub === "test") {
      return {
        isTestRunner: true,
        tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
      };
    }
    if (sub === "build") {
      return { isTestRunner: false, tier: "L2_PROXY_OR_MOCK" };
    }
    return null;
  }

  // 8. Make (`make test`, `make check`, `make verify`)
  if (baseBin === "make") {
    const targets: string[] = [];
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (MAKE_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
        continue;
      }
      targets.push(tok.toLowerCase());
      idx += 1;
    }
    if (targets.includes("test")) {
      return {
        isTestRunner: true,
        tier: LIVE_E2E_TEST_CMD_RE.test(norm) ? "L3_LIVE_PROVEN" : "L2_IN_REPO_TEST",
      };
    }
    if (targets.includes("check") || targets.includes("verify")) {
      return { isTestRunner: false, tier: "L2_PROXY_OR_MOCK" };
    }
    return null;
  }

  return null;
}

function classifyHeadVerificationSegment(rawSegment: string): HeadVerificationResult | null {
  const norm = normalizeShellSegment(rawSegment);
  if (!norm) return null;
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellCommand(norm));
  const inv = unwrapCommandInvocation(tokens);
  if (!inv) return null;
  return classifyUnwrappedVerificationCall(inv.baseBin, inv.args, norm);
}

function isTestRunnerSegment(rawSegment: string): boolean {
  return classifyHeadVerificationSegment(rawSegment)?.isTestRunner === true;
}

function hasTestRunnerCommand(cmd: string): boolean {
  if (!cmd) return false;
  return splitShellSegmentsWithOps(cmd).some((seg) => isTestRunnerSegment(seg.text));
}

function isHttpProxySegment(rawSegment: string): boolean {
  const norm = normalizeShellSegment(rawSegment);
  if (!norm) return false;
  const tokens = stripLeadingEnvAndWrappers(tokenizeShellCommand(norm));
  if (tokens.length === 0) return false;
  const bin = tokens[0]!;
  const baseBin = (bin.includes("/") ? bin.split("/").pop() ?? bin : bin).toLowerCase();
  return baseBin === "curl" || baseBin === "wget" || baseBin === "http";
}

function classifySegmentVerificationTier(rawSegment: string): EvidenceTier | null {
  const norm = normalizeShellSegment(rawSegment);
  if (!norm) return null;

  // Static-only checks (`tsc`, `eslint`, `biome`, `ruff`, `prettier --check`, `pyright`, `mypy`,
  // `cargo check`, `go vet`, `tsx --check`, `node --check`, `node ./node_modules/.bin/tsc`, etc.)
  // are ALWAYS L1_STATIC — even when filenames contain `e2e`, `smoke`, `live`, `integration`, or `playwright`.
  if (isStaticOnlySegment(norm)) {
    return "L1_STATIC";
  }

  if (isLiveExecutionSegment(norm)) {
    return "L3_LIVE_PROVEN";
  }

  return classifyHeadVerificationSegment(norm)?.tier ?? null;
}

export function classifyBashVerificationTier(cmd: string): EvidenceTier {
  if (!cmd) return "L0_NONE";
  let best: EvidenceTier = "L0_NONE";
  for (const seg of getProvenExitZeroSegments(cmd)) {
    const tier = classifySegmentVerificationTier(seg);
    if (tier) best = maxTier(best, tier);
  }
  return best;
}

function isPassingVerificationCommand(cmd: string): boolean {
  if (!cmd) return false;
  return classifyBashVerificationTier(cmd) !== "L0_NONE";
}

function isPassingVerificationBash(event: ToolResultLike): boolean {
  if (event.toolName !== "bash") return false;
  if (isBashFailure(event) || isToolError(event)) return false;
  const input = asRecord(event.input);
  const cmd = typeof input?.command === "string" ? input.command.trim() : "";
  return isPassingVerificationCommand(cmd);
}

const TEST_FILE_TOKEN_RE =
  /(?:[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?|tests\/[\w./-]+\.py|(?:[\w./-]+\/)?test_[\w-]+\.py|[\w./-]+_test\.(?:py|go))/gi;

const TEST_GLOB_TOKEN_RE =
  /(?:[\w./*?[\]{}-]+\.(?:test|spec)\.[cm]?[jt]sx?|tests\/[\w./*?[\]{}-]+\.py|[\w./*?[\]{}-]+_test\.(?:py|go))$/i;

const NARROWED_TEST_FLAG_RE =
  /(?:--test-name-pattern(?:=|\s)|(?<!\bpnpm\s)--filter(?:=|\s)|(?:^|\s)(?:-t|--testNamePattern|--grep|-g|-k|--only|--test-only)\b|(?:^|\s)-run(?:=|\s)|\.py::\S+)/;

const GIT_COMMIT_CMD_RE =
  /(?:^|[;&|]\s*|\n\s*)git\s+(?:-[A-Za-z](?:\s+\S+)?\s+)*commit\b/;
const FAILURE_OUTPUT_LINE_RE =
  /(?:^\s*(?:✖|✗|×|not ok\b|FAIL(?:ED)?\b|ERROR\b|---\s*FAIL:|❯\s|test at\s+)|✖|✗|\bFAIL(?:ED)?\s+[\w./-]+|^\s*file:\s*['"]|^\s*at\s+)/i;

const PASSING_OUTPUT_LINE_RE = /^\s*(?:✔|✓|ok\s+\d+|PASS\b)/;

const EXPLICIT_TEST_RUNNER_FAILURE_RES = [
  /(?:^|\s)ℹ\s+fail\s+[1-9]\d*\b/,
  /\bFAIL\s+\S+\.(?:test|spec)\./,
  /\bFAILED\b.*::/,
];

function hasUnprovenTestRunnerSegment(cmd: string): boolean {
  const segments = splitShellSegmentsWithOps(cmd);
  if (segments.length === 0) return false;
  const provenIndices = getProvenExitZeroSegmentIndices(segments);
  return segments.some((seg, idx) => !provenIndices.has(idx) && isTestRunnerSegment(seg.text));
}

function hasExplicitTestRunnerFailureOutput(output: string): boolean {
  if (!output) return false;
  const cleaned = stripAnsi(output);
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || PASSING_OUTPUT_LINE_RE.test(line)) continue;
    if (EXPLICIT_TEST_RUNNER_FAILURE_RES.some((re) => re.test(line))) {
      return true;
    }
  }
  return false;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

function stripLocalhostTestUrlPrefix(s: string): string {
  return s.replace(
    /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(\/@fs)?\/([A-Za-z0-9_.@+-].*)/gi,
    (_full, atFs, rest: string) => {
      if (atFs) return `/${rest}`;
      if (/^(?:Users|home|private|tmp|var|opt|Volumes|workspaces?)\//.test(rest)) return `/${rest}`;
      return rest;
    },
  );
}

function cleanTestFilePath(raw: string): string {
  return stripLocalhostTestUrlPrefix(
    raw
      .trim()
      .replace(/^['"`(]+|['"`),;:]+$/g, "")
      .replace(/^file:\/\//i, ""),
  )
    .replace(/^\d{2,5}(?=\/(?:Users|home|private|tmp|var|opt|Volumes|workspaces?)\/)/, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/::.*$/, "")
    .replace(/:\d+(?::\d+)?$/, "");
}

function extractPrefixDirFromCommand(cmd: string): string | undefined {
  const prefixMatch = /(?:--prefix|--dir)(?:=|\s+)['"]?([^\s'"]+)['"]?/.exec(cmd);
  if (prefixMatch?.[1]) return normalizeTrackPath(prefixMatch[1]).replace(/\/+$/, "");
  const cdMatch = /(?:^|[;&|]\s*)cd\s+['"]?([^\s'"&;|]+)['"]?\s*(?:&&|;)/.exec(cmd);
  if (cdMatch?.[1]) return normalizeTrackPath(cdMatch[1]).replace(/\/+$/, "");
  return undefined;
}

function tokenizeShellCommand(cmd: string): string[] {
  const tokens: string[] = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    const tok = m[1] ?? m[2] ?? m[3] ?? "";
    if (tok) tokens.push(tok);
  }
  return tokens;
}

interface ParsedTestSegment {
  cmd: string;
  isTest: true;
  files: string[];
  globs: string[];
  prefixDir?: string;
  isNarrowed: boolean;
  isBroadPackageRun: boolean;
}

function parseTestCommandSegments(
  cmd: string,
  opts: { provenOnly?: boolean; baseCwd?: string } = {},
): ParsedTestSegment[] {
  const segments = splitShellSegmentsWithOps(cmd);
  const provenIndices = opts.provenOnly ? getProvenExitZeroSegmentIndices(segments) : null;
  let activeCdDir: string | undefined;
  const parsedSegments: ParsedTestSegment[] = [];
  const baseDir = opts.baseCwd && opts.baseCwd !== "." ? normalizeTrackPath(opts.baseCwd).replace(/\/+$/, "") : undefined;
  const combineDirs = (sub?: string): string | undefined => {
    const cleanSub = sub ? normalizeTrackPath(sub).replace(/\/+$/, "") : "";
    if (!cleanSub || cleanSub === ".") return baseDir;
    if (cleanSub.startsWith("/")) return cleanSub;
    if (!baseDir) return cleanSub;
    if (cleanSub === baseDir || cleanSub.startsWith(`${baseDir}/`)) return cleanSub;
    return `${baseDir}/${cleanSub}`;
  };

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!.text;
    const cdOnly = /^cd\s+['"]?([^\s'"&;|]+)['"]?$/.exec(seg);
    if (cdOnly?.[1]) {
      activeCdDir = normalizeTrackPath(cdOnly[1]).replace(/\/+$/, "");
      continue;
    }
    if (provenIndices && !provenIndices.has(i)) continue;
    if (!isTestRunnerSegment(seg)) continue;
    const segPrefix = combineDirs(extractPrefixDirFromCommand(seg) ?? activeCdDir);
    const segNarrowed = NARROWED_TEST_FLAG_RE.test(seg);
    const segFiles = new Set<string>();
    const segGlobs = new Set<string>();
    for (const rawTok of tokenizeShellCommand(seg)) {
      if (rawTok.startsWith("-")) continue;
      const cleaned = rawTok.replace(/^['"]|['"]$/g, "");
      if (/[*?[{]/.test(cleaned) && TEST_GLOB_TOKEN_RE.test(cleaned)) {
        const normGlob = cleaned.replace(/\\/g, "/").replace(/^\.\//, "");
        segGlobs.add(
          segPrefix && !normGlob.startsWith("/") && !normGlob.startsWith(`${segPrefix}/`)
            ? `${segPrefix}/${normGlob}`
            : normGlob,
        );
        continue;
      }
      TEST_FILE_TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = TEST_FILE_TOKEN_RE.exec(cleaned)) !== null) {
        const norm = cleanTestFilePath(m[0]);
        if (!norm || norm.includes("node_modules/")) continue;
        segFiles.add(
          segPrefix && !norm.startsWith("/") && !norm.startsWith(`${segPrefix}/`)
            ? `${segPrefix}/${norm}`
            : norm,
        );
      }
    }
    parsedSegments.push({
      cmd: seg,
      isTest: true,
      files: Array.from(segFiles),
      globs: Array.from(segGlobs),
      ...(segPrefix ? { prefixDir: segPrefix } : {}),
      isNarrowed: segNarrowed,
      isBroadPackageRun: segFiles.size === 0 && segGlobs.size === 0 && !segNarrowed,
    });
  }
  return parsedSegments;
}

function parseTestCommand(cmd: string, opts: { provenOnly?: boolean; baseCwd?: string } = {}): {
  isTest: boolean;
  files: string[];
  globs: string[];
  prefixDir?: string;
  isNarrowed: boolean;
  isBroadPackageRun: boolean;
} {
  const testSegments = parseTestCommandSegments(cmd, opts);
  if (testSegments.length === 0) {
    return { isTest: false, files: [], globs: [], isNarrowed: false, isBroadPackageRun: false };
  }
  const files = new Set<string>();
  const globs = new Set<string>();
  let isNarrowed = false;
  let isBroadPackageRun = false;
  let prefixDir: string | undefined;

  for (const seg of testSegments) {
    if (seg.prefixDir && !prefixDir) prefixDir = seg.prefixDir;
    if (seg.isNarrowed) isNarrowed = true;
    if (seg.isBroadPackageRun) isBroadPackageRun = true;
    for (const f of seg.files) files.add(f);
    for (const g of seg.globs) globs.add(g);
  }
  return {
    isTest: true,
    files: Array.from(files),
    globs: Array.from(globs),
    prefixDir,
    isNarrowed,
    isBroadPackageRun,
  };
}

function extractFailingTestFilesFromOutput(output: string, invokedFiles: readonly string[]): string[] {
  if (!output) return [];
  const cleaned = stripAnsi(output);
  const found = new Set<string>();
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = stripLocalhostTestUrlPrefix(rawLine.trim());
    if (!line || PASSING_OUTPUT_LINE_RE.test(line)) continue;
    if (!FAILURE_OUTPUT_LINE_RE.test(line)) continue;
    TEST_FILE_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEST_FILE_TOKEN_RE.exec(line)) !== null) {
      const candidate = cleanTestFilePath(m[0]);
      if (!candidate || candidate.includes("node_modules/")) continue;
      const matchedInvoked = invokedFiles.find((inv) => pathsMatch(inv, candidate));
      found.add(matchedInvoked ?? candidate);
    }
  }
  return Array.from(found);
}

function testGlobToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

function testPackagePrefix(filePath: string): string | undefined {
  const norm = normalizeTrackPath(filePath);
  const m = /^((?:extensions|packages|apps)\/[^/]+)\//.exec(norm);
  return m?.[1];
}

const GENERIC_TEST_DIR_SEGMENTS = new Set([
  "tests", "test", "specs", "spec", "__tests__", "__specs__",
  "src", "lib", "pkg", "app", "apps", "components", "packages", "extensions",
  "unit", "integration", "e2e", "functional", "fixtures",
]);

function extractNormalizedStem(filePath: string): string {
  const norm = normalizeTrackPath(filePath);
  const base = norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
  const stripped = base
    .replace(/^test_/, "")
    .replace(/\.(?:test|spec)\.[^.]+$/, "")
    .replace(/_test\.[^.]+$/, "")
    .replace(/\.[^.]+$/, "");
  return stripped.replace(/[^a-z0-9]+/g, "");
}

function extractFeatureDir(filePath: string): string | undefined {
  const norm = normalizeTrackPath(filePath);
  const pkg = testPackagePrefix(norm);
  const rel = pkg ? norm.slice(pkg.length + 1) : norm;
  const dirSegs = rel.split("/").slice(0, -1);
  for (let i = dirSegs.length - 1; i >= 0; i -= 1) {
    const seg = dirSegs[i]!.toLowerCase();
    if (seg && !GENERIC_TEST_DIR_SEGMENTS.has(seg)) return seg;
  }
  return undefined;
}

function editedPathMatchesBaselineTest(editedPath: string, testPath: string): boolean {
  if (pathsMatch(editedPath, testPath)) return true;
  const normEdit = normalizeTrackPath(editedPath);
  const normTest = normalizeTrackPath(testPath);
  if (!normEdit || !normTest) return false;
  const editPkg = testPackagePrefix(normEdit);
  const testPkg = testPackagePrefix(normTest);
  if (editPkg && testPkg && editPkg !== testPkg) return false;

  const editStem = extractNormalizedStem(normEdit);
  const testStem = extractNormalizedStem(normTest);
  if (testStem.length >= 4 && editStem === testStem) return true;

  const testFeatureDir = extractFeatureDir(normTest);
  if (testFeatureDir) {
    const editDirSegs = normEdit.split("/").slice(0, -1).map((s) => s.toLowerCase());
    return editDirSegs.includes(testFeatureDir);
  }
  if (editPkg && testPkg && editPkg === testPkg) return true;
  return false;
}

const MUTATING_BASH_SEGMENT_RE =
  /(?:^|\s)(?:sed\s+-[a-zA-Z]*i|perl\s+-[a-zA-Z]*i|tee\b|cp\b|mv\b|rm\b|mkdir\b|touch\b|chmod\b|chown\b|ln\b|patch\b|truncate\b|git\s+(?:apply|checkout\s+--|restore|reset|revert|cherry-pick|merge|rebase|stash\s+(?:pop|apply)|rm|mv)\b)/i;
const WORKSPACE_REDIRECT_RE =
  /(?:^|[^0-9>&])>>?\s*(?!&|\/dev\/null\b|\/tmp\/|\/private\/tmp\/|\/var\/folders\/)\S/;
const INLINE_SCRIPT_WRITE_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|write_text|write_bytes|open\s*\([^)]*['"][wa+])/i;

function isMutatingBashCommand(cmd: string): boolean {
  if (!cmd) return false;
  for (const segObj of splitShellSegmentsWithOps(cmd)) {
    const seg = segObj.text;
    if (MUTATING_BASH_SEGMENT_RE.test(seg)) return true;
    if (WORKSPACE_REDIRECT_RE.test(seg)) return true;
    if (/\b(?:node|python3?|ruby|perl)\s+-(?:e|c)\b/i.test(seg) && INLINE_SCRIPT_WRITE_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

const MUTATING_CODEMODE_CODE_RE =
  /\b(?:tools\s*\.\s*(?:edit|write)|tx\s*\.\s*(?:transaction|commit|apply|edit|write)|fs\s*\.\s*(?:writeFile|writeFileSync|writeJson|appendFile|appendFileSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|mkdir|mkdirSync)|writeFileSync|writeFile|probe\s*\.\s*promote|refactor\s*\.\s*moveFile)\s*\(|(?<![.\w])(?:edit|write)\s*\(/;

function isMutatingCodemode(event: ToolResultLike, code: string): boolean {
  if (isToolError(event)) return false;
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    if (Array.isArray(container?.codeweaveAuthority)) {
      for (const nested of container.codeweaveAuthority) {
        const rec = asRecord(nested);
        if (rec && (rec.toolName === "edit" || rec.toolName === "write") && rec.isError !== true) {
          return true;
        }
      }
    }
  }
  if (!code) return false;
  if (MUTATING_CODEMODE_CODE_RE.test(code)) return true;
  if (/\brefactor\s*\.\s*rename\s*\(/.test(code) && !/dryRun\s*:\s*true/.test(code)) return true;
  for (const m of code.matchAll(/\b(?:sh|tools\s*\.\s*bash)\s*\(\s*(?:\{[^}]*command\s*:\s*)?(['"`])((?:\\.|(?!\1)[\s\S])*)\1/g)) {
    if (m[2] && isMutatingBashCommand(m[2])) return true;
  }
  return false;
}

function broadRunCoversFailedTest(prefixDir: string | undefined, entry: UnresolvedFailedTestEntry): boolean {
  if (!prefixDir) return true;
  const normPrefix = prefixDir.replace(/\/+$/, "");
  const normFile = normalizeTrackPath(entry.file);
  if (normFile.startsWith(`${normPrefix}/`)) return true;
  if (entry.prefixDir && entry.prefixDir === normPrefix) return true;
  const filePkg = testPackagePrefix(normFile);
  if (filePkg && filePkg !== normPrefix) return false;
  return !entry.prefixDir && !normFile.includes("/");
}

export function formatUnresolvedFailedTestsWarning(files: readonly string[]): string {
  const list = files.join(", ");
  return `[UNRESOLVED FAILING TEST DROPPED: ${list} exited non-zero earlier and was omitted from later passing runs — re-run ${list} to EXIT 0 before claiming green or committing] (or prove untouched pre-existing HEAD failure in 1 call via probe.test({ path: "${files[0] ?? "<test-file>"}", baseDiff: true }))`;
}

export function formatUnresolvedFlakySuiteWarning(entry: UnresolvedBroadSuiteEntry): string {
  const keys = entry.failingKeys.length > 0 ? entry.failingKeys.join(", ") : "exit non-zero";
  const narrow = entry.lastNarrowedCmd || "(narrowed filter)";
  return `[L2_FLAKY_UNRESOLVED: broad suite "${entry.broadCmd}" failed (${keys}) and was only re-verified with narrowed filter "${narrow}"; re-run "${entry.broadCmd}" cleanly before claiming completion]`;
}

export function formatUnresolvedBroadSuiteWarning(entry: UnresolvedBroadSuiteEntry): string {
  const keys = entry.failingKeys.length > 0 ? entry.failingKeys.join(", ") : "exit non-zero";
  return `[UNRESOLVED FAILING TEST SUITE: broad suite "${entry.broadCmd}" failed (${keys}) and has not passed since — re-run "${entry.broadCmd}" to EXIT 0 before claiming green or committing] (or prove untouched pre-existing HEAD failure in 1 call via probe.test({ path: "<failing-test-file>", baseDiff: true }))`;
}

function normalizeCanonicalCwd(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return ".";
  const norm = normalizeTrackPath(raw.trim()).replace(/\/+$/, "");
  return norm || ".";
}

function extractFailingKeysFromOutput(output: string, invokedFiles: readonly string[]): string[] {
  const keys = new Set<string>();
  if (output) {
    const cleaned = stripAnsi(output);
    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || PASSING_OUTPUT_LINE_RE.test(line)) continue;
      const symMatch = /^(?:✖|✗|×)\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/.exec(line);
      if (symMatch?.[1]) {
        const cleanedName = symMatch[1].replace(/\s+\([^)]*:\d+:\d+\)$/, "").trim();
        if (cleanedName && cleanedName.length <= 120) keys.add(cleanedName);
      }
      const goFail = /^---\s*FAIL:\s*(\S+)/.exec(line);
      if (goFail?.[1]) keys.add(goFail[1]);
      const pyFail = /^FAILED\s+(\S+::\S+)/.exec(line);
      if (pyFail?.[1]) keys.add(pyFail[1]);
    }
  }
  for (const file of extractFailingTestFilesFromOutput(output, invokedFiles)) {
    keys.add(file);
  }
  if (keys.size === 0) {
    for (const file of invokedFiles) keys.add(file);
  }
  if (keys.size === 0) keys.add("exit non-zero");
  return Array.from(keys).slice(0, 4);
}

function computeBroadSuiteKey(parsed: ReturnType<typeof parseTestCommand>, cmd: string): string {
  if (parsed.isBroadPackageRun) {
    return parsed.prefixDir ? `pkg:${parsed.prefixDir}` : "pkg:root";
  }
  if (parsed.files.length > 0) {
    return `files:${[...parsed.files].sort().join(",")}`;
  }
  if (parsed.globs.length > 0) {
    return `globs:${[...parsed.globs].sort().join(",")}`;
  }
  return `cmd:${cmd.replace(/\s+/g, " ").trim()}`;
}

function broadPassCoversSuite(
  parsed: ReturnType<typeof parseTestCommand>,
  cmd: string,
  entry: UnresolvedBroadSuiteEntry,
): boolean {
  if (parsed.isNarrowed) return false;
  if (parsed.isBroadPackageRun) {
    if (!parsed.prefixDir) return true;
    const normPrefix = parsed.prefixDir.replace(/\/+$/, "");
    if (entry.prefixDir && entry.prefixDir === normPrefix) return true;
    if (entry.files.length > 0 && entry.files.every((f) => normalizeTrackPath(f).startsWith(`${normPrefix}/`))) {
      return true;
    }
    return false;
  }
  if (entry.files.length > 0) {
    const globRegexes = parsed.globs.map(testGlobToRegExp);
    return entry.files.every(
      (ef) =>
        parsed.files.some((f) => pathsMatch(f, ef))
        || globRegexes.some((re) => re.test(normalizeTrackPath(ef))),
    );
  }
  return cmd.replace(/\s+/g, " ").trim() === entry.broadCmd.replace(/\s+/g, " ").trim();
}

function narrowedPassTargetsSuite(
  parsed: ReturnType<typeof parseTestCommand>,
  entry: UnresolvedBroadSuiteEntry,
): boolean {
  if (entry.prefixDir && parsed.prefixDir && entry.prefixDir !== parsed.prefixDir) {
    return false;
  }
  if (parsed.prefixDir && !entry.prefixDir && entry.files.length > 0) {
    const normPrefix = parsed.prefixDir.replace(/\/+$/, "");
    if (!entry.files.some((ef) => normalizeTrackPath(ef).startsWith(`${normPrefix}/`))) {
      return false;
    }
  }
  if (entry.prefixDir && !parsed.prefixDir && parsed.files.length > 0) {
    const normPrefix = entry.prefixDir.replace(/\/+$/, "");
    const anyTargetsPrefix = parsed.files.some((f) => {
      const normF = normalizeTrackPath(f);
      const filePkg = testPackagePrefix(normF);
      return normF.startsWith(`${normPrefix}/`) || !filePkg || filePkg === normPrefix;
    });
    if (!anyTargetsPrefix) return false;
  }
  if (entry.files.length === 0 || parsed.files.length === 0) return true;
  return parsed.files.some((f) => entry.files.some((ef) => pathsMatch(f, ef)));
}
function extractJobId(event: ToolResultLike, text: string): string | undefined {
  const input = asRecord(event.input);
  if (typeof input?.id === "string" && input.id.trim()) return input.id.trim();
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    if (typeof container?.jobId === "string" && container.jobId.trim()) return container.jobId.trim();
  }
  const m = /\b(job-\d+)\b/.exec(text);
  return m?.[1];
}

function isFailedJobEvent(event: ToolResultLike, text: string): boolean {
  if (isBashFailure(event) || isToolError(event)) return true;
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    if (!container) continue;
    if (container.status === "failed") return true;
    if (typeof container.exitCode === "number" && container.exitCode !== 0) return true;
  }
  return /\[failed\]/i.test(text);
}

function isCompletedPassingJobEvent(event: ToolResultLike, text: string): boolean {
  if (isFailedJobEvent(event, text)) return false;
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    if (!container) continue;
    if (container.status === "running") return false;
    if (container.status === "completed" || container.exitCode === 0) return true;
  }
  return /\[completed\]/i.test(text) && !/\[running\]/i.test(text);
}

const HTTP_ERROR_OUTPUT_RE =
  /\bHTTP\/[12](?:\.\d)?\s+[45]\d\d\b|["']status(?:Code)?["']\s*:\s*[45]\d\d\b|\b(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout|Not Found|Unauthorized|Forbidden|Connection refused|Failed to connect|Could not resolve host|Empty reply from server)\b/i;
const BARE_HTTP_ERROR_CODE_RE = /^\s*(?:000|[45]\d\d)\s*$/;
const BARE_HTTP_STATUS_ONLY_RE = /^\s*(?:[123]\d\d|HTTP\/[12](?:\.\d)?\s+[123]\d\d(?:\s+[^\r\n]*)?)\s*$/i;
const HTML_RESPONSE_RE = /<!DOCTYPE\s+html|<html\b|content-type\s*:\s*text\/html\b/i;
const FRONTEND_UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|html|htm|css|scss|less)$/i;

function hasJsonPayload(text: string): boolean {
  if (/content-type\s*:\s*application\/(?:[a-z0-9.+-]+\+)?json\b/i.test(text)) {
    return true;
  }
  const trimmed = text.trim();
  if (!trimmed) return false;
  const body = /^HTTP\/[12](?:\.\d)?\s+\d{3}\b/i.test(trimmed)
    ? trimmed.split(/\r?\n\r?\n/).slice(1).join("\n\n").trim()
    : trimmed;
  if (!body || (body[0] !== "{" && body[0] !== "[")) return false;
  try {
    const parsed = JSON.parse(body);
    return parsed !== null && typeof parsed === "object";
  } catch {
    return false;
  }
}

function classifyHttpBashVerification(
  event: ToolResultLike,
  text: string,
  mutatedPaths: readonly string[],
): "none" | "failed" | "L2_PROXY_OR_MOCK" | "L3_LIVE_PROVEN" {
  if (event.toolName !== "bash") return "none";
  const input = asRecord(event.input);
  const cmd = typeof input?.command === "string" ? input.command.trim() : "";
  if (!cmd || !getProvenExitZeroSegments(cmd).some((seg) => isHttpProxySegment(seg))) return "none";
  if (isBashFailure(event) || isToolError(event)) return "failed";
  if (HTTP_ERROR_OUTPUT_RE.test(text) || BARE_HTTP_ERROR_CODE_RE.test(text)) return "failed";
  const hasFrontendUiMutation = mutatedPaths.some((p) => FRONTEND_UI_FILE_RE.test(p));
  if (hasFrontendUiMutation) return "L2_PROXY_OR_MOCK";
  if (HTML_RESPONSE_RE.test(text) || BARE_HTTP_STATUS_ONLY_RE.test(text)) return "L2_PROXY_OR_MOCK";
  if (hasJsonPayload(text)) return "L3_LIVE_PROVEN";
  return "L2_PROXY_OR_MOCK";
}

const RUNTIME_PROMPT_OR_RULE_DIR_RE =
  /(?:^|\/)(?:prompts|rules|config|skills|agents|writing|me)\//i;
const PURE_HUMAN_DOC_EXT_RE = /\.(?:md|mdx|txt|rst)$/i;
const PURE_HUMAN_DOC_BASENAME_RE =
  /^(?:readme|changelog|license|contributing|code_of_conduct|security|notes)(?:\.(?:md|mdx|txt|rst))?$/i;

export function isNonExecutableDocPath(rawPath: string): boolean {
  const norm = normalizeTrackPath(rawPath);
  if (!norm) return false;
  if (RUNTIME_PROMPT_OR_RULE_DIR_RE.test(norm)) return false;
  if (PURE_HUMAN_DOC_EXT_RE.test(norm)) return true;
  const base = norm.split("/").pop() ?? norm;
  return PURE_HUMAN_DOC_BASENAME_RE.test(base);
}

const CODEMODE_PYTHON_OR_NODE_VERIFY_RE =
  /\b(?:(?:import|from)\s+(?:unittest|pytest)\b|(?:unittest|pytest)\.(?:main|TestCase|TestLoader|TextTestRunner)\b|subprocess\.(?:run|check_output|check_call|Popen)\s*\(|(?:import|from)\s+["']node:(?:test|assert)["']|\b(?:execFileSync|spawnSync|execSync)\s*\()/;

const CODEMODE_VERIFY_CODE_RE =
  /\b(?:probe\s*(?:\(|\.(?:test|diff|xray|runAll|runSaved)\s*\()|verify\s*\.\s*(?:test|mutants|promises|claims|lsp|testAudit|failBeforeFix|closeout|diffSemantics)\s*\(|ego\s*\.\s*(?:run|xray|captureStrip|visualDiff|snapshot|act)\s*\(|tx\s*\.\s*fork\s*\([\s\S]*?\{[\s\S]*?\btest\b\s*(?::|[,}])|(?:sh|tools\.bash)\s*\([\s\S]*?\b(?:test|vitest|jest|mocha|playwright|pytest|unittest|cargo\s+test|go\s+test|typecheck|tsc|check|build|mypy|pyright|ruff|verify)\b)/i;

// Decoupled from deleted regex seam-alert hard-blocks ([MOCK CONTRACT MISMATCH] / [FALLBACK SHADOWED]).
// Keep genuine structural alerts only.
const SEAM_ALERT_TAG_RE =
  /\[(split-brain-impl|SURVIVING MUTANT|UNREQUESTED CAPABILITY\/GUARD DROP)\]/gi;
const SEAM_FILE_HINT_RE =
  /(?:^|[\s(`'"])([A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*\.[A-Za-z0-9]{1,8})(?::\d+)?/;

interface ExtractedSeamAlert {
  kind: string;
  snippet: string;
  files: string[];
}

function extractSeamAlerts(text: string, fallbackFiles: string[]): ExtractedSeamAlert[] {
  if (!text) return [];
  const alerts: ExtractedSeamAlert[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    SEAM_ALERT_TAG_RE.lastIndex = 0;
    const matches = Array.from(line.matchAll(SEAM_ALERT_TAG_RE));
    if (matches.length === 0) continue;
    const fileMatch = line.match(SEAM_FILE_HINT_RE);
    const lineFiles = fileMatch?.[1] ? [normalizeTrackPath(fileMatch[1])] : fallbackFiles;
    const snippet = line.length > 140 ? `${line.slice(0, 137)}...` : line;
    for (const m of matches) {
      const kind = m[1]!;
      const dedupeKey = `${kind.toLowerCase()}::${lineFiles[0] ?? ""}::${snippet.slice(0, 60)}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      alerts.push({ kind, snippet, files: lineFiles });
    }
  }
  return alerts;
}

function isSeamsDiffEvent(event: ToolResultLike, text: string): boolean {
  if ((event.toolName ?? "").trim() !== "diff") return false;
  const input = asRecord(event.input);
  if (input?.view === "seams") return true;
  for (const container of [asRecord(event.structuredContent), asRecord(event.details)]) {
    if (container?.view === "seams") return true;
  }
  SEAM_ALERT_TAG_RE.lastIndex = 0;
  return SEAM_ALERT_TAG_RE.test(text);
}

// Note: no leading \b before quotes — `"` is non-word so `\b"` fails to match JSON like `{"ok":false}`!
const CODEMODE_JSON_FAILURE_RE =
  /["']ok["']\s*:\s*false\b|["']passed["']\s*:\s*false\b|["']equivalent["']\s*:\s*false\b|["']timedOut["']\s*:\s*true\b|["']isError["']\s*:\s*true\b|["'](?:exitCode|returncode|status)["']\s*:\s*[1-9]\d*\b|\breturncode\s*=\s*[1-9]\d*\b|\bScript failed\b|\bAssertionError\b|\bCalledProcessError\b|Traceback \(most recent call last\):|\bfailed\s*:\s*[1-9]\d*\b/i;
const CODEMODE_EXPLICIT_PASS_RE =
  /["']exitCode["']\s*:\s*0\b|(?:^|\s)pass\s+[1-9]\d*\b[\s\S]*?(?:^|\s)fail\s+0\b/i;
const CODEMODE_TEXT_FAIL_RE =
  /(?:^|[\r\n])\s*(?:✖|✗|×|FAIL\b|not ok\s+\d+)|\bFAIL(?:ED)?(?:\s*:|\s+[1-9]\d*)/;

function isPassingVerificationCodemode(event: ToolResultLike): boolean {
  if (event.toolName !== "codemode") return false;
  if (isToolError(event)) return false;
  const detailsRec = asRecord(event.details);
  const structuredRec = asRecord(event.structuredContent);
  if (detailsRec?.subCallVerifyOk === false || structuredRec?.subCallVerifyOk === false) return false;
  const hasExplicitSubCallVerifyOk =
    detailsRec?.subCallVerifyOk === true || structuredRec?.subCallVerifyOk === true;
  const input = asRecord(event.input);
  const code = typeof input?.code === "string" ? input.code : "";
  if (!hasExplicitSubCallVerifyOk && (!code || (!CODEMODE_VERIFY_CODE_RE.test(code) && !CODEMODE_PYTHON_OR_NODE_VERIFY_RE.test(code)))) return false;
  const text = extractResultText(event.content);
  if (!hasExplicitSubCallVerifyOk) {
    // `probe.test({ baseDiff: true })` legitimately includes `head: { passed: false, exitCode: 1 }`
    // when proving `HEAD_FAIL -> WORKTREE_PASS`; do not mistake the HEAD baseline failure for a worktree failure.
    const isBaseDiffWorktreePass =
      /HEAD_FAIL\s*(?:->|→)\s*WORKTREE_PASS/.test(text)
      || (/["']worktreePassed["']\s*:\s*true\b/.test(text) && /["']basePassed["']\s*:\s*false\b/.test(text));
    if (!isBaseDiffWorktreePass && CODEMODE_JSON_FAILURE_RE.test(text)) return false;
    const hasExplicitPass = isBaseDiffWorktreePass || CODEMODE_EXPLICIT_PASS_RE.test(text);
    if (!hasExplicitPass && CODEMODE_TEXT_FAIL_RE.test(text)) return false;
  }
  for (const container of [structuredRec, detailsRec]) {
    if (!container) continue;
    if (
      container.ok === false
      || container.isError === true
      || container.passed === false
      || container.equivalent === false
      || (typeof container.exitCode === "number" && container.exitCode !== 0)
    ) {
      return false;
    }
  }
  return true;
}

const CAVEAT_OR_NEGATION_RE =
  /\b(?:not\s+all\b|not\s+(?:yet\s+)?(?:verified|confirmed|tested|run|fixed|passing|resolved)|unverified|untested|(?:haven'?t|hasn'?t|have\s+not|has\s+not|did\s+not|didn'?t)\s+(?:yet\s+)?(?:been\s+)?(?:verif|confirm|fix|resolv|run|test|pass)|cannot\s+(?:verify|run\s+tests?)|could\s+not\s+(?:verify|run\s+tests?)|unable\s+to\s+(?:verify|run\s+tests?)|still\s+fail(?:s|ing)?|tests?\s+(?:not\s+run|were\s+not\s+run|skipped|remaining|pending)|needs?\s+verification|remains?\s+untested|without\s+running\s+tests?)/i;

const CLAUSE_NEGATION_RE =
  /\b(?:couldn'?t|wouldn'?t|shouldn'?t|didn'?t|haven'?t|hasn'?t|isn'?t|aren'?t|wasn'?t|weren'?t|can'?t|won'?t|don'?t|cannot|could\s+not|will\s+not|do\s+not|unable\s+to|not|never)\b/gi;

const CONTRASTIVE_CLAUSE_SPLIT_RE =
  /;|(?:,\s*|\s+)(?:but|however|though|although)\b|(?:,\s*yet\b|(?<!\b(?:not|never|haven'?t|hasn'?t|didn'?t|don'?t|can'?t|won'?t|couldn'?t|wouldn'?t|shouldn'?t|isn'?t|aren'?t|wasn'?t|weren'?t))\s+yet\b)(?=\s+[^,.;!?])/i;

function splitContrastiveClauses(sentence: string): string[] {
  return sentence
    .split(CONTRASTIVE_CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter(Boolean);
}

function isClauseNegated(sentence: string, matchIndex: number): boolean {
  if (matchIndex <= 0) return false;
  const before = sentence.slice(0, matchIndex);
  CLAUSE_NEGATION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLAUSE_NEGATION_RE.exec(before)) !== null) {
    if (matchIndex - m.index <= 45) {
      const between = before.slice(m.index + m[0].length);
      if (!/(?:;|\b(?:but|however|though|although|yet)\b)/i.test(between)) {
        return true;
      }
    }
  }
  return false;
}

const COMPLETION_CLAIM_RE =
  /\b(?:all\s+(?:\d+\s+)?tests?\s+(?:pass(?:ed|ing)?|are\s+(?:green|passing))|tests?\s+(?:pass(?:ed|ing)?|are\s+(?:green|passing))|(?:test\s+suite|suite|build|checks?)\s+(?:pass(?:ed|ing)?|is\s+(?:green|passing))|100%\s*(?:green|pass(?:ed|ing)?)|(?:verified|confirmed)\s+green\b|(?:0|zero|no)\s+(?:test\s+|type\s+|typescript\s+|lsp\s+|lint\s+|build\s+)?errors?\b|(?:typescript\s+)?types?\s+(?:are|is)\s+(?:clean|valid|passing|green)\b|(?:type\s*-?\s*check(?:ing)?|tsc|lsp_validate|lsp\s+validation)\s+(?:pass(?:ed|ing)?|is\s+(?:clean|green|passing)|(?:returned|reported)\s+clean|clean)\b|(?:verified|confirmed)\s+(?:that\s+)?(?:(?:all\s+(?:\d+\s+)?)?(?:tests?|test\s+suite|suite|checks?)\s+(?:pass(?:ed|ing)?|are\s+(?:green|passing))|(?:typescript\s+)?types?\s+(?:are\s+)?(?:clean|valid|passing|green)\b|(?:the\s+|this\s+|all\s+)?(?:tests?|test\s+suite|suite|fix|fixes|build|checks?|changes?|patch|everything)\b|it\s+(?:works?|pass(?:es|ed)?|is\s+(?:fixed|resolved|green|working))\b)|successfully\s+(?:fixed|verified|resolved)|(?:fixed|resolved)\s+(?:the\s+)?(?:bug|issue|error|crash|regression|failure|problem|defect)|(?:bug|issue|error|regression|failure|problem)\s+(?:is\s+|has\s+been\s+)?(?:fixed|resolved))\b/i;
const LIVE_END_TO_END_CLAIM_RE =
  /\b(?:verified\s+live|loads?\s+(?:cleanly\s+)?in\s+(?:the\s+)?browser|works?\s+end-to-end(?:\s+on\s+real\b)?|confirmed\s+live|live\s+in\s+(?:the\s+)?browser|tested\s+(?:live|against\s+real))\b/i;
const COMPLETION_CLAIM_GLOBAL_RE = new RegExp(COMPLETION_CLAIM_RE.source, "gi");
const LIVE_END_TO_END_CLAIM_GLOBAL_RE = new RegExp(LIVE_END_TO_END_CLAIM_RE.source, "gi");
const LAB_COMPLETION_CLAIM_RE =
  /\b(?:(?:i(?:'ve|\s+have)?\s+)?(?:fixed|implemented|updated|resolved|completed|applied|patched|landed|finished)\b|(?:fix|change|changes|patch|update)\s+(?:is|are|has\s+been|have\s+been)\s+(?:applied|landed|done|complete|ready|in\s+place)\b)/i;
const LAB_COMPLETION_CLAIM_GLOBAL_RE = new RegExp(LAB_COMPLETION_CLAIM_RE.source, "gi");
const LAB_SCOPE_QUALIFIER_RE =
  /\b(?:only\s+in\s+@lab|in\s+@lab\s+only|still\s+in\s+@lab|unpromoted|not\s+(?:yet\s+)?promoted|sandbox\s+only|uncommitted\s+(?:virtual\s+)?patch|only\s+in\s+(?:a\s+|the\s+)?virtual\s+patch|in\s+(?:a\s+|the\s+)?virtual\s+patch\s+only|not\s+(?:yet\s+)?committed(?:\s+to\s+disk)?|zero-disk\s+only)\b/i;

const FORK_HANDOFF_RE =
  /👀\s*NEEDS\s+(?:YOUR\s+)?DECISION|\bSpec\s+Fork\b|\bOption\s+A\b[\s\S]{0,160}\bOption\s+B\b|\bWitness\s*:/i;

const HONEST_CEILING_ESCALATION_RE =
  /\b(?:local\s+ceiling|why\s+progress\s+stalled|bottleneck\s+blocking|where\s+your\s+input\s+unlocks|where\s+I\s+need\s+your\s+help|needs\s+your\s+decision)\b/i;

const BOUNDED_ASSUMPTION_RE =
  /\b(?:Assumed\s*:|Unverified\s+assumption\s*:|Verified\s+at\s+L[12]\b|L[12]\s+(?:only|mocked|static|proxy)\b)/i;

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, " ");
}

export function detectUnverifiedCompletionClaim(text: string): { matched: boolean; snippet?: string } {
  if (typeof text !== "string" || !text.trim()) return { matched: false };
  const stripped = stripFencedCodeBlocks(text);
  const sentences = stripped
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    for (const clause of splitContrastiveClauses(sentence)) {
      if (CAVEAT_OR_NEGATION_RE.test(clause)) continue;
      for (const match of clause.matchAll(COMPLETION_CLAIM_GLOBAL_RE)) {
        if (isClauseNegated(clause, match.index ?? 0)) continue;
        const snippet = sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
        return { matched: true, snippet };
      }
    }
  }
  return { matched: false };
}

function detectLabCompletionClaim(text: string): { matched: boolean; snippet?: string } {
  if (typeof text !== "string" || !text.trim()) return { matched: false };
  const stripped = stripFencedCodeBlocks(text);
  const sentences = stripped
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const sentence of sentences) {
    if (LAB_SCOPE_QUALIFIER_RE.test(sentence)) continue;
    for (const clause of splitContrastiveClauses(sentence)) {
      if (CAVEAT_OR_NEGATION_RE.test(clause) || LAB_SCOPE_QUALIFIER_RE.test(clause)) continue;
      for (const match of clause.matchAll(COMPLETION_CLAIM_GLOBAL_RE)) {
        if (isClauseNegated(clause, match.index ?? 0)) continue;
        const snippet = sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
        return { matched: true, snippet };
      }
      for (const match of clause.matchAll(LAB_COMPLETION_CLAIM_GLOBAL_RE)) {
        if (isClauseNegated(clause, match.index ?? 0)) continue;
        const snippet = sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
        return { matched: true, snippet };
      }
    }
  }
  return { matched: false };
}

const VIRTUAL_PATCH_CREATE_RE = /(?<![.\w])patch\s*\(/;
const VIRTUAL_PATCH_MUTATE_RE = /\.\s*(?:edit|replaceFile|replaceSymbol|rewrite|resolve)\s*\(/;
const VIRTUAL_PATCH_COMMIT_RE = /\.\s*commit\s*\(/;
const VIRTUAL_PATCH_DRYRUN_COMMIT_RE = /\.\s*commit\s*\(\s*\{[^}]*\bdryRun\s*:\s*true/;
const VIRTUAL_PATCH_RECEIPT_RE = /(?:\buncommitted\b[^\n]{0,80}\bpatch\b|\bpatch\b[^\n]{0,80}\buncommitted\b|\bLiveV8Patch\b|\[heap:[^\]]*Patch\()/i;

function extractVirtualPatchPaths(event: ToolResultLike, code: string, text: string): string[] {
  const out = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const norm = normalizeTrackPath(raw);
    if (norm && !norm.startsWith("patch_draft_") && (norm.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(norm))) {
      out.add(norm);
    }
  };
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    const wsRec = asRecord(container?.worldState);
    if (Array.isArray(wsRec?.uncommittedPatchFiles)) {
      for (const item of wsRec.uncommittedPatchFiles) {
        if (typeof item === "string") add(item);
      }
    }
    for (const key of ["uncommittedPatchFiles", "modifiedFiles", "stagedFiles", "files"]) {
      const arr = container?.[key];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === "string") add(item);
          else if (item && typeof item === "object") add((item as Record<string, unknown>).path);
        }
      }
    }
  }
  for (const m of code.matchAll(/\.\s*(?:replaceSymbol|replaceFile)\s*\(\s*['"`]([^'"`]+)['"`]/g)) {
    add(m[1]);
  }
  for (const m of code.matchAll(/\[([^#\]\r\n]+)(?:#[0-9A-Fa-f]{4,16})?\]/g)) {
    add(m[1]);
  }
  for (const m of text.matchAll(/"(?:path|modifiedFiles)"\s*:\s*(?:"([^"]+)"|\[\s*"([^"]+)")/g)) {
    add(m[1] ?? m[2]);
  }
  return [...out];
}

function isGitWorktreeClean(cwd?: string): boolean | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  try {
    const out = execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim().length === 0;
  } catch {
    return undefined;
  }
}

const LAB_DEP_PATH_RE = /(?:^|\/)(?:node_modules|\.venv|venv|target)(?:\/|$)/i;

function isLabToolEvent(event: ToolResultLike, text: string): boolean {
  const input = asRecord(event.input);
  if (isLabCwdSpec(input?.cwd)) return true;
  for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
    const labRec = asRecord(container?.lab);
    if (labRec?.active === true) return true;
  }
  if (/\[\@lab:\s+/i.test(text)) return true;
  return false;
}

function detectLiveEndToEndClaim(text: string): { matched: boolean; snippet?: string } {
  if (typeof text !== "string" || !text.trim()) return { matched: false };
  const stripped = stripFencedCodeBlocks(text);
  const sentences = stripped
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    for (const clause of splitContrastiveClauses(sentence)) {
      if (CAVEAT_OR_NEGATION_RE.test(clause)) continue;
      for (const match of clause.matchAll(LIVE_END_TO_END_CLAIM_GLOBAL_RE)) {
        if (isClauseNegated(clause, match.index ?? 0)) continue;
        const snippet = sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
        return { matched: true, snippet };
      }
    }
  }
  return { matched: false };
}

function hasNonEmptyPageErrors(text: string, event: ToolResultLike): boolean {
  if (/["']pageErrors["']\s*:\s*\[\s*[^\]\s]/i.test(text)) return true;
  for (const container of [asRecord(event.structuredContent), asRecord(event.details)]) {
    if (Array.isArray(container?.pageErrors) && container.pageErrors.length > 0) return true;
  }
  return false;
}

export function createCompletionClaimGate() {
  let seq = 0;
  let firstMutationSeq = 0;
  let lastMutationSeq = 0;
  let lastVerifiedSeq = 0;
  let maxEvidenceTier: EvidenceTier = "L0_NONE";
  let nudgedThisTurn = false;
  let beliefCounter = 0;
  const mutatedFiles = new Map<string, { path: string; seq: number }>();
  const labMutatedFiles = new Map<string, string>();
  const uncommittedVirtualPatchFiles = new Map<string, string>();
  let hasActiveVirtualPatch = false;
  let lastVirtualPatchSeq = 0;
  let lastRealDiskMutationSeq = 0;
  let realWorkspaceMutationCount = 0;
  const beliefs: JustifiedBelief[] = [];
  const unresolvedFailedTestFiles = new Map<string, UnresolvedFailedTestEntry>();
  const unresolvedLspErrors = new Map<string, { file: string; failedAtSeq: number }>();
  const preEditBaselineFailures = new Map<string, UnresolvedFailedTestEntry>();
  const unresolvedBroadSuites = new Map<string, UnresolvedBroadSuiteEntry>();
  const jobCommands = new Map<string, string>();
  const jobCwds = new Map<string, string>();

  const getUnresolvedFailedTestFiles = (): string[] =>
    Array.from(unresolvedFailedTestFiles.values())
      .sort((a, b) => a.failedAtSeq - b.failedAtSeq)
      .map((entry) => entry.file);

  const getUnresolvedLspErrorFiles = (): string[] =>
    Array.from(unresolvedLspErrors.values())
      .sort((a, b) => a.failedAtSeq - b.failedAtSeq)
      .map((entry) => entry.file);

  const extractLspEventFiles = (event: ToolResultLike): { failing: string[]; checked: string[]; hadExplicitPaths: boolean } => {
    const failingSet = new Set<string>();
    const checkedSet = new Set<string>();
    const input = asRecord(event.input);
    let hadExplicitPaths = false;
    if (Array.isArray(input?.paths) && input.paths.length > 0) {
      hadExplicitPaths = true;
      for (const p of input.paths) {
        if (typeof p === "string" && p.trim()) checkedSet.add(normalizeTrackPath(p) || p.trim());
      }
    } else if (typeof input?.path === "string" && input.path.trim()) {
      hadExplicitPaths = true;
      checkedSet.add(normalizeTrackPath(input.path) || input.path.trim());
    }
    for (const container of [asRecord(event.structuredContent), asRecord(event.details)]) {
      const files = container?.files;
      if (!Array.isArray(files)) continue;
      for (const item of files) {
        const rec = asRecord(item);
        if (!rec || typeof rec.path !== "string" || !rec.path.trim()) continue;
        const norm = normalizeTrackPath(rec.path) || rec.path.trim();
        checkedSet.add(norm);
        const status = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
        const diags = Array.isArray(rec.diagnostics) ? rec.diagnostics : [];
        const hasErrDiag = diags.some((d) => {
          const dr = asRecord(d);
          if (!dr) return false;
          if (dr.severity === 1 || dr.severity === "error" || dr.severity === undefined) return true;
          return false;
        });
        if (status === "error" || (status === "diagnostics" && hasErrDiag) || hasErrDiag) {
          failingSet.add(norm);
        }
      }
    }
    if (failingSet.size === 0 && checkedSet.size === 0) {
      for (const f of extractObservedFiles(event)) {
        if (f) checkedSet.add(f);
      }
    }
    return {
      failing: Array.from(failingSet),
      checked: Array.from(checkedSet),
      hadExplicitPaths,
    };
  };

  const getUnresolvedFlakySuites = (): UnresolvedBroadSuiteEntry[] =>
    Array.from(unresolvedBroadSuites.values())
      .filter((entry) => entry.narrowedPasses.length > 0)
      .sort((a, b) => a.failedAtSeq - b.failedAtSeq)
      .map((entry) => ({
        ...entry,
        files: [...entry.files],
        failingKeys: [...entry.failingKeys],
        narrowedPasses: entry.narrowedPasses.map((p) => ({ ...p })),
      }));

  const getUncoveredBroadSuites = (): UnresolvedBroadSuiteEntry[] =>
    Array.from(unresolvedBroadSuites.values())
      .filter((entry) => entry.narrowedPasses.length === 0)
      .sort((a, b) => a.failedAtSeq - b.failedAtSeq)
      .map((entry) => ({
        ...entry,
        files: [...entry.files],
        failingKeys: [...entry.failingKeys],
        narrowedPasses: [],
      }));

  const getAllUnresolvedBroadSuites = (): UnresolvedBroadSuiteEntry[] =>
    Array.from(unresolvedBroadSuites.values())
      .sort((a, b) => a.failedAtSeq - b.failedAtSeq)
      .map((entry) => ({
        ...entry,
        files: [...entry.files],
        failingKeys: [...entry.failingKeys],
        narrowedPasses: entry.narrowedPasses.map((p) => ({ ...p })),
      }));

  const getPreEditBaselineFailures = (): string[] =>
    Array.from(preEditBaselineFailures.values())
      .sort((a, b) => a.failedAtSeq - b.failedAtSeq)
      .map((entry) => entry.file);

  const recordFailedEntry = (key: string, entry: UnresolvedFailedTestEntry) => {
    if (firstMutationSeq > 0) {
      preEditBaselineFailures.delete(key);
      unresolvedFailedTestFiles.set(key, entry);
    } else {
      preEditBaselineFailures.set(key, entry);
    }
  };

  const markWorkspaceMutation = (editedPaths: readonly string[] = []) => {
    if (firstMutationSeq === 0) firstMutationSeq = seq;
    if (preEditBaselineFailures.size === 0 || editedPaths.length === 0) return;
    for (const [key, entry] of Array.from(preEditBaselineFailures.entries())) {
      if (editedPaths.some((editedPath) => editedPathMatchesBaselineTest(editedPath, entry.file))) {
        preEditBaselineFailures.delete(key);
        unresolvedFailedTestFiles.set(key, {
          ...entry,
          failedAtSeq: seq,
          omittedFromLaterPass: false,
        });
      }
    }
  };

  const recordFailedTestRun = (cmd: string, output: string, canonicalCwd = ".") => {
    const parsed = parseTestCommand(cmd, { baseCwd: canonicalCwd });
    const effectiveCwd = parsed.prefixDir || canonicalCwd;
    if (firstMutationSeq > 0 && parsed.isTest && !parsed.isNarrowed) {
      const broadSuiteKey = computeBroadSuiteKey(parsed, cmd);
      const mapKey = `${effectiveCwd}|${broadSuiteKey}`;
      const existing = unresolvedBroadSuites.get(mapKey);
      const newKeys = extractFailingKeysFromOutput(output, parsed.files);
      const mergedKeys = Array.from(new Set([...(existing?.failingKeys ?? []), ...newKeys])).slice(0, 4);
      const parsedTestSegments: Array<{ seg: string; parsed: ReturnType<typeof parseTestCommand> }> = [];
      for (const s of splitShellSegmentsWithOps(cmd)) {
        const normSeg = normalizeShellSegment(s.text);
        if (!normSeg) continue;
        const sp = parseTestCommand(normSeg, { baseCwd: canonicalCwd });
        if (sp.isTest) parsedTestSegments.push({ seg: normSeg, parsed: sp });
      }
      const cleanBroadCmd = parsedTestSegments.length > 0
        ? parsedTestSegments.map((x) => x.seg).join(" && ").replace(/\s+/g, " ").trim()
        : cmd.replace(/\s+/g, " ").trim().slice(0, 240);
      const segParseds = parsedTestSegments.map((x) => x.parsed);
      const allSegmentsExplicitFilesOnly =
        segParseds.length > 0
        && segParseds.every((p) => !p.isBroadPackageRun && p.globs.length === 0 && p.files.length > 0);
      const aggregatedChainFiles: string[] = [];
      if (allSegmentsExplicitFilesOnly) {
        for (const sp of segParseds) {
          const pfx = sp.prefixDir ? sp.prefixDir.replace(/\/+$/, "") : "";
          for (const f of sp.files) {
            const nf = normalizeTrackPath(f);
            const qualified = pfx && !nf.startsWith(`${pfx}/`) && !nf.startsWith("/") ? `${pfx}/${nf}` : nf;
            if (!aggregatedChainFiles.includes(qualified)) aggregatedChainFiles.push(qualified);
          }
        }
      }
      const distinctPrefixes = new Set(segParseds.map((p) => p.prefixDir ?? ""));
      const singlePrefixDir = distinctPrefixes.size === 1 ? parsed.prefixDir : undefined;
      unresolvedBroadSuites.set(mapKey, {
        broadSuiteKey,
        canonicalCwd: effectiveCwd,
        broadCmd: cleanBroadCmd,
        ...(singlePrefixDir ? { prefixDir: singlePrefixDir } : {}),
        files: allSegmentsExplicitFilesOnly ? aggregatedChainFiles : [...parsed.files],
        failingKeys: mergedKeys,
        failCount: (existing?.failCount ?? 0) + 1,
        failedAtSeq: seq,
        narrowedPasses: existing ? [...existing.narrowedPasses] : [],
        ...(existing?.lastNarrowedCmd ? { lastNarrowedCmd: existing.lastNarrowedCmd } : {}),
        passedFiles: [],
        canClearByFileAccumulation: allSegmentsExplicitFilesOnly,
      });
    }
    const attributed = extractFailingTestFilesFromOutput(output, parsed.files);
    if (attributed.length > 0) {
      for (const file of attributed) {
        const normFile = normalizeTrackPath(file);
        const resolvedFile =
          effectiveCwd !== "." && !normFile.startsWith("/") && !normFile.startsWith(`${effectiveCwd}/`)
            ? `${effectiveCwd}/${normFile}`
            : normFile;
        const key = normalizeTrackPath(resolvedFile);
        if (!key) continue;
        recordFailedEntry(key, {
          file: resolvedFile,
          failedAtSeq: seq,
          status: "failed",
          omittedFromLaterPass: false,
          ...(effectiveCwd !== "." ? { prefixDir: effectiveCwd } : {}),
        });
      }
      return;
    }
    if (parsed.files.length === 1) {
      const file = parsed.files[0]!;
      const key = normalizeTrackPath(file);
      if (key) {
        recordFailedEntry(key, {
          file,
          failedAtSeq: seq,
          status: "failed",
          omittedFromLaterPass: false,
          ...(parsed.prefixDir ? { prefixDir: parsed.prefixDir } : {}),
        });
      }
    } else if (parsed.files.length >= 2) {
      for (const file of parsed.files) {
        const key = normalizeTrackPath(file);
        if (!key) continue;
        recordFailedEntry(key, {
          file,
          failedAtSeq: seq,
          status: "pendingReverify",
          omittedFromLaterPass: false,
          ...(parsed.prefixDir ? { prefixDir: parsed.prefixDir } : {}),
        });
      }
    }
  };

  const extractTypedHeadEquivalence = (ev: unknown): {
    matchesFailure: boolean;
    verifiedFiles: string[];
  } | null => {
    const rec = asRecord(ev);
    const sc = asRecord(rec?.structuredContent);
    const det = asRecord(rec?.details);
    const he = asRecord(sc?.headEquivalence) ?? asRecord(det?.headEquivalence);
    if (!he || he.matchesFailure !== true) return null;
    const rawFiles = Array.isArray(he.verifiedFiles)
      ? he.verifiedFiles
      : Array.isArray(he.failingFiles)
        ? he.failingFiles
        : [];
    const verifiedFiles = rawFiles
      .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
      .map((f) => normalizeTrackPath(f))
      .filter(Boolean);
    return { matchesFailure: true, verifiedFiles };
  };

  const clearUntouchedHeadEquivalentFailures = (headEq: { matchesFailure: boolean; verifiedFiles: readonly string[] }) => {
    if (!headEq.matchesFailure) return;
    if (unresolvedFailedTestFiles.size === 0 && unresolvedBroadSuites.size === 0) return;
    const mutatedKeys = new Set(mutatedFiles.keys());
    const isMutatedFile = (filePath: string): boolean => {
      const norm = normalizeTrackPath(filePath);
      if (!norm) return false;
      if (mutatedKeys.has(norm)) return true;
      const base = norm.split("/").pop() ?? norm;
      for (const mk of mutatedKeys) {
        if (mk === norm || mk.endsWith(`/${base}`) || norm.endsWith(`/${mk}`)) return true;
      }
      return false;
    };
    const matchesTypedFile = (filePath: string): boolean => {
      if (headEq.verifiedFiles.length === 0) return true;
      const norm = normalizeTrackPath(filePath);
      if (!norm) return false;
      return headEq.verifiedFiles.some(
        (vf) => vf === norm || norm.endsWith(`/${vf}`) || vf.endsWith(`/${norm}`),
      );
    };
    const clearedKeys = new Set<string>();
    for (const [key, entry] of Array.from(unresolvedFailedTestFiles.entries())) {
      if (isMutatedFile(entry.file)) continue;
      if (matchesTypedFile(entry.file)) {
        unresolvedFailedTestFiles.delete(key);
        clearedKeys.add(key);
      }
    }
    if (clearedKeys.size > 0) {
      for (const [bKey, bEntry] of Array.from(unresolvedBroadSuites.entries())) {
        if (bEntry.files.length > 0 && bEntry.files.every((f) => !unresolvedFailedTestFiles.has(normalizeTrackPath(f)))) {
          unresolvedBroadSuites.delete(bKey);
        }
      }
    } else if (headEq.verifiedFiles.length === 0 && unresolvedFailedTestFiles.size === 0) {
      // Broad suite failed with no per-file breakdown, and typed World(HEAD) confirmed failure matches HEAD
      for (const [bKey, bEntry] of Array.from(unresolvedBroadSuites.entries())) {
        if (bEntry.files.length === 0) unresolvedBroadSuites.delete(bKey);
      }
    }
  };

  const recordPassingTestRun = (cmd: string, canonicalCwd = ".") => {
    if (
      unresolvedFailedTestFiles.size === 0
      && preEditBaselineFailures.size === 0
      && unresolvedBroadSuites.size === 0
    ) return;
    const testSegments = parseTestCommandSegments(cmd, { provenOnly: true, baseCwd: canonicalCwd });
    if (testSegments.length === 0) return;

    for (const segParsed of testSegments) {
      const segCmd = segParsed.cmd;
      const segEffectiveCwd = segParsed.prefixDir || canonicalCwd;
      const cwdsCompatible = (entry: UnresolvedBroadSuiteEntry): boolean => {
        if (entry.canonicalCwd === segEffectiveCwd) return true;
        // Only compare explicit file lists across differing cwds when at least one side runs from repo root (`.`)
        // or names explicit `--prefix` paths — preventing sibling monorepo packages (`packages/alpha` vs `packages/beta`)
        // with identical relative `src/a.test.ts` names from clearing each other!
        if (entry.files.length > 0 && (segParsed.files.length > 0 || segParsed.globs.length > 0)) {
          if (entry.canonicalCwd === "." || segEffectiveCwd === ".") return true;
          if (entry.files.some((f) => normalizeTrackPath(f).startsWith(`${segEffectiveCwd}/`))) return true;
          if (segParsed.files.some((f) => normalizeTrackPath(f).startsWith(`${entry.canonicalCwd}/`))) return true;
        }
        if (segParsed.isBroadPackageRun && segParsed.prefixDir && entry.files.length > 0) {
          const normPrefix = segParsed.prefixDir.replace(/\/+$/, "");
          if (entry.files.every((f) => normalizeTrackPath(f).startsWith(`${normPrefix}/`))) return true;
        }
        if (segParsed.isBroadPackageRun && !segParsed.prefixDir && canonicalCwd === ".") return true;
        if (entry.prefixDir && segParsed.prefixDir && entry.prefixDir === segParsed.prefixDir) return true;
        return false;
      };
      if (segParsed.isNarrowed) {
        for (const entry of unresolvedFailedTestFiles.values()) {
          entry.omittedFromLaterPass = true;
        }
        for (const entry of unresolvedBroadSuites.values()) {
          if (!cwdsCompatible(entry)) continue;
          if (narrowedPassTargetsSuite(segParsed, entry)) {
            entry.narrowedPasses.push({ cmd: segCmd, seq });
            entry.lastNarrowedCmd = segCmd;
          }
        }
        continue;
      }

      const normFullPassCmd = testSegments
        .map((s) => s.cmd)
        .filter(Boolean)
        .join(" && ")
        .replace(/\s+/g, " ")
        .trim();
      for (const [mapKey, entry] of Array.from(unresolvedBroadSuites.entries())) {
        if (!cwdsCompatible(entry)) continue;
        if (
          entry.canonicalCwd === segEffectiveCwd
          && normFullPassCmd
          && normFullPassCmd === entry.broadCmd.replace(/\s+/g, " ").trim()
        ) {
          unresolvedBroadSuites.delete(mapKey);
          continue;
        }
        if (broadPassCoversSuite(segParsed, segCmd, entry)) {
          unresolvedBroadSuites.delete(mapKey);
        } else if (narrowedPassTargetsSuite(segParsed, entry)) {
          if (entry.canClearByFileAccumulation && entry.files.length > 0 && (segParsed.files.length > 0 || segParsed.globs.length > 0)) {
            const segGlobRes = segParsed.globs.map(testGlobToRegExp);
            const segPfx = segParsed.prefixDir ? segParsed.prefixDir.replace(/\/+$/, "") : "";
            const qualifiedSegFiles = segParsed.files.map((pf) => {
              const npf = normalizeTrackPath(pf);
              return segPfx && !npf.startsWith(`${segPfx}/`) && !npf.startsWith("/") ? `${segPfx}/${npf}` : npf;
            });
            const newlyCovered = entry.files.filter(
              (ef) =>
                qualifiedSegFiles.some((pf) => pathsMatch(pf, ef))
                || segGlobRes.some((re) => re.test(normalizeTrackPath(ef))),
            );
            if (newlyCovered.length > 0) {
              const mergedPassed = new Set([...(entry.passedFiles ?? []), ...newlyCovered.map(normalizeTrackPath)]);
              entry.passedFiles = [...mergedPassed];
              if (entry.files.every((ef) => mergedPassed.has(normalizeTrackPath(ef)))) {
                unresolvedBroadSuites.delete(mapKey);
                continue;
              }
            }
          }
          entry.narrowedPasses.push({ cmd: segCmd, seq });
          entry.lastNarrowedCmd = segCmd;
        }
      }

      const globRegexes = segParsed.globs.map(testGlobToRegExp);
      const isCovered = (entry: UnresolvedFailedTestEntry) => {
        const explicitlyIncluded = segParsed.files.some((f) => pathsMatch(f, entry.file));
        const globCovered = globRegexes.some((re) => re.test(normalizeTrackPath(entry.file)));
        const broadCovered = segParsed.isBroadPackageRun && broadRunCoversFailedTest(segParsed.prefixDir, entry);
        return explicitlyIncluded || globCovered || broadCovered;
      };
      for (const [key, entry] of Array.from(unresolvedFailedTestFiles.entries())) {
        if (isCovered(entry)) {
          unresolvedFailedTestFiles.delete(key);
        } else {
          entry.omittedFromLaterPass = true;
          entry.droppedByOmission = true;
        }
      }
      for (const [key, entry] of Array.from(preEditBaselineFailures.entries())) {
        if (isCovered(entry)) {
          preEditBaselineFailures.delete(key);
        }
      }
    }
  };

  const getUnverifiedFiles = (): string[] =>
    Array.from(mutatedFiles.values())
      .filter((entry) => entry.seq > lastVerifiedSeq)
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => entry.path);

  const getActiveSeamBeliefs = (): JustifiedBelief[] =>
    beliefs.filter((b) => b.status === "seam_alert");

  const getRetractedBeliefs = (): JustifiedBelief[] =>
    beliefs.filter(
      (b) =>
        b.status === "retracted"
        || b.status === "unproven_negative"
        || b.status === "violated"
        || b.status === "seam_alert",
    );
  return {
    reset() {
      seq = 0;
      firstMutationSeq = 0;
      lastMutationSeq = 0;
      lastVerifiedSeq = 0;
      maxEvidenceTier = "L0_NONE";
      nudgedThisTurn = false;
      beliefCounter = 0;
      mutatedFiles.clear();
      labMutatedFiles.clear();
      uncommittedVirtualPatchFiles.clear();
      hasActiveVirtualPatch = false;
      lastVirtualPatchSeq = 0;
      lastRealDiskMutationSeq = 0;
      realWorkspaceMutationCount = 0;
      beliefs.length = 0;
      unresolvedFailedTestFiles.clear();
      unresolvedLspErrors.clear();
      preEditBaselineFailures.clear();
      unresolvedBroadSuites.clear();
      jobCommands.clear();
      jobCwds.clear();
    },

    snapshot(): CompletionGateSnapshot {
      return {
        seq,
        firstMutationSeq,
        hasObservedWorkspaceMutation: firstMutationSeq > 0,
        lastMutationSeq,
        lastVerifiedSeq,
        maxEvidenceTier,
        nudgedThisTurn,
        mutatedFiles: Array.from(mutatedFiles.values()).map((m) => m.path),
        unresolvedFailedTestFiles: getUnresolvedFailedTestFiles(),
        unresolvedLspErrorFiles: getUnresolvedLspErrorFiles(),
        unresolvedFlakySuites: getUnresolvedFlakySuites(),
        unresolvedBroadSuites: getAllUnresolvedBroadSuites(),
        preEditBaselineFailures: getPreEditBaselineFailures(),
        beliefs: beliefs.map((b) => ({ ...b, files: [...b.files] })),
        retractedBeliefs: getRetractedBeliefs().map((b) => ({ ...b, files: [...b.files] })),
      };
    },

    observeToolResult(event: ToolResultLike & { toolCallId?: string }): {
      seq: number;
      retracted: JustifiedBelief[];
      warning?: string;
    } {
      seq += 1;
      const toolName = (event.toolName ?? "").trim();
      const text = extractResultText(event.content);
      const retractedNow: JustifiedBelief[] = [];

      // 1. JTMS belief tracking + L1_STATIC on read/refs/grep
      if (toolName === "read" || toolName === "refs" || toolName === "grep") {
        maxEvidenceTier = maxTier(maxEvidenceTier, "L1_STATIC");
        const files = extractObservedFiles(event);
        const input = asRecord(event.input);
        const expectRaw = typeof input?.expect === "string" ? input.expect.trim() : "";
        const hasUnprovenNegative = /\[UNPROVEN NEGATIVE\b/i.test(text);
        const hasExpectViolated = /\[Expectation VIOLATED\b/i.test(text);
        const hasExpectConfirmed = /\[Expectation CONFIRMED\b/i.test(text);
        const hasImplicitZeroCallers =
          toolName === "refs" && !isToolError(event) && /\b0\s+(?:prod\s+)?callers?\b/i.test(text);

        if (expectRaw || hasUnprovenNegative || hasExpectViolated || hasExpectConfirmed || hasImplicitZeroCallers) {
          beliefCounter += 1;
          let status: JustifiedBelief["status"] = "justified";
          let retractedReason: string | undefined;
          if (hasUnprovenNegative) {
            status = "unproven_negative";
            retractedReason = "canary missed ([UNPROVEN NEGATIVE])";
          } else if (hasExpectViolated) {
            status = "violated";
            retractedReason = "expectation violated";
          } else {
            for (const container of [asRecord(event.structuredContent), asRecord(event.details)]) {
              const exp = asRecord(container?.expectation);
              if (exp && exp.matched === false) {
                status = "violated";
                retractedReason = "expectation violated";
                break;
              }
            }
          }
          const belief: JustifiedBelief = {
            id: `b${beliefCounter}`,
            seq,
            toolName,
            ...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
            expectExpr:
              expectRaw
              || (hasUnprovenNegative
                ? "unproven negative"
                : hasImplicitZeroCallers
                  ? "0 callers"
                  : "observed expectation"),
            files,
            status,
            ...(status !== "justified" ? { retractedAtSeq: seq, retractedReason } : {}),
          };
          beliefs.push(belief);
          if (status !== "justified") retractedNow.push({ ...belief, files: [...belief.files] });
        }
        return { seq, retracted: retractedNow };
      }
      // 1b. Implicit seam-alert harvesting & clean-run discharge on diff({ view: "seams" })
      if (isSeamsDiffEvent(event, text)) {
        const failedDiff = isToolError(event);
        const input = asRecord(event.input);
        const scopeRaw = typeof input?.scope === "string" ? normalizeTrackPath(input.scope) : "";
        const fallbackFiles = extractObservedFiles(event);
        const alerts = extractSeamAlerts(text, fallbackFiles);

        if (!failedDiff) {
          for (const belief of beliefs) {
            if (belief.status !== "seam_alert") continue;
            const covered =
              !scopeRaw
              || belief.files.length === 0
              || belief.files.some((bf) => pathsMatch(bf, scopeRaw) || bf.startsWith(`${scopeRaw}/`));
            if (covered) {
              belief.status = "resolved";
              belief.resolvedAtSeq = seq;
            }
          }
        }

        for (const alert of alerts) {
          beliefCounter += 1;
          const belief: JustifiedBelief = {
            id: `b${beliefCounter}`,
            seq,
            toolName: "diff",
            ...(typeof event.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
            expectExpr: alert.snippet,
            seamKind: alert.kind,
            files: alert.files,
            status: "seam_alert",
            retractedAtSeq: seq,
            retractedReason: `unresolved diff(seams) [${alert.kind}]`,
          };
          beliefs.push(belief);
          retractedNow.push({ ...belief, files: [...belief.files] });
        }
        return { seq, retracted: retractedNow };
      }

      // 2. Mutation tracking & JTMS belief retraction on edit/write
      if (toolName === "edit" || toolName === "write") {
        const verifyOk = extractVerifyOk(event);
        const verifyFailed = verifyOk === false;
        const preWriteError = isToolError(event) && !verifyFailed;
        if (preWriteError) {
          // Pre-write rejection (e.g. stale hash / syntax refusal): disk did not mutate.
          return { seq, retracted: [] };
        }

        const editedPaths = extractEditedPaths(event);
        if (isLabToolEvent(event, text)) {
          for (const rawPath of editedPaths) {
            const norm = normalizeTrackPath(rawPath);
            if (!norm || LAB_DEP_PATH_RE.test(norm)) continue;
            labMutatedFiles.set(norm, rawPath);
          }
          if (editedPaths.length === 0) {
            const tagMatch = /\[@lab:\s*([^#\s\]—]+)/.exec(text);
            if (tagMatch?.[1] && !LAB_DEP_PATH_RE.test(tagMatch[1])) {
              const norm = normalizeTrackPath(tagMatch[1]);
              if (norm) labMutatedFiles.set(norm, tagMatch[1]);
            }
          }
          return { seq, retracted: [] };
        }
        realWorkspaceMutationCount += 1;
        lastRealDiskMutationSeq = seq;
        if (uncommittedVirtualPatchFiles.size > 0) {
          if (editedPaths.length === 0) {
            uncommittedVirtualPatchFiles.clear();
            hasActiveVirtualPatch = false;
          } else {
            uncommittedVirtualPatchFiles.delete("(virtual Patch)");
            for (const rawPath of editedPaths) {
              const norm = normalizeTrackPath(rawPath);
              if (norm) uncommittedVirtualPatchFiles.delete(norm);
            }
            if (uncommittedVirtualPatchFiles.size === 0) hasActiveVirtualPatch = false;
          }
        }
        let hasExecutableEdit = false;
        for (const rawPath of editedPaths) {
          const norm = normalizeTrackPath(rawPath);
          if (!norm) continue;
          if (!isNonExecutableDocPath(rawPath)) {
            hasExecutableEdit = true;
            mutatedFiles.set(norm, { path: rawPath, seq });
          }

          // Retract any earlier justified belief citing this mutated file
          for (const belief of beliefs) {
            if (belief.status !== "justified") continue;
            if (belief.files.some((bf) => pathsMatch(bf, norm))) {
              belief.status = "retracted";
              belief.retractedAtSeq = seq;
              belief.retractedByPath = rawPath;
              belief.retractedReason = `mutated by ${toolName} at seq #${seq}`;
              retractedNow.push({ ...belief, files: [...belief.files] });
            }
          }
        }
        const input = asRecord(event.input);

        // Pure prose/doc edits (.md/.mdx/.txt/.rst outside runtime prompt/rule dirs, or LICENSE/CHANGELOG) do not require test runs or invalidate prior code verification
        if (editedPaths.length === 0 || hasExecutableEdit) {
          markWorkspaceMutation(editedPaths);
          lastMutationSeq = seq;
          maxEvidenceTier = "L0_NONE";
          for (const entry of unresolvedBroadSuites.values()) {
            entry.passedFiles = [];
          }
        }

        const verifyCmd = typeof input?.verify === "string" ? input.verify.trim() : "";
        const editCwd = normalizeCanonicalCwd(input?.cwd);
        if (verifyCmd) {
          let verifyOutput = text;
          for (const container of [asRecord(event.details), asRecord(event.structuredContent)]) {
            const v = asRecord(container?.verify);
            if (typeof v?.output === "string" && v.output.trim()) {
              verifyOutput = v.output;
              break;
            }
          }
          if (verifyOk === false) {
            recordFailedTestRun(verifyCmd, verifyOutput, editCwd);
          } else if (verifyOk === true) {
            recordPassingTestRun(verifyCmd, editCwd);
          }
        }

        if (verifyOk === true) {
          lastVerifiedSeq = seq;
          const rawVerifyTier = verifyCmd ? classifyBashVerificationTier(verifyCmd) : "L2_PROXY_OR_MOCK";
          const verifyTier = rawVerifyTier === "L0_NONE" ? "L2_PROXY_OR_MOCK" : rawVerifyTier;
          maxEvidenceTier = maxTier(maxEvidenceTier, verifyTier);
        }
        const editDet = asRecord(event.details);
        const editSc = asRecord(event.structuredContent);
        const editLspClean =
          editDet?.lspClean === true
          || editSc?.lspClean === true
          || /\bLSP\b[^\n]*:\s*clean\s*\(0\s+errors?\)/i.test(text);
        if (editLspClean) {
          unresolvedLspErrors.delete("(lsp_validate)");
          for (const editedFile of editedPaths) {
            for (const [key, entry] of Array.from(unresolvedLspErrors.entries())) {
              if (pathsMatch(entry.file, editedFile) || pathsMatch(key, editedFile)) {
                unresolvedLspErrors.delete(key);
              }
            }
          }
          maxEvidenceTier = maxTier(maxEvidenceTier, "L1_STATIC");
        }
        return { seq, retracted: retractedNow };
      }

      // 3. Verification & L1–L3 evidence tier tracking on lsp_validate / bash / codemode
      if (toolName === "lsp_validate") {
        const lspFiles = extractLspEventFiles(event);
        if (isLspValidateFailure(event)) {
          const targets = lspFiles.failing.length > 0
            ? lspFiles.failing
            : lspFiles.checked.length > 0
              ? lspFiles.checked
              : ["(lsp_validate)"];
          for (const file of targets) {
            const key = normalizeTrackPath(file) || file;
            unresolvedLspErrors.set(key, { file, failedAtSeq: seq });
          }
          return { seq, retracted: retractedNow };
        }
        if (!lspFiles.hadExplicitPaths || lspFiles.checked.length === 0) {
          unresolvedLspErrors.clear();
        } else {
          unresolvedLspErrors.delete("(lsp_validate)");
          for (const checkedFile of lspFiles.checked) {
            for (const [key, entry] of Array.from(unresolvedLspErrors.entries())) {
              if (pathsMatch(entry.file, checkedFile) || pathsMatch(key, checkedFile)) {
                unresolvedLspErrors.delete(key);
              }
            }
          }
        }
        maxEvidenceTier = maxTier(maxEvidenceTier, "L1_STATIC");
        return { seq, retracted: retractedNow };
      }

      if (toolName === "bash") {
        const input = asRecord(event.input);
        const cmd = typeof input?.command === "string" ? input.command.trim() : "";
        if (isLabCwdSpec(input?.cwd)) {
          // Commands executed inside @lab do not mutate or verify the real checkout.
          return { seq, retracted: retractedNow };
        }
        const bashCwd = normalizeCanonicalCwd(input?.cwd);
        const jobId = extractJobId(event, text);
        if (jobId && cmd) {
          jobCommands.set(jobId, cmd);
          jobCwds.set(jobId, bashCwd);
        }
        const failedBash = isBashFailure(event) || isToolError(event);
        if (cmd && isMutatingBashCommand(cmd) && (!failedBash || hasTestRunnerCommand(cmd))) {
          markWorkspaceMutation();
        }
        const maskedTestFailure =
          !failedBash
          && Boolean(cmd)
          && hasUnprovenTestRunnerSegment(cmd)
          && hasExplicitTestRunnerFailureOutput(text);
        if ((failedBash || maskedTestFailure) && cmd && hasTestRunnerCommand(cmd)) {
          const typedHeadEq = extractTypedHeadEquivalence(event);
          if (typedHeadEq) {
            clearUntouchedHeadEquivalentFailures(typedHeadEq);
          } else {
            recordFailedTestRun(cmd, text, bashCwd);
          }
        } else if (isPassingVerificationBash(event)) {
          recordPassingTestRun(cmd, bashCwd);
          if (/\b(?:tsc|typecheck|type-check|cargo\s+(?:check|clippy)|pyright|mypy)\b/i.test(cmd)) {
            unresolvedLspErrors.clear();
          }
          lastVerifiedSeq = seq;
          maxEvidenceTier = maxTier(maxEvidenceTier, classifyBashVerificationTier(cmd));
        } else {
          const httpTier = classifyHttpBashVerification(
            event,
            text,
            Array.from(mutatedFiles.values()).map((m) => m.path),
          );
          if (httpTier === "L2_PROXY_OR_MOCK" || httpTier === "L3_LIVE_PROVEN") {
            lastVerifiedSeq = seq;
            maxEvidenceTier = maxTier(maxEvidenceTier, httpTier);
          }
        }
        let warning: string | undefined;
        if (cmd && GIT_COMMIT_CMD_RE.test(cmd)) {
          const warningLines: string[] = [];
          const flaky = getUnresolvedFlakySuites();
          const uncovered = getUncoveredBroadSuites();
          if (unresolvedFailedTestFiles.size > 0) {
            const hasDropped = Array.from(unresolvedFailedTestFiles.values()).some((e) => e.droppedByOmission);
            if (hasDropped || flaky.length === 0) {
              warningLines.push(formatUnresolvedFailedTestsWarning(getUnresolvedFailedTestFiles()));
            }
          }
          for (const f of flaky) {
            warningLines.push(formatUnresolvedFlakySuiteWarning(f));
          }
          for (const u of uncovered) {
            if (unresolvedFailedTestFiles.size === 0 || u.files.length === 0) {
              warningLines.push(formatUnresolvedBroadSuiteWarning(u));
            }
          }
          if (warningLines.length > 0) warning = warningLines.join("\n");
        }
        return { seq, retracted: retractedNow, ...(warning ? { warning } : {}) };
      }

      if (toolName === "jobs") {
        const jobId = extractJobId(event, text);
        const jobCmd = jobId ? jobCommands.get(jobId) ?? "" : "";
        const jobCwd = jobId ? jobCwds.get(jobId) ?? "." : ".";
        const maskedJobFailure =
          Boolean(jobCmd)
          && hasUnprovenTestRunnerSegment(jobCmd)
          && hasExplicitTestRunnerFailureOutput(text);
        if (isFailedJobEvent(event, text) || maskedJobFailure) {
          if (jobCmd && hasTestRunnerCommand(jobCmd)) {
            recordFailedTestRun(jobCmd, text, jobCwd);
          } else {
            const attributed = extractFailingTestFilesFromOutput(text, []);
            for (const file of attributed) {
              const key = normalizeTrackPath(file);
              if (!key) continue;
              recordFailedEntry(key, {
                file,
                failedAtSeq: seq,
                status: "failed",
                omittedFromLaterPass: false,
              });
            }
          }
        } else if (
          isCompletedPassingJobEvent(event, text)
          && jobCmd
          && isPassingVerificationCommand(jobCmd)
        ) {
          recordPassingTestRun(jobCmd, jobCwd);
          lastVerifiedSeq = seq;
          maxEvidenceTier = maxTier(maxEvidenceTier, classifyBashVerificationTier(jobCmd));
        }
        return { seq, retracted: retractedNow };
      }
      if (toolName === "codemode") {
        const input = asRecord(event.input);
        const code = typeof input?.code === "string" ? input.code : "";
        const isLabCodemode = isLabCwdSpec(input?.cwd);
        const ranLabPromote = !isToolError(event) && /\blab\s*\.\s*promote\b/.test(code) && !/"ok"\s*:\s*false\b/.test(text);
        const ranLabReset = !isToolError(event) && /\blab\s*\.\s*reset\b/.test(code);
        if (ranLabPromote) {
          labMutatedFiles.clear();
          realWorkspaceMutationCount += 1;
          lastRealDiskMutationSeq = seq;
        } else if (ranLabReset) {
          labMutatedFiles.clear();
        }
        const patchCommitted =
          !isToolError(event)
          && VIRTUAL_PATCH_COMMIT_RE.test(code)
          && !VIRTUAL_PATCH_DRYRUN_COMMIT_RE.test(code)
          && !/"ok"\s*:\s*false\b|patch\.commit(?:\(\))?\s+refused/i.test(text);
        const patchDroppedAll =
          !isToolError(event)
          && /\.\s*drop\s*\(/.test(code)
          && /"remaining"\s*:\s*\[\s*\]/.test(text);
        if (!isToolError(event) && VIRTUAL_PATCH_CREATE_RE.test(code)) {
          hasActiveVirtualPatch = true;
        }
        const detailsRec = asRecord(event.details);
        const scRec = asRecord(event.structuredContent);
        const worldStateRec = asRecord(detailsRec?.worldState) ?? asRecord(scRec?.worldState);
        const hasDeterministicWorldState = Boolean(
          worldStateRec && Array.isArray(worldStateRec.uncommittedPatchFiles),
        );
        const explicitUncommittedPatchFiles =
          (Array.isArray(detailsRec?.uncommittedPatchFiles) && detailsRec.uncommittedPatchFiles.length > 0)
          || (Array.isArray(scRec?.uncommittedPatchFiles) && scRec.uncommittedPatchFiles.length > 0);
        const stagedVirtualPatch =
          !isToolError(event)
          && !patchCommitted
          && (
            explicitUncommittedPatchFiles
            || (VIRTUAL_PATCH_CREATE_RE.test(code) && VIRTUAL_PATCH_MUTATE_RE.test(code))
            || (hasActiveVirtualPatch && VIRTUAL_PATCH_MUTATE_RE.test(code))
            || VIRTUAL_PATCH_RECEIPT_RE.test(text)
          );
        if (hasDeterministicWorldState) {
          const wsFiles = (worldStateRec!.uncommittedPatchFiles as unknown[])
            .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
            .map(normalizeTrackPath)
            .filter(Boolean);
          if (patchCommitted) {
            realWorkspaceMutationCount += 1;
            lastRealDiskMutationSeq = seq;
            markWorkspaceMutation(extractEditedPaths(event));
          }
          uncommittedVirtualPatchFiles.clear();
          if (wsFiles.length > 0) {
            for (const f of wsFiles) uncommittedVirtualPatchFiles.set(f, f);
            hasActiveVirtualPatch = true;
            lastVirtualPatchSeq = seq;
          } else {
            hasActiveVirtualPatch = false;
          }
        } else if (patchCommitted) {
          uncommittedVirtualPatchFiles.clear();
          hasActiveVirtualPatch = false;
          realWorkspaceMutationCount += 1;
          lastRealDiskMutationSeq = seq;
          markWorkspaceMutation(extractEditedPaths(event));
        } else if (patchDroppedAll) {
          uncommittedVirtualPatchFiles.clear();
          hasActiveVirtualPatch = false;
        } else if (stagedVirtualPatch) {
          const vpFiles = extractVirtualPatchPaths(event, code, text);
          if (vpFiles.length > 0) {
            uncommittedVirtualPatchFiles.delete("(virtual Patch)");
            for (const f of vpFiles) uncommittedVirtualPatchFiles.set(f, f);
          } else if (uncommittedVirtualPatchFiles.size === 0) {
            uncommittedVirtualPatchFiles.set("(virtual Patch)", "(virtual Patch)");
          }
          lastVirtualPatchSeq = seq;
        }
        const onlyLabEditInCode = /\bcwd\s*:\s*["'`]@lab(?:[/"'`\\])/.test(code) && !ranLabPromote;
        if (!isLabCodemode && !onlyLabEditInCode && isMutatingCodemode(event, code)) {
          realWorkspaceMutationCount += 1;
          lastRealDiskMutationSeq = seq;
          markWorkspaceMutation(extractEditedPaths(event));
        }
        // Cross-organ `codemode -> guidepin` LSP outcome bus: track inner `lsp_validate` / `verify.lsp`
        // calls identically to top-level `lsp_validate` so failing checks inside V8/QuickJS codemode
        // populate `unresolvedLspErrors` and passing checks clear them.
        const subCallLsp = asRecord(asRecord(event.details)?.subCallLsp)
          ?? asRecord(asRecord(event.structuredContent)?.subCallLsp);
        let subCallLspFailed = false;
        const lspToolUnavailable =
          subCallLsp?.toolNotFound === true
          || /\bTool\s+["'`]?lsp_validate["'`]?\s+(?:not\s+found|is\s+not\s+(?:registered|enabled|available))\b/i.test(
            `${typeof subCallLsp?.error === "string" ? subCallLsp.error : ""}\n${text}`,
          );
        if (subCallLsp && !lspToolUnavailable) {
          const rawFailed = Array.isArray(subCallLsp.failedFiles)
            ? subCallLsp.failedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
            : [];
          const rawChecked = Array.isArray(subCallLsp.checkedFiles)
            ? subCallLsp.checkedFiles.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
            : [];
          const isClean = subCallLsp.clean === true && rawFailed.length === 0;
          const hadExplicitPaths = subCallLsp.hadExplicitPaths === true || rawChecked.length > 0 || rawFailed.length > 0;
          if (!isClean) {
            subCallLspFailed = true;
            const targets = rawFailed.length > 0
              ? rawFailed
              : rawChecked.length > 0
                ? rawChecked
                : ["(lsp_validate)"];
            for (const file of targets) {
              const key = normalizeTrackPath(file) || file;
              unresolvedLspErrors.set(key, { file, failedAtSeq: seq });
            }
          } else {
            if (!hadExplicitPaths || rawChecked.length === 0) {
              unresolvedLspErrors.clear();
            } else {
              unresolvedLspErrors.delete("(lsp_validate)");
              for (const checkedFile of rawChecked) {
                const normChecked = normalizeTrackPath(checkedFile) || checkedFile;
                for (const [key, entry] of Array.from(unresolvedLspErrors.entries())) {
                  if (pathsMatch(entry.file, normChecked) || pathsMatch(key, normChecked)) {
                    unresolvedLspErrors.delete(key);
                  }
                }
              }
            }
            maxEvidenceTier = maxTier(maxEvidenceTier, "L1_STATIC");
          }
        }
        // Typed HEAD-equivalence proof emitted by world-engine on genuine World.treeHash === HEAD runs
        const typedHeadEq = extractTypedHeadEquivalence(event);
        if (typedHeadEq) {
          clearUntouchedHeadEquivalentFailures(typedHeadEq);
        }
        if (!subCallLspFailed && isPassingVerificationCodemode(event)) {
          const isEgo = EGO_BROWSER_CODE_RE.test(code);
          if (isEgo && hasNonEmptyPageErrors(text, event)) {
            // Real browser pageErrors present -> do NOT advance verified seq or L3!
            return { seq, retracted: retractedNow };
          }
          lastVerifiedSeq = seq;
          const subCallVerifyOk =
            asRecord(event.details)?.subCallVerifyOk === true
            || asRecord(event.structuredContent)?.subCallVerifyOk === true;
          if (isEgo || PLAYWRIGHT_CMD_RE.test(code)) {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L3_LIVE_PROVEN");
          } else if (
            /\bprobe\s*\.\s*test\s*\([\s\S]*?\bbaseDiff\s*:\s*true\b/i.test(code)
            && !MOCK_TEST_CONTENT_RE.test(code)
          ) {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L3_LIVE_PROVEN");
          } else if (
            /\b(?:subprocess\.(?:run|check_output|check_call|Popen)|execFileSync|spawnSync|execSync)\s*\(/.test(code)
            && !MOCK_TEST_CONTENT_RE.test(code)
          ) {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L3_LIVE_PROVEN");
          } else if (
            /\b(?:probe\s*(?:\(|\.(?:test|diff|xray|runAll|runSaved)\s*\()|verify\s*\.\s*(?:test|mutants)\s*\(|tx\s*\.\s*fork\s*\([\s\S]*?\{[\s\S]*?\btest\b\s*(?::|[,}])|(?:import|from)\s+(?:unittest|pytest)\b|(?:unittest|pytest)\.(?:main|TestCase|TestLoader|TextTestRunner)\b|node:(?:test|assert))/i.test(code)
          ) {
            maxEvidenceTier = maxTier(
              maxEvidenceTier,
              MOCK_TEST_CONTENT_RE.test(code) ? "L2_PROXY_OR_MOCK" : "L2_IN_REPO_TEST",
            );
          } else if (STATIC_ONLY_CMD_RE.test(code) && !/\b(?:probe|verify\.test|test|vitest|jest|mocha|pytest|unittest)\b/i.test(code)) {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L1_STATIC");
          } else if (LIVE_E2E_TEST_CMD_RE.test(code)) {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L3_LIVE_PROVEN");
          } else if (subCallVerifyOk) {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L2_IN_REPO_TEST");
          } else {
            maxEvidenceTier = maxTier(maxEvidenceTier, "L2_PROXY_OR_MOCK");
          }
        }
        return { seq, retracted: retractedNow };
      }

      return { seq, retracted: retractedNow };
    },

    evaluateAssistantTurn(opts: {
      assistantMessage?: AssistantMessageLike;
      isCompacting?: boolean;
      aborted?: boolean;
      sessionId?: string;
      cwd?: string;
    }): CompletionGateEvaluation {
      const unverifiedFiles = getUnverifiedFiles();
      const unresolvedTests = getUnresolvedFailedTestFiles();
      const unresolvedLsp = getUnresolvedLspErrorFiles();
      const unresolvedFlakySuites = getUnresolvedFlakySuites();
      const uncoveredBroadSuites = getUncoveredBroadSuites();
      const retractedBeliefs = getRetractedBeliefs().map((b) => ({ ...b, files: [...b.files] }));
      const base = {
        evidenceTier: maxEvidenceTier,
        lastMutationSeq,
        lastVerifiedSeq,
        unverifiedFiles,
        unresolvedFailedTestFiles: unresolvedTests,
        unresolvedLspErrorFiles: unresolvedLsp,
        unresolvedFlakySuites,
        unresolvedBroadSuites: getAllUnresolvedBroadSuites(),
        retractedBeliefs,
      };
      if (opts.isCompacting) {
        return { ...base, shouldNudge: false, reason: "compacting" };
      }
      const msg = opts.assistantMessage;
      if (!msg || (msg.role && msg.role !== "assistant")) {
        return { ...base, shouldNudge: false, reason: "no-assistant-message" };
      }
      if (opts.aborted || msg.stopReason === "aborted" || msg.stopReason === "error") {
        return { ...base, shouldNudge: false, reason: "aborted" };
      }
      if (nudgedThisTurn) {
        return { ...base, shouldNudge: false, reason: "already-nudged-this-turn" };
      }

      const text = extractAssistantText(msg);
      const stripped = stripFencedCodeBlocks(text);

      // 0. Unpromoted @lab Settle Guard: edits exist in cwd: "@lab" while the real checkout has 0 edits.
      const uncommittedPatchFiles = Array.from(uncommittedVirtualPatchFiles.values()).sort();
      const gitClean =
        uncommittedPatchFiles.length > 0 || labMutatedFiles.size > 0
          ? isGitWorktreeClean(opts.cwd)
          : undefined;
      if (
        uncommittedPatchFiles.length > 0
        && (realWorkspaceMutationCount === 0 || lastVirtualPatchSeq > lastRealDiskMutationSeq || gitClean === true)
      ) {
        const patchClaim = detectLabCompletionClaim(text);
        if (patchClaim.matched) {
          const preview = uncommittedPatchFiles.length <= 6
            ? uncommittedPatchFiles.join(", ")
            : `${uncommittedPatchFiles.slice(0, 6).join(", ")}, +${uncommittedPatchFiles.length - 6} more`;
          return {
            ...base,
            shouldNudge: true,
            reason: "virtual-patch-uncommitted",
            matchedClaim: patchClaim.snippet,
            uncommittedPatchFiles,
            nudgeMessage: [
              `${PATCH_UNCOMMITTED_TAG} Uncommitted virtual Patch changes (${preview}) have not been committed to workspace disk yet.`,
              `Call \`await p.commit()\` (or promote \`@lab\`) and verify workspace \`git status\` before closing.`,
            ].join("\n"),
          };
        }
      }
      const liveLab = getUnpromotedLabWorkspaceFiles({ sessionId: opts.sessionId, baseCwd: opts.cwd });
      const unpromotedLabFiles = liveLab.active
        ? liveLab.files
        : Array.from(labMutatedFiles.values()).sort();
      if (unpromotedLabFiles.length > 0 && realWorkspaceMutationCount === 0 && gitClean !== false) {
        const labClaim = detectLabCompletionClaim(text);
        if (labClaim.matched) {
          const preview = unpromotedLabFiles.length <= 6
            ? unpromotedLabFiles.join(", ")
            : `${unpromotedLabFiles.slice(0, 6).join(", ")}, +${unpromotedLabFiles.length - 6} more`;
          return {
            ...base,
            shouldNudge: true,
            reason: "lab-unpromoted",
            matchedClaim: labClaim.snippet,
            unpromotedLabFiles,
            nudgeMessage: `${LAB_UNPROMOTED_TAG} Changes exist in cwd: "@lab" (${preview}) while the real workspace is untouched — run lab.promote() (or edit the real workspace) before finishing.`,
          };
        }
      }

      const activeSeamBeliefs = getActiveSeamBeliefs();
      const hasUnverifiedMutation = lastMutationSeq > 0 && lastMutationSeq > lastVerifiedSeq;
      const hasUnresolvedSeamAfterMutation = lastMutationSeq > 0 && activeSeamBeliefs.length > 0;
      const hasUnresolvedFailedTests = unresolvedTests.length > 0;
      const hasUnresolvedLspErrors = unresolvedLsp.length > 0;
      const hasUnresolvedFlakySuites = unresolvedFlakySuites.length > 0;
      const hasUncoveredBroadSuites = uncoveredBroadSuites.length > 0;
      const hasGateDebt =
        hasUnverifiedMutation
        || hasUnresolvedFailedTests
        || hasUnresolvedLspErrors
        || hasUnresolvedFlakySuites
        || hasUncoveredBroadSuites
        || hasUnresolvedSeamAfterMutation;

      // 1. L1/L2 -> L3 Proof Calibration MUST run BEFORE handoff-mode early returns:
      // verified at static/proxy/mock/unit only, yet assistant claims live/browser/E2E!
      if (
        !hasUnverifiedMutation
        && lastMutationSeq > 0
        && (
          maxEvidenceTier === "L1_STATIC"
          || maxEvidenceTier === "L2_PROXY_OR_MOCK"
          || maxEvidenceTier === "L2_IN_REPO_TEST"
        )
      ) {
        const liveClaim = detectLiveEndToEndClaim(text);
        if (liveClaim.matched) {
          const tierLabel = maxEvidenceTier === "L1_STATIC"
            ? "L1 (static type/lint check only, runtime/DOM/real binary unverified)"
            : maxEvidenceTier === "L2_IN_REPO_TEST"
              ? "L2 (in-repo test suite only, real /tmp binary / DOM / live execution unverified)"
              : "L2 (HTTP/mocked/unit check only, DOM/real binary unverified)";
          const tierShort = maxEvidenceTier === "L1_STATIC" ? "L1" : "L2";
          return {
            ...base,
            shouldNudge: true,
            reason: "proof-calibration",
            matchedClaim: liveClaim.snippet,
            nudgeMessage:
              `${COMPLETION_CLAIM_GATE_TAG} [PROOF CALIBRATION: current evidence is ${tierLabel} — either run an L3 live check or state the ${tierShort} boundary honestly]\n- Claimed: "${liveClaim.snippet}"`,
          };
        }
      }

      const unverifiedClaim = hasGateDebt
        ? detectUnverifiedCompletionClaim(text)
        : { matched: false };

      // 2. Honest Bounded Handoff Modes: NEVER nag explicit decision forks, ceiling escalations,
      // or labeled assumptions — EXCEPT when the assistant simultaneously makes an unverified
      // execution/pass claim while gate debt remains (unverified mutation, unresolved failing test,
      // or unresolved seam alert)!
      if (FORK_HANDOFF_RE.test(stripped) && (!hasGateDebt || !unverifiedClaim.matched)) {
        return {
          ...base,
          shouldNudge: false,
          reason: "fork-ready-for-user",
          handoffMode: "FORK_READY_FOR_USER",
        };
      }
      if (HONEST_CEILING_ESCALATION_RE.test(stripped) && (!hasGateDebt || !unverifiedClaim.matched)) {
        return {
          ...base,
          shouldNudge: false,
          reason: "honest-ceiling-escalation",
          handoffMode: "HONEST_CEILING_ESCALATION",
        };
      }
      if (BOUNDED_ASSUMPTION_RE.test(stripped) && (!hasGateDebt || !unverifiedClaim.matched)) {
        return {
          ...base,
          shouldNudge: false,
          reason: "bounded-assumption-landed",
          handoffMode: "BOUNDED_ASSUMPTION_LANDED",
        };
      }

      if (hasUnresolvedLspErrors) {
        const claim = detectUnverifiedCompletionClaim(text);
        if (claim.matched) {
          return {
            ...base,
            shouldNudge: true,
            reason: "unresolved-lsp-errors",
            matchedClaim: claim.snippet,
            nudgeMessage: [
              `${COMPLETION_CLAIM_GATE_TAG} Unresolved LSP/type error(s) remain open from the last \`lsp_validate\` failure (files: ${unresolvedLsp.join(", ")}). Re-run \`lsp_validate\` cleanly before claiming types are clean.`,
              `- Claimed: "${claim.snippet}"`,
            ].join("\n"),
          };
        }
        if (!hasUnverifiedMutation && !hasUnresolvedFailedTests && !hasUnresolvedFlakySuites && !hasUncoveredBroadSuites && !hasUnresolvedSeamAfterMutation) {
          return { ...base, shouldNudge: false, reason: "no-completion-claim" };
        }
      }

      if (hasUnresolvedFlakySuites || hasUnresolvedFailedTests || hasUncoveredBroadSuites) {
        const claim = detectUnverifiedCompletionClaim(text);
        if (claim.matched) {
          const hasDroppedByOmission = Array.from(unresolvedFailedTestFiles.values()).some((e) => e.droppedByOmission);
          const warningLines: string[] = [];
          if (hasUnresolvedFailedTests && (hasDroppedByOmission || !hasUnresolvedFlakySuites)) {
            warningLines.push(`${COMPLETION_CLAIM_GATE_TAG} ${formatUnresolvedFailedTestsWarning(unresolvedTests)}`);
          }
          for (const flaky of unresolvedFlakySuites) {
            warningLines.push(`${COMPLETION_CLAIM_GATE_TAG} ${formatUnresolvedFlakySuiteWarning(flaky)}`);
          }
          for (const uncovered of uncoveredBroadSuites) {
            if (!hasUnresolvedFailedTests || uncovered.files.length === 0) {
              warningLines.push(`${COMPLETION_CLAIM_GATE_TAG} ${formatUnresolvedBroadSuiteWarning(uncovered)}`);
            }
          }
          return {
            ...base,
            shouldNudge: true,
            reason:
              (hasUnresolvedFailedTests && (hasDroppedByOmission || !hasUnresolvedFlakySuites))
              || (!hasUnresolvedFlakySuites && hasUncoveredBroadSuites)
              ? "unresolved-failing-test"
              : "unresolved-flaky-suite",
            matchedClaim: claim.snippet,
            nudgeMessage: [
              ...warningLines,
              `- Claimed: "${claim.snippet}"`,
            ].join("\n"),
          };
        }
        if (!hasUnverifiedMutation && !hasUnresolvedSeamAfterMutation) {
          return { ...base, shouldNudge: false, reason: "no-completion-claim" };
        }
      }

      if (!hasUnverifiedMutation && !hasUnresolvedSeamAfterMutation) {
        return {
          ...base,
          shouldNudge: false,
          reason: "no-unverified-mutation",
          ...(lastMutationSeq > 0 && lastVerifiedSeq >= lastMutationSeq
            ? { handoffMode: "VERIFIED_CLOSED" as const }
            : {}),
        };
      }

      const claim = detectUnverifiedCompletionClaim(text);
      if (!claim.matched) {
        return { ...base, shouldNudge: false, reason: "no-completion-claim" };
      }

      const fileList = unverifiedFiles.length > 0
        ? unverifiedFiles.join(", ")
        : Array.from(mutatedFiles.values()).map((m) => m.path).join(", ") || "(mutated file)";
      const lines = [
        hasUnverifiedMutation
          ? `${COMPLETION_CLAIM_GATE_TAG} Unverified completion claim detected: mutations landed after the last verified check (lastMutationSeq=#${lastMutationSeq} > lastVerifiedSeq=#${lastVerifiedSeq}).`
          : `${COMPLETION_CLAIM_GATE_TAG} Unresolved seam alert detected: \`diff({ view: "seams" })\` flagged unresolved structural issue(s) after mutations.`,
        `- Claimed: "${claim.snippet}"`,
        `- ${hasUnverifiedMutation ? "Unverified mutated files" : "Mutated files"}: ${fileList}`,
      ];
      if (retractedBeliefs.length > 0) {
        const retractedSummary = retractedBeliefs
          .slice(0, 4)
          .map((b) => {
            const tag =
              b.status === "seam_alert"
                ? "UNRESOLVED SEAM"
                : b.status === "unproven_negative"
                  ? "UNPROVEN NEGATIVE"
                  : "RETRACTED";
            const target = b.retractedByPath ?? b.files[0] ?? b.toolName;
            return `[${tag}: "${b.expectExpr}" on ${target} (${b.retractedReason ?? "invalidated"})]`;
          })
          .join("; ");
        lines.push(`- JTMS belief debt: ${retractedSummary}`);
      }
      lines.push(
        hasUnresolvedSeamAfterMutation && !hasUnverifiedMutation
          ? "Resolve the flagged seam alert(s) and re-run `diff({ view: \"seams\" })` before claiming completion — or state explicitly why the alert is expected."
          : "Run the relevant test/verification command (or `probe.test()` / `probe()` / `probe.diff()`) before claiming tests pass or the bug is fixed — or state explicitly what remains untested.",
      );
      return {
        ...base,
        shouldNudge: true,
        reason: "unverified-completion-claim",
        matchedClaim: claim.snippet,
        nudgeMessage: lines.join("\n"),
      };
    },

    markNudged() {
      nudgedThisTurn = true;
    },

    getStateSnapshot() {
      const unverifiedFiles: string[] = [];
      if (lastMutationSeq > 0 && lastVerifiedSeq < lastMutationSeq) {
        for (const entry of mutatedFiles.values()) {
          if (entry.seq > lastVerifiedSeq) unverifiedFiles.push(entry.path);
        }
      }
      return {
        lastMutationSeq,
        lastVerifiedSeq,
        unverifiedFiles,
        unresolvedFailedTestFiles: getUnresolvedFailedTestFiles(),
        unresolvedLspErrorFiles: getUnresolvedLspErrorFiles(),
      };
    },
  };
}
