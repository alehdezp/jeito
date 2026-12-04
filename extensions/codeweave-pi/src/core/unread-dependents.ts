import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import {
  areCompatibleCodeLanguages,
  CODE_EDGE_EXTS,
  findDirectImportersFast,
  findReverseMarkdownDocs,
  isAmbientEdgesEnabled,
  isTestLikePath,
  toDisplayRel,
} from "./edges-footer.ts";
import { canonicalExistingPath, canonicalMutationPath } from "./path-resolve.ts";
import { detectProjectRoot } from "./project-root.ts";
import { getSessionSeenLedger, resolveSeenSessionId } from "./session-seen-ledger.ts";
import { snapshots } from "./snapshot-store.ts";
import { hasStateWriteSignal } from "./state-map.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const MAX_TRACKED_SESSIONS = 32;
const EXPORT_LINE_RE = /^\s*(?:export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|\{|\*)|module\.exports\b|exports\.[A-Za-z_$]|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\b|(?:async\s+)?def\s+[A-Za-z][A-Za-z0-9_]*|class\s+[A-Za-z][A-Za-z0-9_]*|func\s+(?:\([^)]+\)\s*)?[A-Z][A-Za-z0-9_]*)/;
const PATCH_EXPORT_CHANGE_RE = /^[+-]\s*(?:export\b|module\.exports\b|exports\.|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\b|(?:async\s+)?def\s+[A-Za-z]|class\s+[A-Za-z]|func\s+(?:\([^)]+\)\s*)?[A-Z])/m;
const HEADER_MUTATION_RE = /\[([^\]#\n]+)#[0-9A-Fa-f]{4,16}\]\s*(?:→|->)\s*\[([^\]#\n]+)#[0-9A-Fa-f]{4,16}\]/g;
const VERIFY_BASH_RE = /(?:^|[\s;&|()])(?:(?:npm|pnpm|yarn|bun)\s+(?:test|t|check|typecheck|lint|run\s+(?:test|tests|check|verify|typecheck|lint|build)(?::[\w:-]*)?)|node\s+--test\b|vitest\b|jest\b|mocha\b|pytest\b|mypy\b|pyright\b|ruff\s+check\b|eslint\b|tsc\b|cargo\s+(?:test|check|clippy|nextest)\b|go\s+(?:test|vet)\b|swift\s+test\b|zig\s+build\s+test\b)/i;
const ROUTER_MARKDOWN_RE = /^(?:agents|readme|claude|contributing)\.md$/i;

interface SessionTelemetryState {
  unverifiedCodeFiles: Set<string>;
  touchedFiles: Set<string>;
}

const sessionStates = new Map<string, SessionTelemetryState>();

function getState(sessionId: string): SessionTelemetryState {
  const key = sessionId || "__default__";
  let state = sessionStates.get(key);
  if (!state) {
    if (sessionStates.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessionStates.keys().next().value;
      if (oldest !== undefined) sessionStates.delete(oldest);
    }
    state = { unverifiedCodeFiles: new Set(), touchedFiles: new Set() };
    sessionStates.set(key, state);
  }
  return state;
}

export function resetUnreadDependentsTelemetry(sessionId?: string): void {
  if (sessionId !== undefined) {
    sessionStates.delete(sessionId || "__default__");
  } else {
    sessionStates.clear();
  }
}

export function isVerificationBashCommand(command: string): boolean {
  return VERIFY_BASH_RE.test(String(command ?? ""));
}

export function recordSessionVerificationRun(sessionId: string): void {
  const state = sessionStates.get(sessionId || "__default__");
  if (!state) return;
  state.unverifiedCodeFiles.clear();
}

export function recordSessionMutationForTelemetry(sessionId: string, canonicalPaths: string[]): number {
  const state = getState(sessionId);
  for (const p of canonicalPaths) {
    if (!p) continue;
    state.touchedFiles.add(p);
    if (CODE_EDGE_EXTS.has(extname(p).toLowerCase())) {
      state.unverifiedCodeFiles.add(p);
    }
  }
  return state.unverifiedCodeFiles.size;
}

export function getSessionUnverifiedCount(sessionId: string): number {
  return sessionStates.get(sessionId || "__default__")?.unverifiedCodeFiles.size ?? 0;
}

function safeCanonical(cwd: string, rawPath: string): string {
  const abs = resolve(cwd, rawPath);
  try {
    return canonicalExistingPath(abs);
  } catch {
    return canonicalMutationPath(abs);
  }
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((item: any) => (item && typeof item.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join("\n");
}

function extractLandedFiles(event: any, cwd: string): Array<{ rawPath: string; canonicalPath: string; changes?: any[] }> {
  const out: Array<{ rawPath: string; canonicalPath: string; changes?: any[] }> = [];
  const seen = new Set<string>();
  const add = (rawPath: string | undefined, changes?: any[]) => {
    if (!rawPath || typeof rawPath !== "string") return;
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    const canon = safeCanonical(cwd, trimmed);
    if (seen.has(canon)) return;
    seen.add(canon);
    out.push({ rawPath: trimmed, canonicalPath: canon, changes });
  };

  const detailFiles = event?.details?.files ?? event?.result?.details?.files;
  if (Array.isArray(detailFiles)) {
    for (const file of detailFiles) {
      if (!file || typeof file !== "object") continue;
      if (file.effect === "landed" || file.status === "landed") {
        add(file.destination ?? file.path, Array.isArray(file.changes) ? file.changes : undefined);
      }
    }
  }

  const scFiles = event?.structuredContent?.files ?? event?.result?.structuredContent?.files;
  if (Array.isArray(scFiles)) {
    for (const file of scFiles) {
      if (!file || typeof file !== "object") continue;
      if (file.effect === "landed" || file.status === "landed") {
        add(file.path);
      }
    }
  }

  if (out.length === 0) {
    const text = extractTextFromContent(event?.content ?? event?.result?.content);
    HEADER_MUTATION_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HEADER_MUTATION_RE.exec(text)) !== null) {
      add(m[2] ?? m[1]);
    }
  }

  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractExportedNamesFromLine(rawLine: string): string[] {
  const line = rawLine.replace(/^[+-]\s*/, "");
  if (!EXPORT_LINE_RE.test(line)) return [];
  const names: string[] = [];
  const decl = /^\s*(?:export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var)|pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static|mod)|(?:async\s+)?def|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
  if (decl?.[1]) {
    names.push(decl[1]);
    return names;
  }
  const goFunc = /^\s*func\s+(?:\([^)]+\)\s*)?([A-Z][A-Za-z0-9_]*)/.exec(line);
  if (goFunc?.[1]) {
    names.push(goFunc[1]);
    return names;
  }
  const cjsExport = /^\s*exports\.([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
  if (cjsExport?.[1]) {
    names.push(cjsExport[1]);
    return names;
  }
  const reExportList = /^\s*export\s+(?:type\s+)?\{\s*([^}]+)\s*\}/.exec(line);
  if (reExportList?.[1]) {
    for (const part of reExportList[1].split(",")) {
      const cleaned = part.replace(/^\s*type\s+/, "").trim();
      if (!cleaned) continue;
      const alias = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
      const base = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(cleaned);
      if (alias?.[1]) names.push(alias[1]);
      if (base?.[1] && !names.includes(base[1])) names.push(base[1]);
    }
  }
  return names;
}

function analyzeExportEdit(
  event: any,
  mutatedFile: { rawPath: string; canonicalPath: string; changes?: any[] },
): { exportTouched: boolean; changedExports: string[]; behavioralShift: boolean; shiftReasons: string[] } {
  let exportTouched = false;
  let exportHeaderTouched = false;
  const symbols = new Set<string>();
  const shiftReasons = new Set<string>();
  const ext = extname(mutatedFile.canonicalPath).toLowerCase() || ".ts";
  const inspectLine = (line: string) => {
    if (!EXPORT_LINE_RE.test(line)) return;
    exportTouched = true;
    exportHeaderTouched = true;
    for (const name of extractExportedNamesFromLine(line)) symbols.add(name);
  };

  const RETURN_STMT_RE = /\breturn\b(?:\s+[^;\n}]+)?/;
  const RETURN_NULL_SHAPE_RE = /\breturn\s+(?:null|undefined|false|true|0|\{|\[|new\s+|await\s+|[^;\n}]+)/;
  const THROW_OR_GUARD_RE = /\b(?:throw\s+|raise\s+|panic!\s*\(|panic\s*\()|\bif\s*\([^)\n]+\)\s*(?:\{\s*)?(?:return\b|throw\b)/;
  const DEFAULT_VALUE_RE = /(?:\?\?|\|\||\b(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?::[^=]+)?=|[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*(?:[^=>\s]))/;

  const classifyBehavioralLine = (rawCodeLine: string, isHeader: boolean) => {
    const line = rawCodeLine.replace(/^[+-]\s*/, "").trim();
    if (!line || line.startsWith("//") || line.startsWith("#") || line.startsWith("*") || line.startsWith("/*")) return;
    if (isHeader) {
      if (/\b(?:export\s+(?:default\s+)?(?:const|let|var)\s+\w+[^=]*=|function\b[^)]*=|\bdef\s+\w+[^)]*=)/.test(line)) {
        shiftReasons.add("default/value change");
      } else if (EXPORT_LINE_RE.test(line)) {
        shiftReasons.add("export contract change");
      }
    }
    if (RETURN_NULL_SHAPE_RE.test(line) || RETURN_STMT_RE.test(line)) {
      shiftReasons.add("return change");
    }
    if (THROW_OR_GUARD_RE.test(line)) {
      shiftReasons.add("throw/early-return guard");
    }
    if (!isHeader && DEFAULT_VALUE_RE.test(line) && /\?\?|\bdefault\b|(?:\(|,)\s*[A-Za-z_$][A-Za-z0-9_$]*\s*=/.test(line)) {
      shiftReasons.add("default value change");
    }
    if (hasStateWriteSignal(line, ext)) {
      shiftReasons.add("shared state write");
    }
  };

  const patchText = typeof event?.input?.input === "string"
    ? event.input.input
    : typeof event?.input === "string"
      ? event.input
      : "";
  if (patchText && PATCH_EXPORT_CHANGE_RE.test(patchText)) {
    exportTouched = true;
    exportHeaderTouched = true;
    for (const row of patchText.split(/\r?\n/)) {
      if (/^[+-]/.test(row)) {
        for (const name of extractExportedNamesFromLine(row)) symbols.add(name);
      }
    }
  }
  if (patchText) {
    for (const row of patchText.split(/\r?\n/)) {
      if (/^[+-]/.test(row) && !/^(?:\+\+\+|---)/.test(row)) {
        classifyBehavioralLine(row, EXPORT_LINE_RE.test(row.replace(/^[+-]\s*/, "")));
      }
    }
  }

  let diskLines: string[] | undefined;
  const readDiskLines = (): string[] => {
    if (diskLines !== undefined) return diskLines;
    try {
      diskLines = existsSync(mutatedFile.canonicalPath)
        ? normalizeToLF(stripBom(readFileSync(mutatedFile.canonicalPath, "utf8")).text).split("\n")
        : [];
    } catch {
      diskLines = [];
    }
    return diskLines;
  };

  const findEnclosingExportAt = (lines: string[], lineNo: number): string[] => {
    const idx = Math.max(0, Math.min(lines.length - 1, lineNo - 1));
    for (let i = idx; i >= Math.max(0, idx - 80); i--) {
      const ln = lines[i] ?? "";
      if (EXPORT_LINE_RE.test(ln)) {
        return extractExportedNamesFromLine(ln);
      }
      // Stop walking upward if we hit a top-level non-exported declaration boundary
      if (/^(?:function|class|const|let|var|def|fn|func)\b/.test(ln) && !EXPORT_LINE_RE.test(ln)) {
        break;
      }
    }
    return [];
  };

  // Check exact edited coordinates in the landed file on disk.
  if (Array.isArray(mutatedFile.changes) && mutatedFile.changes.length > 0 && existsSync(mutatedFile.canonicalPath)) {
    const lines = readDiskLines();
    for (const change of mutatedFile.changes) {
      const coords = Array.isArray(change?.coordinates) ? change.coordinates : [];
      for (const coord of coords) {
        const start = Math.max(1, Number(coord?.start ?? 1));
        const end = Math.min(lines.length, Number(coord?.end ?? start));
        for (let lineNo = start; lineNo <= end; lineNo++) {
          const lineText = lines[lineNo - 1] ?? "";
          inspectLine(lineText);
          classifyBehavioralLine(lineText, EXPORT_LINE_RE.test(lineText));
          if (!EXPORT_LINE_RE.test(lineText)) {
            for (const enclosing of findEnclosingExportAt(lines, lineNo)) {
              exportTouched = true;
              symbols.add(enclosing);
            }
          }
        }
      }
    }
  }

  // Check explicit REPLACE/DELETE line targets from patch text against the file on disk.
  if (patchText && existsSync(mutatedFile.canonicalPath)) {
    const targetedLines: Array<{ start: number; end: number }> = [];
    for (const m of patchText.matchAll(/\b(?:REPLACE|DELETE)\s+(\d+)(?:\.\.(\d+))?/gi)) {
      const s = Number.parseInt(m[1]!, 10);
      const e = m[2] ? Number.parseInt(m[2], 10) : s;
      if (Number.isFinite(s) && s >= 1) targetedLines.push({ start: s, end: Math.max(s, e) });
    }
    if (targetedLines.length > 0) {
      const lines = readDiskLines();
      for (const range of targetedLines) {
        for (let lineNo = range.start; lineNo <= Math.min(lines.length, range.end); lineNo++) {
          const lineText = lines[lineNo - 1] ?? "";
          inspectLine(lineText);
          classifyBehavioralLine(lineText, EXPORT_LINE_RE.test(lineText));
          if (!EXPORT_LINE_RE.test(lineText)) {
            for (const enclosing of findEnclosingExportAt(lines, lineNo)) {
              exportTouched = true;
              symbols.add(enclosing);
            }
          }
        }
      }
    }
  }

  // Fallback when neither input nor structured changes are supplied (e.g. direct synthetic hook tests):
  // check for explicit +/- diff lines or an exported symbol line in the edit result text.
  if (!patchText && !mutatedFile.changes?.length) {
    const resultText = extractTextFromContent(event?.content ?? event?.result?.content);
    if (PATCH_EXPORT_CHANGE_RE.test(resultText)) {
      exportTouched = true;
      exportHeaderTouched = true;
      for (const row of resultText.split("\n")) {
        if (/^[+-]/.test(row)) {
          for (const name of extractExportedNamesFromLine(row)) symbols.add(name);
          classifyBehavioralLine(row, EXPORT_LINE_RE.test(row.replace(/^[+-]\s*/, "")));
        }
      }
    }
    for (const row of resultText.split("\n")) {
      const numbered = /^\s*\d+:(.*)$/.exec(row);
      if (numbered) {
        inspectLine(numbered[1]!);
        classifyBehavioralLine(numbered[1]!, EXPORT_LINE_RE.test(numbered[1]!));
      }
    }
  }

  const behavioralShift = shiftReasons.size > 0 || exportHeaderTouched;
  return { exportTouched, changedExports: [...symbols], behavioralShift, shiftReasons: [...shiftReasons] };
}

function fileReferencesAnySymbol(canonicalPath: string, symbolRe: RegExp): boolean {
  try {
    const st = statSync(canonicalPath);
    if (!st.isFile() || st.size > 512 * 1024) return true;
    const raw = readFileSync(canonicalPath, "utf8");
    return symbolRe.test(raw);
  } catch {
    return true;
  }
}

export interface PostEditTelemetryResult {
  lines: string[];
  unreadDependents?: string[];
  unverifiedModifiedFiles?: number;
}

export function buildPostEditTelemetry(event: any, ctx: any): PostEditTelemetryResult | undefined {
  if (!isAmbientEdgesEnabled()) return undefined;
  if (event?.isError) return undefined;

  const cwd = ctx?.cwd ?? process.cwd();
  const landed = extractLandedFiles(event, cwd);
  if (landed.length === 0) return undefined;

  const sessionId = resolveSeenSessionId(ctx);
  const seenLedger = getSessionSeenLedger(sessionId);
  const branchEntries = ctx?.sessionManager?.getBranch?.();
  if (branchEntries) seenLedger.syncBranchCompressMarker(branchEntries);

  const hasVerify = Boolean(
    (typeof event?.input?.verify === "string" && event.input.verify.trim().length > 0)
    || event?.details?.verify
    || event?.structuredContent?.verify
    || event?.result?.structuredContent?.verify,
  );

  const mutatedCanonicals = landed.map(item => item.canonicalPath);
  const mutatedSet = new Set(mutatedCanonicals);
  let unverifiedCount: number;
  if (hasVerify) {
    // Still record touched files, then clear unverified counter because verify ran.
    recordSessionMutationForTelemetry(sessionId, mutatedCanonicals);
    recordSessionVerificationRun(sessionId);
    unverifiedCount = 0;
  } else {
    unverifiedCount = recordSessionMutationForTelemetry(sessionId, mutatedCanonicals);
  }

  const state = getState(sessionId);
  const unreadSet = new Set<string>();
  const unreadOrdered: string[] = [];
  const pushUnread = (candidateCanonical: string, displayRel: string): boolean => {
    if (mutatedSet.has(candidateCanonical)) return false;
    if (isTestLikePath(displayRel) || isTestLikePath(candidateCanonical)) return false;
    if (seenLedger.has(candidateCanonical)) return false;
    if (snapshots.head(candidateCanonical)) return false;
    if (state.touchedFiles.has(candidateCanonical)) return false;
    if (unreadSet.has(displayRel)) return false;
    unreadSet.add(displayRel);
    unreadOrdered.push(displayRel);
    return true;
  };

  interface UnseenCallerCandidate {
    canonicalPath: string;
    displayRel: string;
    line: number;
    hasEdgeRisk: boolean;
    reason: string;
    symbolsLabel: string;
  }
  const callerBlocks: string[] = [];
  const unreadAdrRefs: string[] = [];
  const resultTextAlready = extractTextFromContent(event?.content ?? event?.result?.content);

  const inspectCallerCallSite = (
    canon: string,
    changedExports: readonly string[],
  ): { line: number; hasEdgeRisk: boolean } | undefined => {
    try {
      const st = statSync(canon);
      if (!st.isFile() || st.size > 512 * 1024) return undefined;
      const normalized = normalizeToLF(stripBom(readFileSync(canon, "utf8")).text);
      const lines = normalized.split("\n");
      const symPat = changedExports.length > 0
        ? `(?:${changedExports.map(escapeRegExp).join("|")})`
        : "[A-Za-z_$][A-Za-z0-9_$]*";
      const callRe = new RegExp(`(?<![A-Za-z0-9_$])${symPat}\\s*\\(([^)\\n]*)\\)`);
      const refRe = new RegExp(`(?<![A-Za-z0-9_$])${symPat}(?![A-Za-z0-9_$])`);
      const edgeArgRe = /(?:^|,)\s*(?:null|undefined|0|-1|""|''|\{\}|\[\])\s*(?:,|$)/;
      const unguardedDerefRe = new RegExp(`(?<![A-Za-z0-9_$])${symPat}\\s*\\([^)\\n]*\\)\\s*(?:\\.[A-Za-z_$]|\\[)`);
      let fallbackLine = 0;
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i] ?? "";
        if (/^\s*import\b/.test(ln)) continue;
        const cm = callRe.exec(ln);
        if (cm) {
          const args = cm[1] ?? "";
          const hasEdgeRisk = edgeArgRe.test(args) || unguardedDerefRe.test(ln);
          return { line: i + 1, hasEdgeRisk };
        }
        if (!fallbackLine && refRe.test(ln)) fallbackLine = i + 1;
      }
      if (fallbackLine > 0) return { line: fallbackLine, hasEdgeRisk: false };
    } catch {}
    return undefined;
  };

  for (const file of landed) {
    if (!existsSync(file.canonicalPath)) continue;
    const isCodeFile = CODE_EDGE_EXTS.has(extname(file.canonicalPath).toLowerCase());
    // Never trigger noisy unseen-caller cascades from editing Markdown / non-code docs.
    if (!isCodeFile) continue;
    const projectRoot = detectProjectRoot(file.canonicalPath).root;
    const { exportTouched, changedExports, behavioralShift, shiftReasons } = analyzeExportEdit(event, file);

    // 1. Behavioral-Shift Unseen Caller Net (strictly silent on cosmetic body edits or high fan-out without edge risk).
    if (exportTouched && behavioralShift) {
      const importers = findDirectImportersFast(cwd, file.canonicalPath, projectRoot, { deadlineMs: 30 });
      const symbolRe = changedExports.length > 0
        ? new RegExp(`(?<![A-Za-z0-9_$])(?:${changedExports.map(escapeRegExp).join("|")})(?![A-Za-z0-9_$])`)
        : undefined;
      const unseenCandidates: UnseenCallerCandidate[] = [];
      const reasonLabel = shiftReasons.slice(0, 2).join(", ") || "behavioral change";
      const symbolsLabel = changedExports.slice(0, 2).join(", ") || basename(file.canonicalPath);
      for (const rel of importers) {
        const canon = safeCanonical(cwd, rel);
        if (mutatedSet.has(canon)) continue;
        if (isTestLikePath(rel) || isTestLikePath(canon)) continue;
        if (seenLedger.has(canon) || snapshots.head(canon) || state.touchedFiles.has(canon)) continue;
        if (!CODE_EDGE_EXTS.has(extname(canon).toLowerCase())) continue;
        if (!areCompatibleCodeLanguages(file.canonicalPath, canon)) continue;
        if (symbolRe && !fileReferencesAnySymbol(canon, symbolRe)) continue;
        const site = inspectCallerCallSite(canon, changedExports);
        unseenCandidates.push({
          canonicalPath: canon,
          displayRel: rel,
          line: site?.line ?? 1,
          hasEdgeRisk: Boolean(site?.hasEdgeRisk),
          reason: reasonLabel,
          symbolsLabel,
        });
      }
      const highFanOut = unseenCandidates.length > 12;
      const qualifying = highFanOut
        ? unseenCandidates.filter(c => c.hasEdgeRisk)
        : unseenCandidates;
      for (const q of qualifying) {
        pushUnread(q.canonicalPath, q.displayRel);
      }
      // Prioritize edge-risk call sites first; inline <=2 unseen call-site 1-2 line windows with #HASH.
      const orderedCallers = [...qualifying].sort((a, b) =>
        Number(b.hasEdgeRisk) - Number(a.hasEdgeRisk) || a.displayRel.localeCompare(b.displayRel),
      );
      for (const cand of orderedCallers) {
        if (callerBlocks.length >= 2) break;
        try {
          const raw = readFileSync(cand.canonicalPath, "utf8");
          const normalized = normalizeToLF(stripBom(raw).text);
          const lines = splitLogicalLines(normalized).lines;
          const start = Math.max(1, Math.min(lines.length, cand.line));
          const end = Math.min(lines.length, start + 1);
          const lineNums: number[] = [];
          const snippet: string[] = [];
          for (let ln = start; ln <= end; ln++) {
            lineNums.push(ln);
            snippet.push(`  ${ln}:${lines[ln - 1] ?? ""}`);
          }
          const snap = snapshots.record(cand.canonicalPath, normalized, lineNums);
          callerBlocks.push(
            `[Behavioral-shift unseen caller · ${cand.displayRel}:${start}#${snap.tag}] (${cand.symbolsLabel}: ${cand.reason})\n${snippet.join("\n")}`,
          );
        } catch {}
      }
    }

    // 2. Formal governing ADRs / explicit non-router frontmatter `code:` links matching this edited code file.
    const reverseDocs = findReverseMarkdownDocs({
      cwd,
      canonicalPath: file.canonicalPath,
      projectRoot,
      includeBacktickCitations: false,
    });
    for (const doc of reverseDocs) {
      if (ROUTER_MARKDOWN_RE.test(basename(doc.canonicalPath))) continue;
      const relDoc = toDisplayRel(cwd, doc.canonicalPath);
      const isFormalAdr = doc.authorityRole === "adr" || /(?:^|\/)docs\/(?:decisions|adrs?)\//i.test(relDoc);
      if (doc.linkKind === "frontmatter_code" || (isFormalAdr && doc.linkKind === "decision_citation")) {
        if (pushUnread(doc.canonicalPath, relDoc) && !resultTextAlready.includes(relDoc)) {
          unreadAdrRefs.push(relDoc);
        }
      }
    }
  }

  const lines: string[] = [];
  if (callerBlocks.length > 0) {
    lines.push(...callerBlocks);
  }
  if (unreadAdrRefs.length > 0) {
    lines.push(`[Governing unread doc: ${unreadAdrRefs.slice(0, 2).join(", ")}]`);
  }
  if (unverifiedCount >= 3) {
    lines.push(`[unverified changes: ${unverifiedCount} files modified since last test/typecheck]`);
  }

  if (lines.length === 0) return undefined;
  return {
    lines,
    ...(unreadOrdered.length > 0 ? { unreadDependents: unreadOrdered } : {}),
    ...(unverifiedCount >= 3 ? { unverifiedModifiedFiles: unverifiedCount } : {}),
  };
}
