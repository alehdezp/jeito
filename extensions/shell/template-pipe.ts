// Carrier-safe {{@<ns>:<selector>}} piping & @ping subagent delivery helpers.
// Zero JSX/Helm/Actions collision: only closed namespace tokens `{{@<ns>:<selector>}}` expand.
// Single-hop only (expanded bytes are NEVER re-scanned), secret-tombstone refusing, and RCE-immune.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import ts from "typescript";
import {
  type EvidenceStore,
  type FrameMeta,
  type HostReceipt,
  formatEvidenceSize,
  hasExplicitSelfEvalOrDoubts,
  isTelemetryUnavailableReceipt,
  neutralizeFrameTags,
  slugifyAgentName,
} from "./codemode-evidence.ts";
import { isDotGitInternalPath, isSecretWorkspacePath, isSensitiveSystemPath, redactSecretsText } from "./secret-redactor.ts";
import { posixQuote } from "./sh-template.ts";

export const ALLOWED_PIPE_NAMESPACES = new Set([
  "sa",
  "cm",
  "sh",
  "draft",
  "file",
  "diff",
  "prompt",
  "last",
  "tool",
  "web",
  "ev",
]);

export const PIPE_TOKEN_RE = /(?<!\\)\{\{@([a-z]+):([^}\r\n]+)\}\}/g;
const ESCAPED_PIPE_TOKEN_RE = /\\(\{\{@[a-z]+:)/g;

export const MAX_PIPE_TOKEN_BYTES = 64 * 1024;
export const MAX_PIPE_CALL_BYTES = 192 * 1024;

export interface PipeExpandOptions {
  cwd?: string;
  maxTokenBytes?: number;
  maxCallBytes?: number;
  /** When true (restricted read-only subagent), confine `{{@file:...}}` to `cwd`. */
  restricted?: boolean;
  /** Optional fallback cell lookup when resolving `cm:` / `sh:` `.in` before FrameStore records it. */
  lookupCellInput?: (ns: "cm" | "sh", id: string) => string | undefined;
}

export interface ResolvedPipeToken {
  ns: string;
  selector: string;
  id: string;
  trust: string;
  sha256: string;
  text: string;
  explicitRaw: boolean;
  isDraft: boolean;
}

function clipUtf8WithMarker(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n…[clipped; slice :A..B]";
  const budget = Math.max(64, maxBytes - Buffer.byteLength(marker, "utf8"));
  let end = Math.min(text.length, budget);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > budget) {
    end = Math.floor(end * 0.9);
  }
  return `${text.slice(0, end)}${marker}`;
}

function unescapePipeTokens(text: string): string {
  return text.replace(ESCAPED_PIPE_TOKEN_RE, "$1");
}

function sliceLineRange(text: string, start: number, end: number): string {
  const lines = text.split(/\r?\n/);
  const s = Math.max(1, start);
  const e = Math.min(lines.length, Math.max(s, end));
  if (s > lines.length) return "";
  return lines.slice(s - 1, e).join("\n");
}

function getDottedField(obj: unknown, pathStr: string): unknown {
  const parts = pathStr.split(".").filter(Boolean);
  let cur: any = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function extractSymbolFromFile(filePath: string, rawText: string, symbolName: string): string | undefined {
  const lines = rawText.split(/\r?\n/);
  const ext = filePath.toLowerCase();
  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(ext)) {
    try {
      const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(filePath, rawText, ts.ScriptTarget.Latest, true, kind);
      let found: { start: number; end: number } | undefined;
      const visit = (node: ts.Node) => {
        if (found) return;
        let name: string | undefined;
        if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name) {
          name = node.name.text;
        } else if (ts.isVariableStatement(node)) {
          for (const decl of node.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
              name = symbolName;
              break;
            }
          }
        }
        if (name === symbolName) {
          const s = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          const e = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
          found = { start: s, end: e };
          return;
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      if (found) return sliceLineRange(rawText, found.start, found.end);
    } catch {}
  }
  // Fallback line-based match (Python `def`/`class`, generic)
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(`^(?:export\\s+)?(?:async\\s+)?(?:function|class|def|const|let|var)\\s+${escaped}\\b`);
  const startIdx = lines.findIndex((l) => declRe.test(l.trimStart()));
  if (startIdx < 0) return undefined;
  return lines.slice(startIdx, Math.min(lines.length, startIdx + 80)).join("\n");
}

function expandHomePrefix(raw: string): string {
  const t = raw.trim();
  if (t === "~") return homedir();
  if (t.startsWith("~/") || t.startsWith("~\\")) return join(homedir(), t.slice(2));
  if (t.startsWith("$HOME/") || t.startsWith("$HOME\\")) return join(homedir(), t.slice(6));
  if (t.startsWith("${HOME}/") || t.startsWith("${HOME}\\")) return join(homedir(), t.slice(8));
  return t;
}

function resolveContainedWorkspaceFile(rawPath: string, cwd: string, restricted = false): string {
  const clean = rawPath.trim();
  if (!clean || clean.includes("\0")) {
    throw new Error(`Invalid file path in {{@file:...}}: ${JSON.stringify(rawPath)}`);
  }
  if (isSecretWorkspacePath(clean) || isDotGitInternalPath(clean)) {
    throw new Error(`Refused secret workspace path in {{@file:${rawPath}}}`);
  }
  if (isSensitiveSystemPath(clean)) {
    throw new Error(`Refused sensitive system path in {{@file:${rawPath}}}`);
  }
  const baseReal = existsSync(cwd) ? realpathSync(cwd) : resolve(cwd);
  const expanded = expandHomePrefix(clean);
  const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(baseReal, expanded);
  if (isSecretWorkspacePath(candidate) || isDotGitInternalPath(candidate)) {
    throw new Error(`Refused secret workspace path in {{@file:${rawPath}}}`);
  }
  if (isSensitiveSystemPath(candidate)) {
    throw new Error(`Refused sensitive system path in {{@file:${rawPath}}}`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`File not found in {{@file:${rawPath}}}`);
  }
  const realTarget = realpathSync(candidate);
  if (isSecretWorkspacePath(realTarget) || isDotGitInternalPath(realTarget)) {
    throw new Error(`Refused secret workspace path in {{@file:${rawPath}}}`);
  }
  if (isSensitiveSystemPath(realTarget)) {
    throw new Error(`Refused sensitive system path in {{@file:${rawPath}}}`);
  }
  if (restricted) {
    const basePrefix = baseReal.endsWith(sep) ? baseReal : `${baseReal}${sep}`;
    if (realTarget !== baseReal && !realTarget.startsWith(basePrefix)) {
      throw new Error(`Refused path outside workspace in {{@file:${rawPath}}}`);
    }
  }
  if (!statSync(realTarget).isFile()) {
    throw new Error(`Not a regular file in {{@file:${rawPath}}}`);
  }
  return realTarget;
}

function resolveFileToken(selector: string, cwd: string, restricted = false): { id: string; text: string; explicitRaw: boolean } {
  let rest = selector.trim();
  let explicitRaw = false;
  if (rest.endsWith(":raw")) {
    explicitRaw = true;
    rest = rest.slice(0, -4);
  }
  let lineRange: { start: number; end: number } | undefined;
  let symbolName: string | undefined;

  const symIdx = rest.indexOf("::");
  if (symIdx > 0) {
    symbolName = rest.slice(symIdx + 2).trim();
    rest = rest.slice(0, symIdx);
  } else {
    const rangeM = /:L?(\d+)(?:\.\.|-)L?(\d+)$/i.exec(rest);
    if (rangeM && rangeM.index > 0) {
      lineRange = { start: Number(rangeM[1]), end: Number(rangeM[2]) };
      rest = rest.slice(0, rangeM.index);
    }
  }

  const realTarget = resolveContainedWorkspaceFile(rest, cwd, restricted);
  const rawContent = readFileSync(realTarget, "utf8");
  let body = rawContent;
  if (symbolName) {
    const extracted = extractSymbolFromFile(realTarget, rawContent, symbolName);
    if (extracted === undefined) {
      throw new Error(`Symbol '${symbolName}' not found in {{@file:${selector}}}`);
    }
    body = extracted;
  } else if (lineRange) {
    body = sliceLineRange(rawContent, lineRange.start, lineRange.end);
  }
  return { id: `file:${selector}`, text: redactSecretsText(body), explicitRaw };
}

function resolveDiffToken(selector: string, cwd: string): { id: string; text: string; explicitRaw: boolean } {
  let spec = selector.trim();
  let explicitRaw = false;
  if (spec.endsWith(":raw")) {
    explicitRaw = true;
    spec = spec.slice(0, -4);
  }
  if (!spec || spec.startsWith("-") || !/^[A-Za-z0-9_./~^:@-]+$/.test(spec)) {
    throw new Error(`Invalid diff selector in {{@diff:${selector}}}`);
  }
  const args = spec === "staged"
    ? ["diff", "--cached"]
    : spec === "uncommitted"
      ? ["diff"]
      : ["diff", spec];
  const out = execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { id: `diff:${spec}`, text: redactSecretsText(out), explicitRaw };
}

function formatCompactReceipt(receipt: HostReceipt, meta: FrameMeta): string {
  const parts: string[] = [];
  const telemetryUnavailable = isTelemetryUnavailableReceipt(receipt);
  if (receipt.headBefore && receipt.headAfter && receipt.headBefore !== receipt.headAfter) {
    parts.push(`${receipt.headBefore}→${receipt.headAfter}`);
  } else if (receipt.headAfter) {
    parts.push(receipt.headAfter);
  }
  if (receipt.worktreeBranch) {
    const wtState = receipt.worktreeDirty ? "dirty" : "clean";
    const ahead = typeof receipt.worktreeCommitsAhead === "number" && receipt.worktreeCommitsAhead > 0
      ? `+${receipt.worktreeCommitsAhead} commit${receipt.worktreeCommitsAhead === 1 ? "" : "s"}, `
      : "";
    parts.push(`wt: ${receipt.worktreeBranch} (${ahead}${wtState})`);
  }
  if (telemetryUnavailable) {
    parts.push(`done | telemetry=unavailable${receipt.note ? ` (${receipt.note})` : ""}`);
  } else if (receipt.mutatedFiles.length > 0) {
    parts.push(`${receipt.mutatedFiles.length} file${receipt.mutatedFiles.length === 1 ? "" : "s"} mutated`);
  } else {
    parts.push("0 edits");
  }
  const t = receipt.testsObserved;
  if (t.passed > 0 || t.failed > 0) {
    parts.push(`tests: ${t.passed} passed, ${t.failed} failed`);
  }
  if (receipt.claimMismatch) {
    parts.push(`⚠ ${receipt.claimMismatch}`);
  }
  if (parts.length === 0 && receipt.note) parts.push(receipt.note);
  return `[Host receipt (${meta.canonicalId}): ${parts.join(" · ")}]`;
}

/** Resolve one `{{@<ns>:<selector>}}` token against FrameStore / workspace. Throws on secret tombstones or unsafe paths. */
export function resolvePipeToken(
  ns: string,
  rawSelector: string,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): ResolvedPipeToken {
  const cwd = opts.cwd || process.cwd();
  const maxTokenBytes = opts.maxTokenBytes ?? MAX_PIPE_TOKEN_BYTES;

  if (ns === "file") {
    const r = resolveFileToken(rawSelector, cwd, opts.restricted === true);
    const text = clipUtf8WithMarker(r.text, maxTokenBytes);
    const sha = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
    return { ns, selector: rawSelector, id: r.id, trust: "workspace", sha256: sha, text, explicitRaw: r.explicitRaw, isDraft: false };
  }

  if (ns === "diff") {
    const r = resolveDiffToken(rawSelector, cwd);
    const text = clipUtf8WithMarker(r.text, maxTokenBytes);
    const sha = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
    return { ns, selector: rawSelector, id: r.id, trust: "workspace", sha256: sha, text, explicitRaw: r.explicitRaw, isDraft: false };
  }

  let selector = rawSelector.trim();
  let explicitRaw = false;
  if (selector.endsWith(":raw")) {
    explicitRaw = true;
    selector = selector.slice(0, -4);
  }

  // Extract optional trailing `:A..B` line slice
  let lineRange: { start: number; end: number } | undefined;
  const rangeM = /:L?(\d+)(?:\.\.|-)L?(\d+)$/i.exec(selector);
  if (rangeM && rangeM.index > 0) {
    lineRange = { start: Number(rangeM[1]), end: Number(rangeM[2]) };
    selector = selector.slice(0, rangeM.index);
  }

  // Handle `draft:` namespace (`draft:last`, `draft:last.task`, `draft:call_1.arguments.prompt`)
  if (ns === "draft") {
    const dotIdx = selector.indexOf(".");
    const baseId = dotIdx > 0 ? selector.slice(0, dotIdx) : selector;
    const fieldPath = dotIdx > 0 ? selector.slice(dotIdx + 1) : undefined;
    const handle = `draft:${baseId}`;
    const struct = store.getFrameStructured(handle);
    if (!struct.ok) {
      throw new Error(`Cannot resolve {{@draft:${rawSelector}}}: ${struct.error}`);
    }
    let val: unknown = struct.value;
    if (fieldPath) {
      val = getDottedField(val, fieldPath);
      if (val === undefined) {
        throw new Error(`Field '${fieldPath}' not found in {{@draft:${rawSelector}}}`);
      }
    }
    let text = typeof val === "string" ? val : JSON.stringify(val, null, 2);
    if (lineRange) text = sliceLineRange(text, lineRange.start, lineRange.end);
    text = clipUtf8WithMarker(redactSecretsText(text), maxTokenBytes);
    const sha = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
    return { ns, selector: rawSelector, id: struct.id, trust: "user", sha256: sha, text, explicitRaw: true, isDraft: true };
  }

  // Handle `ev:` namespace (`ev:ev_a1b2` or `ev:ev_a1b2:sectionKey`)
  if (ns === "ev") {
    const evHandle = selector.startsWith("ev_") ? selector : `ev_${selector}`;
    const fullSel = lineRange ? `${evHandle}:${lineRange.start}..${lineRange.end}` : evHandle;
    const raw = store.resolveRawText(fullSel);
    const text = clipUtf8WithMarker(raw.text, maxTokenBytes);
    return {
      ns,
      selector: rawSelector,
      id: raw.id,
      trust: raw.meta.trust,
      sha256: raw.meta.sha256 || createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12),
      text,
      explicitRaw,
      isDraft: false,
    };
  }

  // Detect `.in`, `.out`, `.json(.path)?`, `.receipt` sub-selectors on frame handles
  let subMode: "out" | "in" | "json" | "receipt" = "out";
  let jsonSubPath: string | undefined;
  let basePart = selector;
  if (basePart.endsWith(".in")) {
    subMode = "in";
    basePart = basePart.slice(0, -3);
  } else if (basePart.endsWith(".out")) {
    subMode = "out";
    basePart = basePart.slice(0, -4);
  } else if (basePart.endsWith(".receipt")) {
    subMode = "receipt";
    basePart = basePart.slice(0, -8);
  } else {
    const jsonM = /^([^.]+(?:#\d+)?)\.json(?:\.(.+))?$/.exec(basePart);
    if (jsonM) {
      subMode = "json";
      basePart = jsonM[1]!;
      jsonSubPath = jsonM[2];
    }
  }

  // Normalize `cm:cm-3` -> `cm:3`, `sh:sh-2` -> `sh:2`
  if (ns === "cm" && basePart.startsWith("cm-")) basePart = basePart.slice(3);
  if (ns === "sh" && basePart.startsWith("sh-")) basePart = basePart.slice(3);

  const frameHandle = `${ns}:${basePart}`;
  const meta = store.resolve(frameHandle);
  if (meta?.storage === "tombstone") {
    throw new Error(`Refused to pipe secret tombstone frame: ${meta.canonicalId}`);
  }

  if (subMode === "in") {
    const inp = store.getFrameInput(frameHandle);
    let text: string;
    let id = meta?.canonicalId ?? frameHandle;
    let trust = meta?.trust ?? "tool";
    if (inp.ok) {
      text = inp.text;
      id = inp.id;
      trust = inp.meta.trust;
    } else if ((ns === "cm" || ns === "sh") && opts.lookupCellInput) {
      const fallback = opts.lookupCellInput(ns, basePart);
      if (typeof fallback !== "string") throw new Error(inp.error);
      text = redactSecretsText(fallback);
    } else {
      throw new Error(inp.error);
    }
    if (lineRange) text = sliceLineRange(text, lineRange.start, lineRange.end);
    text = clipUtf8WithMarker(text, maxTokenBytes);
    const sha = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
    return { ns, selector: rawSelector, id: `${id}.in`, trust, sha256: sha, text, explicitRaw, isDraft: false };
  }

  if (subMode === "receipt") {
    if (!meta) throw new Error(`Unknown frame handle: ${frameHandle}`);
    if (!meta.receipt) throw new Error(`Frame ${meta.canonicalId} has no host receipt`);
    const text = formatCompactReceipt(meta.receipt, meta);
    const sha = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
    return { ns, selector: rawSelector, id: `${meta.canonicalId}.receipt`, trust: "host", sha256: sha, text, explicitRaw, isDraft: false };
  }

  if (subMode === "json") {
    const struct = store.getFrameStructured(frameHandle);
    if (!struct.ok) throw new Error(struct.error);
    let val = struct.value;
    if (jsonSubPath) {
      val = getDottedField(val, jsonSubPath);
      if (val === undefined) throw new Error(`Field '${jsonSubPath}' not found in ${struct.id}.json`);
    }
    let text = typeof val === "string" ? val : JSON.stringify(val, null, 2);
    if (lineRange) text = sliceLineRange(text, lineRange.start, lineRange.end);
    text = clipUtf8WithMarker(redactSecretsText(text), maxTokenBytes);
    const sha = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
    return { ns, selector: rawSelector, id: `${struct.id}.json`, trust: struct.meta.trust, sha256: sha, text, explicitRaw, isDraft: false };
  }

  // Default `.out` text payload
  const fullSel = lineRange ? `${frameHandle}:${lineRange.start}..${lineRange.end}` : frameHandle;
  const raw = store.resolveRawText(fullSel);
  const text = clipUtf8WithMarker(raw.text, maxTokenBytes);
  return {
    ns,
    selector: rawSelector,
    id: raw.id,
    trust: raw.meta.trust,
    sha256: raw.meta.sha256 || createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12),
    text,
    explicitRaw,
    isDraft: false,
  };
}

function expandSingleHop(
  input: string,
  store: EvidenceStore,
  opts: PipeExpandOptions,
  render: (tok: ResolvedPipeToken) => string,
): { expanded: boolean; text: string; tokens: ResolvedPipeToken[] } {
  if (typeof input !== "string" || !input.includes("{{@")) {
    return { expanded: false, text: typeof input === "string" ? unescapePipeTokens(input) : input, tokens: [] };
  }
  const maxCallBytes = opts.maxCallBytes ?? MAX_PIPE_CALL_BYTES;
  const re = new RegExp(PIPE_TOKEN_RE.source, "g");
  let lastIndex = 0;
  let out = "";
  let expandedAny = false;
  let totalInsertedBytes = 0;
  const resolvedTokens: ResolvedPipeToken[] = [];

  for (const match of input.matchAll(re)) {
    const idx = match.index ?? 0;
    const ns = match[1]!;
    const sel = match[2]!;
    if (!ALLOWED_PIPE_NAMESPACES.has(ns)) {
      // Leave unrecognized namespaces untouched (zero false-positive failures on foreign templates)
      continue;
    }
    if (/[<>]/.test(sel) || /(?:^|:)\.\.\.(?:$|:)/.test(sel)) {
      // Leave documentation placeholder examples (angle-bracket or ellipsis selectors) untouched
      continue;
    }
    out += unescapePipeTokens(input.slice(lastIndex, idx));
    lastIndex = idx + match[0].length;
    const remaining = Math.max(256, maxCallBytes - totalInsertedBytes);
    const resolved = resolvePipeToken(ns, sel, store, {
      ...opts,
      maxTokenBytes: Math.min(opts.maxTokenBytes ?? MAX_PIPE_TOKEN_BYTES, remaining),
    });
    const rendered = render(resolved);
    totalInsertedBytes += Buffer.byteLength(rendered, "utf8");
    out += rendered;
    resolvedTokens.push(resolved);
    expandedAny = true;
  }
  if (!expandedAny) {
    return { expanded: false, text: unescapePipeTokens(input), tokens: [] };
  }
  out += unescapePipeTokens(input.slice(lastIndex));
  return { expanded: true, text: out, tokens: resolvedTokens };
}

/** Expand `{{@<ns>:<selector>}}` for delegation sinks (`subagent`, `delegate_task`, etc.). */
export function expandDelegationText(
  text: string,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): { expanded: boolean; text: string; tokens: ResolvedPipeToken[] } {
  return expandSingleHop(text, store, opts, (tok) => {
    if (tok.explicitRaw || tok.isDraft) {
      return tok.text;
    }
    const safeBody = neutralizeFrameTags(tok.text);
    return `<referenced_frame id="${tok.id}" trust="${tok.trust}" sha256="${tok.sha256}">\n${safeBody}\n</referenced_frame>`;
  });
}

/** Expand `{{@<ns>:<selector>}}` raw for `write.content` (zero XML tags, hard-refuses secret tombstones). */
export function expandFileWriteContent(
  content: string,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): { expanded: boolean; text: string; tokens: ResolvedPipeToken[] } {
  return expandSingleHop(content, store, opts, (tok) => tok.text);
}

const WHOLE_PIPE_TOKEN_RE = /^\{\{@([a-z][a-z0-9_-]*):([^}\r\n]+)\}\}$/;
const WHOLE_DRAFT_TOKEN_LINE_RE = /^\{\{@draft:([^}\r\n]+)\}\}$/;

/**
 * Expand `{{@<ns>:<selector>}}` in an `edit` program:
 * - When the entire `edit` input is a single `{{@<ns>:<selector>}}` token (e.g. `{{@draft:last.input}}`)
 *   or contains a standalone `{{@draft:...}}` line outside diff hunks, expand it raw BEFORE `patch-parser`
 *   validates `[PATH#HASH]` on Line 1.
 * - Inside normal edit programs, expand `{{@<ns>:<selector>}}` strictly inside `+` lines
 *   (NEVER expanding `-` lines, `' '` context lines, headers, or directives).
 */
export function expandEditPlusLines(
  editInput: string,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): { expanded: boolean; text: string; tokens: ResolvedPipeToken[] } {
  if (typeof editInput !== "string" || (!editInput.includes("{{@") && !editInput.includes("\\{{@"))) {
    return { expanded: false, text: editInput, tokens: [] };
  }
  const trimmed = editInput.trim();
  if (WHOLE_PIPE_TOKEN_RE.test(trimmed)) {
    const res = expandSingleHop(trimmed, store, opts, (tok) => tok.text);
    return { expanded: res.expanded, text: res.text, tokens: res.tokens };
  }
  const lines = editInput.split(/\r?\n/);
  let expandedAny = false;
  const allTokens: ResolvedPipeToken[] = [];
  const outLines: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("+")) {
      const trimmedLine = line.trim();
      if (!line.startsWith("-") && !line.startsWith(" ") && WHOLE_DRAFT_TOKEN_LINE_RE.test(trimmedLine)) {
        const res = expandSingleHop(trimmedLine, store, opts, (tok) => tok.text);
        if (res.expanded) {
          expandedAny = true;
          allTokens.push(...res.tokens);
          outLines.push(res.text);
          continue;
        }
      }
      outLines.push(line);
      continue;
    }
    const payload = line.slice(1);
    const res = expandSingleHop(payload, store, opts, (tok) => tok.text);
    if (!res.expanded) {
      outLines.push(`+${res.text}`);
      continue;
    }
    expandedAny = true;
    allTokens.push(...res.tokens);
    // Prefix every line of multi-line expansion with `+` so `edit` stays syntactically valid
    for (const expandedRow of res.text.split(/\r?\n/)) {
      outLines.push(`+${expandedRow}`);
    }
  }
  return { expanded: expandedAny, text: outLines.join("\n"), tokens: allTokens };
}

/** Recursively expand `{{@<ns>:<selector>}}` inside JSON string values of `codemode({ data })` (never raw JS AST). */
export function expandCodemodeData(
  data: unknown,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): { expanded: boolean; data: unknown; tokens: ResolvedPipeToken[] } {
  const allTokens: ResolvedPipeToken[] = [];
  let expandedAny = false;
  const walk = (val: unknown, depth: number): unknown => {
    if (depth > 16 || val === null || val === undefined) return val;
    if (typeof val === "string") {
      if (!val.includes("{{@")) return unescapePipeTokens(val);
      const res = expandSingleHop(val, store, opts, (tok) => tok.text);
      if (res.expanded) {
        expandedAny = true;
        allTokens.push(...res.tokens);
      }
      return res.text;
    }
    if (Array.isArray(val)) {
      return val.map((item) => walk(item, depth + 1));
    }
    if (typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = walk(v, depth + 1);
      }
      return out;
    }
    return val;
  };
  const next = walk(data, 0);
  return { expanded: expandedAny, data: next, tokens: allTokens };
}

/**
 * Universal single-hop raw expansion of `{{@<ns>:<selector>}}` across structured string fields
 * of any tool call (excluding top-level keys already handled by specialized carriers).
 */
export function expandToolArgsTokens(
  argsObj: unknown,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
  skipTopKeys?: ReadonlySet<string>,
): { expanded: boolean; data: unknown; tokens: ResolvedPipeToken[] } {
  const allTokens: ResolvedPipeToken[] = [];
  let expandedAny = false;
  const walk = (val: unknown, depth: number): unknown => {
    if (depth > 16 || val === null || val === undefined) return val;
    if (typeof val === "string") {
      if (!val.includes("{{@")) return val;
      const res = expandSingleHop(val, store, opts, (tok) => tok.text);
      if (res.expanded) {
        expandedAny = true;
        allTokens.push(...res.tokens);
      }
      return res.text;
    }
    if (Array.isArray(val)) {
      return val.map((item) => walk(item, depth + 1));
    }
    if (typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        if (depth === 0 && skipTopKeys?.has(k)) {
          out[k] = v;
          continue;
        }
        out[k] = walk(v, depth + 1);
      }
      return out;
    }
    return val;
  };
  const next = walk(argsObj, 0);
  return { expanded: expandedAny, data: next, tokens: allTokens };
}

/** Expand `{{@<ns>:<selector>}}` raw for `bash.stdin` (direct fd-0 streaming: 0 quoting, 0 RCE). */
export function expandBashStdin(
  stdin: string,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): { expanded: boolean; text: string; tokens: ResolvedPipeToken[] } {
  return expandSingleHop(stdin, store, opts, (tok) => tok.text);
}

/**
 * Carrier-safe `bash.command` expansion: materializes each `{{@<ns>:<selector>}}` into a
 * read-only `0o400` snapshot file and substitutes its POSIX single-quoted path!
 * Untrusted `$(evil)` / `` `evil` `` payloads can NEVER execute in `/bin/bash`.
 */
export function expandBashCommandTokens(
  command: string,
  store: EvidenceStore,
  opts: PipeExpandOptions = {},
): { expanded: boolean; command: string; snapshotPaths: string[]; tokens: ResolvedPipeToken[] } {
  const snapshotPaths: string[] = [];
  const res = expandSingleHop(command, store, opts, (tok) => {
    const snapDir = join(store.blobsDir, "pipe-snaps");
    mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    const safeName = `pipe-${Date.now()}-${randomBytes(4).toString("hex")}.txt`;
    const filePath = join(snapDir, safeName);
    writeFileSync(filePath, tok.text, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(filePath, 0o400);
    } catch {}
    snapshotPaths.push(filePath);
    return posixQuote(filePath);
  });
  return { expanded: res.expanded, command: res.text, snapshotPaths, tokens: res.tokens };
}

// ---------------------------------------------------------------------------
// On-Demand `@ping` Subagent Delivery Directive & Receipt Formatting
// ---------------------------------------------------------------------------

const PING_DIRECTIVE_RE = /^[ \t]*(?:@ping|@quiet|JEITO_DELIVERY:[ \t]*ping)[ \t]*(?:\r?\n|$)/i;

/** Strip leading `@ping\n` (or `@quiet\n` / `JEITO_DELIVERY: ping\n`) control signal before child execution. */
export function stripPingDirective(text: string): { isPing: boolean; stripped: string } {
  if (typeof text !== "string") return { isPing: false, stripped: text };
  const m = PING_DIRECTIVE_RE.exec(text);
  if (!m) return { isPing: false, stripped: text };
  return { isPing: true, stripped: text.slice(m[0].length) };
}

export interface PingPolicyRecord {
  mode: "ping";
  consumeOnce: true;
  agentName?: string;
  callId?: string;
  createdAt: number;
}

export function pingMetaKeyForCall(callId: string): string {
  return `ping:call:${callId}`;
}

export function pingMetaKeyForAgent(agentName: string): string {
  return `ping:agent:${slugifyAgentName(agentName)}`;
}

export function savePingPolicy(store: EvidenceStore, opts: { callId?: string; agentName?: string }): void {
  const rec: PingPolicyRecord = {
    mode: "ping",
    consumeOnce: true,
    ...(opts.agentName ? { agentName: opts.agentName } : {}),
    ...(opts.callId ? { callId: opts.callId } : {}),
    createdAt: Date.now(),
  };
  const encoded = JSON.stringify(rec);
  if (opts.callId) store.setMeta(pingMetaKeyForCall(opts.callId), encoded);
  if (opts.agentName) store.setMeta(pingMetaKeyForAgent(opts.agentName), encoded);
}

/** Clear any stale ping policy for an agent/call (e.g. non-@ping turn or caller_ping). */
export function clearPingPolicy(store: EvidenceStore, opts: { callId?: string; agentName?: string }): void {
  const keys: string[] = [];
  if (opts.callId) keys.push(pingMetaKeyForCall(opts.callId));
  if (opts.agentName) keys.push(pingMetaKeyForAgent(opts.agentName));
  for (const key of keys) {
    const raw = store.getMeta(key);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as PingPolicyRecord;
        if (parsed?.callId) store.deleteMeta(pingMetaKeyForCall(parsed.callId));
        if (parsed?.agentName) store.deleteMeta(pingMetaKeyForAgent(parsed.agentName));
      } catch {}
    }
    store.deleteMeta(key);
  }
}

/** Check and consume a one-shot ping policy (consumeOnce: true ensures later normal turns are never silenced). */
export function consumePingPolicy(
  store: EvidenceStore,
  opts: { callId?: string; agentName?: string },
): PingPolicyRecord | undefined {
  const keys: string[] = [];
  if (opts.callId) keys.push(pingMetaKeyForCall(opts.callId));
  if (opts.agentName) keys.push(pingMetaKeyForAgent(opts.agentName));
  for (const key of keys) {
    const raw = store.getMeta(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as PingPolicyRecord;
      if (parsed?.mode === "ping") {
        // Consume both call & agent keys so it never fires twice
        if (parsed.callId) store.deleteMeta(pingMetaKeyForCall(parsed.callId));
        if (parsed.agentName) store.deleteMeta(pingMetaKeyForAgent(parsed.agentName));
        store.deleteMeta(key);
        return parsed;
      }
    } catch {
      store.deleteMeta(key);
    }
  }
  return undefined;
}

function formatDurationShort(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

function extractThreeLineErrorExcerpt(text: string): string {
  const lines = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const errLines = lines.filter((l) => /\b(error|fail|failed|exception|assert|traceback|mismatch|denied|refused)\b/i.test(l));
  const picked = (errLines.length > 0 ? errLines : lines).slice(0, 3);
  return picked.map((l) => (l.length > 140 ? `${l.slice(0, 140)}…` : l)).join("\n");
}

/**
 * Format the compact `<= 350`-byte `@ping` receipt for normal completions, or a failure/mismatch
 * alert with a 3-line error excerpt when the child failed or triggered `claimMismatch`.
 */
export function formatPingReceipt(params: {
  slug: string;
  meta: FrameMeta;
  reportBytes: number;
  elapsedMs?: number;
  receipt?: HostReceipt;
  isError?: boolean;
  reportText?: string;
}): string {
  const { slug, meta, reportBytes, elapsedMs, receipt, isError, reportText } = params;
  const handle = `sa:${slug}`;
  const sizeStr = formatEvidenceSize(reportBytes);
  const dur = formatDurationShort(elapsedMs);
  const timing = dur ? `${dur} · ${sizeStr}` : sizeStr;

  const hasFailure = Boolean(
    isError
    || (receipt && receipt.testsObserved.failed > 0)
    || (receipt && receipt.nonZeroBashExits.length > 0 && receipt.testsObserved.passed === 0),
  );
  const hasMismatch = Boolean(receipt?.claimMismatch);
  const toolErrorsCount = receipt?.toolErrors ?? 0;
  const missingSelfEval = Boolean(reportBytes > 1536 && typeof reportText === "string" && !hasExplicitSelfEvalOrDoubts(reportText));
  const hasAuditWarning = toolErrorsCount > 0 || missingSelfEval;

  // Build compact Host Receipt line
  const receiptBits: string[] = [];
  if (receipt) {
    const telemetryUnavailable = isTelemetryUnavailableReceipt(receipt);
    if (telemetryUnavailable) {
      receiptBits.push(hasFailure ? "telemetry=unavailable" : "done | telemetry=unavailable");
    } else {
      if (receipt.headBefore && receipt.headAfter && receipt.headBefore !== receipt.headAfter) {
        receiptBits.push(`${receipt.headBefore.slice(0, 7)}→${receipt.headAfter.slice(0, 7)}`);
      } else if (receipt.headAfter) {
        receiptBits.push(receipt.headAfter.slice(0, 7));
      }
      if (receipt.worktreeBranch) {
        const ahead = typeof receipt.worktreeCommitsAhead === "number" && receipt.worktreeCommitsAhead > 0
          ? `+${receipt.worktreeCommitsAhead}, `
          : "";
        receiptBits.push(`wt:${receipt.worktreeBranch}(${ahead}${receipt.worktreeDirty ? "dirty" : "clean"})`);
      }
      receiptBits.push(`${receipt.mutatedFiles.length}f`);
      if (typeof receipt.filesRead === "number" || typeof receipt.diffs === "number") {
        receiptBits.push(`filesRead=${receipt.filesRead ?? 0} | diffs=${receipt.diffs ?? 0} | toolErrors=${toolErrorsCount}`);
      } else if (toolErrorsCount > 0) {
        receiptBits.push(`toolErrors=${toolErrorsCount}`);
      }
      const t = receipt.testsObserved;
      if (t.passed > 0 || t.failed > 0) {
        receiptBits.push(`tests:${t.passed}p/${t.failed}f`);
      }
    }
  }
  const receiptLine = receiptBits.length > 0
    ? `[Host receipt: ${receiptBits.join(" · ")}]`
    : `[Host receipt: ${meta.canonicalId}]`;

  if (hasFailure || hasMismatch) {
    const tag = hasFailure ? "✗ FAILED" : "⚠ MISMATCH";
    const head = `🔔 [${tag} · ${handle}] (${timing} saved)`;
    const detail = hasMismatch && receipt?.claimMismatch
      ? receipt.claimMismatch
      : extractThreeLineErrorExcerpt(reportText ?? meta.preview);
    const pipeHint = `→ Pipe: {{@${handle}}} | frames.get("${handle}")`;
    return [head, receiptLine, detail, pipeHint].filter(Boolean).join("\n");
  }

  if (hasAuditWarning) {
    const warnLine = missingSelfEval
      ? `[⚠ toolErrors=${toolErrorsCount} | self-eval or doubts missing — verify raw claims / resume child before trusting]`
      : `[⚠ toolErrors=${toolErrorsCount} — verify raw claims / resume child before trusting]`;
    const head = `🔔 [Subagent ping · ${handle}] (${timing} saved, 0 B in ctx)`;
    const pipeHint = `→ Blind review: {{@${handle}}} | frames.get("${handle}")`;
    return [head, receiptLine, warnLine, pipeHint].join("\n");
  }

  // Normal success ping: strictly <= 350 UTF-8 bytes!
  const line1 = `🔔 [Subagent ping · ${handle}] done (${timing} saved, 0 B in ctx)`;
  const line3 = `→ Blind review: {{@${handle}}} | frames.get("${handle}")`;
  let out = `${line1}\n${receiptLine}\n${line3}`;
  if (Buffer.byteLength(out, "utf8") > 350) {
    const shortReceipt = receiptLine.length > 95 ? `${receiptLine.slice(0, 92)}…]` : receiptLine;
    out = `${line1}\n${shortReceipt}\n${line3}`;
  }
  return out;
}

/** Stash a rejected large payload (>= 1,500 chars) into FrameStore as `draft:call_<N>` (`draft:last`). */
export function stashRejectedDraft(
  store: EvidenceStore,
  toolName: string,
  argsObj: Record<string, unknown>,
): { handle: string; bytes: number; fieldHint: string; notice: string } {
  const serialized = JSON.stringify(argsObj);
  const bytes = Buffer.byteLength(serialized, "utf8");
  const kb = (bytes / 1024).toFixed(1);
  const existingDraft = store.resolve("draft:last");
  const containsDraftToken = /\{\{@draft:[^}\r\n]+\}\}/.test(serialized);
  // Never overwrite draft:last with a rejected payload containing a literal {{@draft:...}} token!
  if (containsDraftToken) {
    if (existingDraft) {
      return {
        handle: existingDraft.canonicalId,
        bytes: existingDraft.bytes,
        fieldHint: '"{{@draft:last}}"',
        notice: `[Preserved existing draft:last (${existingDraft.canonicalId}) — rejected payload contained a literal {{@draft:...}} token]`,
      };
    }
    return { handle: "", bytes, fieldHint: "", notice: "" };
  }
  // Pick the largest string field name for the copy-ready recovery hint
  let largestKey = "task";
  let largestLen = -1;
  for (const [k, v] of Object.entries(argsObj)) {
    if (typeof v === "string" && v.length > largestLen) {
      largestLen = v.length;
      largestKey = k;
    }
  }
  const skipOverwriteLast = Boolean(
    existingDraft && existingDraft.tool === toolName && bytes < existingDraft.bytes,
  );
  const meta = store.record({
    kind: "tool",
    tool: toolName,
    explicitId: "draft:next",
    aliases: skipOverwriteLast ? [] : ["draft:last"],
    trust: "user",
    payload: argsObj,
    inputText: serialized,
    structuredJson: argsObj,
    isError: true,
    label: `rejected ${toolName} (${kb} KB)`,
  });
  const targetAlias = skipOverwriteLast ? meta.canonicalId : "draft:last";
  const fieldHint = largestKey === "task"
    ? `"{{@${targetAlias}.task}}"`
    : `"{{@${targetAlias}.${largestKey}}}"`;
  const notice = skipOverwriteLast
    ? `[Stashed rejected payload (${kb} KB) as ${meta.canonicalId} (existing draft:last preserved) — retry without re-typing via ${fieldHint}]`
    : `[Stashed rejected payload (${kb} KB) as draft:last (${meta.canonicalId}) — retry without re-typing via ${fieldHint}]`;
  return { handle: meta.canonicalId, bytes, fieldHint, notice };
}

/** Cap echoed failed JSON arguments to <= 400 chars so tooltap/errors never dump 5,000+ chars back into context. */
export function capEchoedErrorArgs(args: unknown, maxChars = 400): string {
  try {
    const serialized = typeof args === "string" ? args : JSON.stringify(args);
    if (!serialized) return "";
    const raw = redactSecretsText(serialized);
    if (raw.length <= maxChars) return raw;
    return `${raw.slice(0, maxChars - 24)}… [${raw.length} chars clipped]`;
  } catch {
    return "[unserializable arguments]";
  }
}
