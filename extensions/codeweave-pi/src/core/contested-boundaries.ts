/**
 * Polyglot Contested-Boundary & Ownership Physics (TypeScript/React, Python, Rust, Go).
 *
 * Pure structural / causal measurements — zero nanny refusal gates, zero call-count targets,
 * and zero lines emitted on small or clean files:
 *  1. Intra-monolith state & lifetime ownership islands (`>=220L` TS/TSX modules)
 *  2. Pass-through tramp-data parameter forwarding paired with upstream caller consumer counterevidence
 *  3. Post-suspension (`await` / `.await`) unguarded shared-state / network writes
 *  4. Competing local state/timer authority alongside store/sync imports (on newly introduced/expanded state machines)
 *  5. Cross-feature `export *` barrel cone warnings
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, resolve } from "node:path";
import type * as TypeScriptModule from "typescript";
import { isTestLikePath } from "./edges-footer.ts";
import { stripCommentsPreserveLines } from "./state-map.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

let cachedTs: typeof TypeScriptModule | null | undefined;
function loadTs(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    cachedTs = req("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

export interface OwnershipStateSlot {
  name: string;
  setter?: string;
  kind: "state" | "ref" | "reducer" | "memo";
  line: number;
}

export interface OwnershipConsumerUnit {
  name: string;
  kind: "effect" | "callback" | "handler" | "jsx";
  startLine: number;
  endLine: number;
  reads: string[];
  writes: string[];
  hasLifetimeHandle: boolean;
}

export interface OwnershipIsland {
  id: string;
  states: string[];
  units: Array<{ name: string; kind: string; span: string }>;
  bridgeStates: string[];
  unsharedLeaf: boolean;
  hasLifetimeSurvivalHazard: boolean;
  suggestedRead?: string;
}

export interface MonolithOwnershipReport {
  path: string;
  symbol?: string;
  totalLines: number;
  stateCount: number;
  unitCount: number;
  bridgeStates: Array<{ name: string; consumerCount: number; line: number }>;
  islands: OwnershipIsland[];
  postAwaitSinks: PostAwaitSinkFinding[];
  text: string;
}

export interface TrampDataFinding {
  path: string;
  symbol: string;
  line: number;
  totalParams: number;
  forwardedUntouched: string[];
  interpretedLocally: string[];
  forwardingRatio: number;
  hookBagParams: number;
  upstreamCounterevidence: string[];
}

export interface PostAwaitSinkFinding {
  path: string;
  symbol: string;
  awaitLine: number;
  sinkLine: number;
  sinkPreview: string;
  language: "ts" | "py" | "rs" | "go";
}

export interface CompetingAuthorityFinding {
  path: string;
  stateSlots: number;
  hasManualAbortOrGen: boolean;
  importedStoreOrSync: string[];
}

export interface ContestedBoundariesDiffReport {
  examinedFiles: number;
  totalCandidateFiles: number;
  trampData: TrampDataFinding[];
  postAwaitSinks: PostAwaitSinkFinding[];
  competingAuthority: CompetingAuthorityFinding[];
  barrelConeWarnings: Array<{ path: string; line: number; detail: string }>;
}

const LIFETIME_HANDLE_RE =
  /\b(?:setTimeout|setInterval|requestAnimationFrame|AbortController|addEventListener|IntersectionObserver|ResizeObserver|BroadcastChannel|WebSocket)\b/;

// Cancellation/mount boolean flags (valid as standalone boolean/negation checks, including camelCase & snake_case compounds)
const CANCEL_OR_MOUNT_FLAG_RE =
  /(?:^|\b|_)(?:aborted|cancelled|canceled|disposed|unmounted|mounted|mountedRef|active|stale|isCurrent|stillOpen)(?:$|\b|_)|(?:Aborted|Cancelled|Canceled|Disposed|Unmounted|Mounted|Stale|Current)\b/i;

// Epoch/generation/identity tokens (valid as guards ONLY inside `===` / `!==` / `==` / `!=` comparisons, never bare `if (tripId)` truthiness!)
const EPOCH_OR_IDENTITY_CMP_TOKEN_RE =
  /(?:^|\b|_)(?:epoch|generation|gen|attempt|seq|version|reqId|requestId|req_id|request_id|accountId|account_id|activeAccount|tripId|trip_id|sessionId|session_id|orgId|org_id|workspaceId|workspace_id)(?:$|\b|_)|(?:Epoch|Generation|Attempt|ReqId|RequestId|AccountId|TripId|SessionId|OrgId|WorkspaceId)\b/;

const TS_POST_AWAIT_SINK_RE =
  /(?:(?<!\.)\bset[A-Z][A-Za-z0-9_]*\s*\(|\b(?:store\.(?:set|setState|dispatch)|dispatch\s*\(|queryClient\.(?:setQueryData|invalidateQueries)|localStorage\.(?:setItem|removeItem|clear)|sessionStorage\.(?:setItem|removeItem|clear)|fetch\s*\(|apiClient\.[A-Za-z0-9_]+\s*\(|axios\.[A-Za-z0-9_]+\s*\())/;

const LOCAL_UI_FLAG_CLEANUP_RE =
  /^\s*(?:void\s+)?set(?:Pending[A-Za-z0-9_]*|Busy|Loading|Submitting|Saving)\s*\(\s*(?:false|null)\s*\)\s*;?\s*$/;

const PY_POST_AWAIT_SINK_RE =
  /\b(?:self\.[A-Za-z_][A-Za-z0-9_]*\s*(?<![=!<>])=(?!=)|session\.(?:add|execute|commit|delete)\s*\(|cache\.(?:set|delete)\s*\(|redis\.(?:set|del|hset)\s*\(|[A-Za-z_][A-Za-z0-9_]*\[[^\]]+\]\s*(?<![=!<>])=(?!=))/;

const RS_SHARED_MUTATION_SINK_RE =
  /(?:\*[A-Za-z_][A-Za-z0-9_.()?]*\.(?:lock|write)\s*\([^)]*\)[A-Za-z0-9_.()?]*\s*(?<![=!<>])=(?!=)|\blet\s+mut\s+[A-Za-z_]\w*\s*=\s*[A-Za-z_]\w*\.(?:lock|write)\s*\(|\.(?:lock|write)\s*\([^)]*\)[A-Za-z0-9_.()?]*\.(?:insert|remove|clear|push|extend|retain)\s*\(|\.(?:insert|remove|execute)\s*\(|\bclient\.(?:post|put|patch|delete)\s*\()/;

const JS_TS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cts", ".mts"]);

const BUILTIN_NON_FORWARDING_CALLEES = new Set([
  "Number", "String", "Boolean", "BigInt", "Symbol", "Object", "Array", "Date", "RegExp", "Error", "TypeError", "RangeError",
  "Map", "Set", "WeakMap", "WeakSet", "Promise", "URL", "URLSearchParams", "Headers", "Request", "Response", "Buffer",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
  "structuredClone", "atob", "btoa",
]);
const BUILTIN_NON_FORWARDING_NAMESPACES = new Set([
  "Math", "Number", "String", "Object", "Array", "JSON", "Date", "Promise", "Reflect", "Intl", "Buffer", "console",
]);

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isTrueTextLifecycleGuard(exprText: string): boolean {
  if (CANCEL_OR_MOUNT_FLAG_RE.test(exprText)) return true;
  if (/(?:!==?|===?)/.test(exprText) && EPOCH_OR_IDENTITY_CMP_TOKEN_RE.test(exprText)) return true;
  return false;
}

function stripRustCommentsAndStringsPreserveLines(raw: string): string {
  let out = "";
  let i = 0;
  let inLineComment = false;
  let blockCommentDepth = 0;
  let inString = false;
  let inChar = false;
  while (i < raw.length) {
    const ch = raw[i]!;
    const nxt = raw[i + 1] ?? "";
    if (ch === "\n") {
      inLineComment = false;
      inChar = false;
      out += "\n";
      i++;
      continue;
    }
    if (inLineComment) {
      out += " ";
      i++;
      continue;
    }
    if (blockCommentDepth > 0) {
      if (ch === "/" && nxt === "*") {
        blockCommentDepth++;
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "*" && nxt === "/") {
        blockCommentDepth--;
        out += "  ";
        i += 2;
        continue;
      }
      out += " ";
      i++;
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "\"") inString = false;
      out += " ";
      i++;
      continue;
    }
    if (inChar) {
      if (ch === "\\") {
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === "'") inChar = false;
      out += " ";
      i++;
      continue;
    }
    if (ch === "/" && nxt === "/") {
      inLineComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && nxt === "*") {
      blockCommentDepth = 1;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += " ";
      i++;
      continue;
    }
    if (ch === "'" && (nxt === "\\" || (raw[i + 2] === "'"))) {
      inChar = true;
      out += " ";
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Detect post-suspension (`await` / `.await`) writes or secondary network dispatches
 * lacking an intervening cancellation / AbortSignal / epoch / session check.
 */
export function detectPostAwaitUnguardedSinks(
  relPath: string,
  rawText: string,
  addedRanges?: ReadonlyArray<{ start: number; end: number }>,
): PostAwaitSinkFinding[] {
  const ext = extname(relPath).toLowerCase();
  const isTs = JS_TS_EXTS.has(ext);
  const isPy = ext === ".py";
  const isRs = ext === ".rs";
  if (!isTs && !isPy && !isRs) return [];

  const norm = normalizeToLF(stripBom(rawText).text);
  const lines = splitLogicalLines(norm).lines;
  const inAdded = (ln: number): boolean => {
    if (!addedRanges || addedRanges.length === 0) return true;
    return addedRanges.some((r) => ln >= r.start - 1 && ln <= r.end + 1);
  };

  const findings: PostAwaitSinkFinding[] = [];

  if (isTs) {
    const ts = loadTs();
    if (!ts) return findings;
    const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(relPath, norm, ts.ScriptTarget.Latest, true, kind);
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

    const isNestedFunctionBoundary = (n: TypeScriptModule.Node): boolean =>
      ts.isFunctionDeclaration(n)
      || ts.isFunctionExpression(n)
      || ts.isArrowFunction(n)
      || ts.isMethodDeclaration(n);

    const isTrueLifecycleGuardAst = (expr: TypeScriptModule.Expression): boolean => {
      const checkNode = (e: TypeScriptModule.Node): boolean => {
        if (ts.isParenthesizedExpression(e)) return checkNode(e.expression);
        if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
          return checkNode(e.operand);
        }
        if (ts.isBinaryExpression(e)) {
          const op = e.operatorToken.kind;
          if (
            op === ts.SyntaxKind.AmpersandAmpersandToken
            || op === ts.SyntaxKind.BarBarToken
          ) {
            return checkNode(e.left) || checkNode(e.right);
          }
          if (
            op === ts.SyntaxKind.EqualsEqualsEqualsToken
            || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
            || op === ts.SyntaxKind.EqualsEqualsToken
            || op === ts.SyntaxKind.ExclamationEqualsToken
          ) {
            const txt = e.getText(sf);
            return EPOCH_OR_IDENTITY_CMP_TOKEN_RE.test(txt) || CANCEL_OR_MOUNT_FLAG_RE.test(txt);
          }
        }
        if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e) || ts.isCallExpression(e)) {
          return CANCEL_OR_MOUNT_FLAG_RE.test(e.getText(sf));
        }
        return false;
      };
      return checkNode(expr);
    };

    const statementDefinitelyExits = (stmt: TypeScriptModule.Statement): boolean => {
      if (
        ts.isReturnStatement(stmt)
        || ts.isThrowStatement(stmt)
        || ts.isBreakStatement(stmt)
        || ts.isContinueStatement(stmt)
      ) {
        return true;
      }
      if (ts.isBlock(stmt) && stmt.statements.length > 0) {
        return stmt.statements.some((s) => statementDefinitelyExits(s));
      }
      return false;
    };

    const visit = (node: TypeScriptModule.Node) => {
      const isFn =
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node))
        && Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
      if (isFn && node.body) {
        const fnName =
          (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name
            ? node.name.getText(sf)
            : ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
              ? node.parent.name.text
              : ts.isBinaryExpression(node.parent)
                ? node.parent.left.getText(sf)
                : "anonymous_async";

        let firstAwaitLn = -1;
        let guardSeenAfterAwait = false;
        let inPositiveGuardDepth = 0;
        let inFinallyDepth = 0;
        const reportedSinkLines = new Set<number>();

        const recordSinkIfUnguarded = (sinkNode: TypeScriptModule.Node) => {
          if (firstAwaitLn <= 0 || guardSeenAfterAwait || inPositiveGuardDepth > 0) return;
          const sinkText = sinkNode.getText(sf);
          if (!TS_POST_AWAIT_SINK_RE.test(sinkText)) return;
          const sinkLn = lineOf(sinkNode.getStart(sf));
          const preview = (lines[sinkLn - 1] ?? sinkText).trim();
          if (inFinallyDepth > 0 && LOCAL_UI_FLAG_CLEANUP_RE.test(preview)) return;
          if (LOCAL_UI_FLAG_CLEANUP_RE.test(preview)) return;
          if (!reportedSinkLines.has(sinkLn) && inAdded(sinkLn)) {
            reportedSinkLines.add(sinkLn);
            findings.push({
              path: relPath,
              symbol: fnName,
              awaitLine: firstAwaitLn,
              sinkLine: sinkLn,
              sinkPreview: preview.slice(0, 120),
              language: "ts",
            });
          }
        };

        const scanOwnAsyncAst = (n: TypeScriptModule.Node): void => {
          if (n !== node.body && isNestedFunctionBoundary(n)) {
            return;
          }
          if (ts.isTryStatement(n)) {
            scanOwnAsyncAst(n.tryBlock);
            if (n.catchClause) {
              guardSeenAfterAwait = false;
              scanOwnAsyncAst(n.catchClause.block);
            }
            if (n.finallyBlock) {
              guardSeenAfterAwait = false;
              inFinallyDepth++;
              try {
                scanOwnAsyncAst(n.finallyBlock);
              } finally {
                inFinallyDepth--;
              }
            }
            return;
          }
          if (ts.isForOfStatement(n) && Boolean(n.awaitModifier)) {
            scanOwnAsyncAst(n.expression);
            const headerLn = lineOf(n.getStart(sf));
            if (firstAwaitLn < 0) firstAwaitLn = headerLn;
            guardSeenAfterAwait = false;
            scanOwnAsyncAst(n.statement);
            guardSeenAfterAwait = false;
            return;
          }
          if (ts.isIfStatement(n)) {
            scanOwnAsyncAst(n.expression);
            const savedAwait = firstAwaitLn;
            const savedGuard = guardSeenAfterAwait;
            const condIsGuard = isTrueLifecycleGuardAst(n.expression);
            const thenExits = statementDefinitelyExits(n.thenStatement);

            if (condIsGuard && !thenExits) inPositiveGuardDepth++;
            try {
              scanOwnAsyncAst(n.thenStatement);
            } finally {
              if (condIsGuard && !thenExits) inPositiveGuardDepth--;
            }
            const afterThenAwait = firstAwaitLn;
            const afterThenGuard = guardSeenAfterAwait;

            if (n.elseStatement) {
              firstAwaitLn = savedAwait;
              guardSeenAfterAwait = savedGuard || (condIsGuard && thenExits);
              scanOwnAsyncAst(n.elseStatement);
              const afterElseAwait = firstAwaitLn;
              const afterElseGuard = guardSeenAfterAwait;
              if (thenExits) {
                firstAwaitLn = afterElseAwait;
                guardSeenAfterAwait = afterElseGuard;
              } else {
                firstAwaitLn = afterThenAwait > 0 ? afterThenAwait : afterElseAwait;
                guardSeenAfterAwait = afterThenGuard && afterElseGuard;
              }
            } else if (thenExits) {
              firstAwaitLn = savedAwait;
              guardSeenAfterAwait = savedGuard || condIsGuard;
            } else {
              firstAwaitLn = afterThenAwait;
              guardSeenAfterAwait = savedGuard;
            }
            return;
          }
          if (ts.isAwaitExpression(n)) {
            scanOwnAsyncAst(n.expression);
            const ln = lineOf(n.getStart(sf));
            if (firstAwaitLn > 0 && !guardSeenAfterAwait && inPositiveGuardDepth === 0) {
              recordSinkIfUnguarded(n.expression);
            }
            if (firstAwaitLn < 0) firstAwaitLn = ln;
            guardSeenAfterAwait = false;
            return;
          }
          if (ts.isCallExpression(n)) {
            // Visit callee and arguments FIRST so `setProfile(await api.get())` marks `await` before checking `setProfile`!
            scanOwnAsyncAst(n.expression);
            for (const arg of n.arguments) {
              scanOwnAsyncAst(arg);
            }
            recordSinkIfUnguarded(n);
            return;
          }
          ts.forEachChild(n, scanOwnAsyncAst);
        };
        scanOwnAsyncAst(node.body);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return findings;
  }

  // Python & Rust line/indent/brace-scoped async scanner
  const stripped = isRs
    ? stripRustCommentsAndStringsPreserveLines(norm)
    : stripCommentsPreserveLines(norm, "python");
  const cleanLines = splitLogicalLines(stripped).lines;
  const fnHeaderRe = isPy
    ? /^(\s*)async\s+def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/
    : /^\s*(?:pub(?:\([^)]*\))?\s+)?async\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const awaitRe = isPy ? /\bawait\s+/ : /\.await\b/;

  let inAsyncFn = false;
  let fnName = "";
  let pyIndent = 0;
  let pyPendingGuardIndent = -1;
  let pyPositiveGuardIndent = -1;
  let braceDepth = 0;
  let firstAwaitLn = -1;
  let guardAfterAwait = false;
  let localRustMutexNames = new Set<string>();

  for (let i = 0; i < cleanLines.length; i++) {
    const l = cleanLines[i]!;
    const ln = i + 1;
    const hm = fnHeaderRe.exec(l);
    if (hm) {
      inAsyncFn = true;
      fnName = isPy ? hm[2]! : hm[1]!;
      pyIndent = isPy ? hm[1]!.length : 0;
      pyPendingGuardIndent = -1;
      pyPositiveGuardIndent = -1;
      braceDepth = 0;
      firstAwaitLn = -1;
      guardAfterAwait = false;
      localRustMutexNames = new Set<string>();
    }
    if (!inAsyncFn) continue;

    if (isPy) {
      const trimmed = l.trim();
      if (!trimmed) continue;
      const curIndent = l.length - l.trimStart().length;
      if (ln > 1 && !hm && curIndent <= pyIndent) {
        inAsyncFn = false;
        continue;
      }
      if (pyPositiveGuardIndent >= 0 && curIndent <= pyPositiveGuardIndent) {
        pyPositiveGuardIndent = -1;
      }
      if (pyPendingGuardIndent >= 0) {
        if (curIndent > pyPendingGuardIndent && /^(?:return|raise|break|continue)\b/.test(trimmed)) {
          guardAfterAwait = true;
          pyPendingGuardIndent = -1;
          continue;
        }
        pyPendingGuardIndent = -1;
      }
      if (awaitRe.test(l)) {
        if (firstAwaitLn > 0 && !guardAfterAwait && pyPositiveGuardIndent < 0 && PY_POST_AWAIT_SINK_RE.test(l) && !/\bawait\b/.test(l.split("=")[0] ?? "")) {
          // assignment LHS receives awaited RHS: `data = await ...` is local binding unless LHS is `self.x = await ...`!
          if (/^\s*self\.[A-Za-z_][A-Za-z0-9_]*\s*(?<![=!<>])=(?!=)/.test(l) && inAdded(ln)) {
            findings.push({
              path: relPath,
              symbol: fnName,
              awaitLine: firstAwaitLn,
              sinkLine: ln,
              sinkPreview: (lines[i] ?? l).trim().slice(0, 120),
              language: "py",
            });
          }
        }
        if (firstAwaitLn < 0) firstAwaitLn = ln;
        guardAfterAwait = false;
        pyPositiveGuardIndent = -1;
        if (/^\s*self\.[A-Za-z_][A-Za-z0-9_]*\s*(?<![=!<>])=(?!=)/.test(l) && inAdded(ln) && !findings.some((f) => f.sinkLine === ln)) {
          findings.push({
            path: relPath,
            symbol: fnName,
            awaitLine: firstAwaitLn,
            sinkLine: ln,
            sinkPreview: (lines[i] ?? l).trim().slice(0, 120),
            language: "py",
          });
        }
        continue;
      }
      if (firstAwaitLn > 0) {
        const ifMatch = /^if\s+(.+):\s*(.*)$/.exec(trimmed);
        if (ifMatch && isTrueTextLifecycleGuard(ifMatch[1]!)) {
          const inlineBody = ifMatch[2]!.trim();
          if (/^(?:return|raise|break|continue)\b/.test(inlineBody)) {
            guardAfterAwait = true;
            continue;
          }
          if (!inlineBody) {
            // May either early-return on next indented line OR wrap a positive guarded body!
            const nextNonEmpty = cleanLines.slice(i + 1).find((nl) => nl.trim().length > 0) ?? "";
            const nextInd = nextNonEmpty.length - nextNonEmpty.trimStart().length;
            if (nextInd > curIndent && /^(?:return|raise|break|continue)\b/.test(nextNonEmpty.trim())) {
              pyPendingGuardIndent = curIndent;
            } else {
              pyPositiveGuardIndent = curIndent;
            }
            continue;
          }
        }
        if (!guardAfterAwait && pyPositiveGuardIndent < 0 && PY_POST_AWAIT_SINK_RE.test(l) && inAdded(ln)) {
          findings.push({
            path: relPath,
            symbol: fnName,
            awaitLine: firstAwaitLn,
            sinkLine: ln,
            sinkPreview: (lines[i] ?? l).trim().slice(0, 120),
            language: "py",
          });
        }
      }
    } else {
      // Rust brace-scoped async fn with string-stripped `cleanLines`
      const localMutexMatch = /\blet\s+(?:mut\s+)?([A-Za-z_]\w*)\s*=\s*(?:Arc::new\s*\(\s*)?(?:[\w:]+::)?(?:Mutex|RwLock)::new\s*\(/.exec(l);
      if (localMutexMatch?.[1]) {
        localRustMutexNames.add(localMutexMatch[1]);
      }
      for (const ch of l) {
        if (ch === "{") braceDepth++;
        else if (ch === "}") braceDepth--;
      }
      if (awaitRe.test(l)) {
        if (firstAwaitLn < 0) firstAwaitLn = ln;
        guardAfterAwait = false;
      } else if (firstAwaitLn > 0) {
        if (/\b(?:if|match)\b/.test(l) && isTrueTextLifecycleGuard(l) && /\b(?:return|break|continue)\b/.test(l)) {
          guardAfterAwait = true;
        } else if (!guardAfterAwait && RS_SHARED_MUTATION_SINK_RE.test(l) && inAdded(ln)) {
          const touchesOnlyLocalMutex = [...localRustMutexNames].some((nm) =>
            new RegExp(`\\b${escapeRegexLiteral(nm)}\\.(?:lock|write)\\b`).test(l),
          );
          if (!touchesOnlyLocalMutex) {
            findings.push({
              path: relPath,
              symbol: fnName,
              awaitLine: firstAwaitLn,
              sinkLine: ln,
              sinkPreview: (lines[i] ?? l).trim().slice(0, 120),
              language: "rs",
            });
          }
        }
      }
      if (!hm && braceDepth <= 0 && firstAwaitLn !== ln) {
        inAsyncFn = false;
      }
    }
  }
  return findings;
}

/**
 * Intra-module state & lifetime ownership slicer for `>=220L` TS/TSX monoliths.
 */
export function analyzeMonolithOwnershipIslands(params: {
  path: string;
  rawText: string;
  symbol?: string;
}): MonolithOwnershipReport | undefined {
  const { path: relPath, rawText, symbol } = params;
  const ext = extname(relPath).toLowerCase();
  if (!JS_TS_EXTS.has(ext)) return undefined;
  const norm = normalizeToLF(stripBom(rawText).text);
  const lines = splitLogicalLines(norm).lines;
  if (lines.length < 220) return undefined;

  const ts = loadTs();
  if (!ts) return undefined;
  const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, norm, ts.ScriptTarget.Latest, true, kind);
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const unwrapFunctionLikeInitializer = (expr: TypeScriptModule.Expression): TypeScriptModule.FunctionExpression | TypeScriptModule.ArrowFunction | undefined => {
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr;
    if (ts.isParenthesizedExpression(expr)) return unwrapFunctionLikeInitializer(expr.expression);
    if (ts.isCallExpression(expr)) {
      for (const arg of expr.arguments) {
        const inner = unwrapFunctionLikeInitializer(arg);
        if (inner) return inner;
      }
    }
    return undefined;
  };

  let exactBody: TypeScriptModule.Block | undefined;
  let exactName = "";
  let largestBody: TypeScriptModule.Block | undefined;
  let largestName = "";
  let largestSpan = 0;

  const findContainer = (node: TypeScriptModule.Node) => {
    let candName = "";
    let body: TypeScriptModule.Node | undefined;
    if (ts.isFunctionDeclaration(node) && node.body) {
      candName = node.name?.text ?? "default";
      body = node.body;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const fnInit = unwrapFunctionLikeInitializer(node.initializer);
      if (fnInit && ts.isBlock(fnInit.body)) {
        candName = node.name.text;
        body = fnInit.body;
      }
    }
    if (body && ts.isBlock(body)) {
      const span = lineOf(body.getEnd()) - lineOf(body.getStart(sf));
      if (symbol && candName === symbol && span >= 80) {
        exactBody = body;
        exactName = candName;
      }
      if (span >= 180 && span > largestSpan) {
        largestBody = body;
        largestName = candName;
        largestSpan = span;
      }
    }
    if (!exactBody) {
      ts.forEachChild(node, findContainer);
    }
  };
  findContainer(sf);
  const targetBody = exactBody ?? largestBody;
  const targetName = exactBody
    ? exactName
    : (symbol && largestName && symbol !== largestName ? `${symbol} -> ${largestName}` : (largestName || symbol || ""));
  if (!targetBody) return undefined;

  const targetStartLine = lineOf(targetBody.getStart(sf));
  const targetEndLine = lineOf(targetBody.getEnd());

  const stateSlots: OwnershipStateSlot[] = [];
  const stateByIdent = new Map<string, string>();
  const units: Array<OwnershipConsumerUnit & { calledIdentifiers: Set<string> }> = [];

  const collectBoundParamNames = (n: TypeScriptModule.BindingName, out: Set<string>): void => {
    if (ts.isIdentifier(n)) {
      out.add(n.text);
    } else if (ts.isObjectBindingPattern(n)) {
      for (const el of n.elements) collectBoundParamNames(el.name, out);
    } else if (ts.isArrayBindingPattern(n)) {
      for (const el of n.elements) {
        if (ts.isBindingElement(el)) collectBoundParamNames(el.name, out);
      }
    }
  };

  const collectStateTouchesAst = (rootNode: TypeScriptModule.Node): { reads: string[]; writes: string[]; calls: Set<string> } => {
    const reads = new Set<string>();
    const writes = new Set<string>();
    const calls = new Set<string>();

    const walk = (n: TypeScriptModule.Node, shadowed: Set<string>): void => {
      let activeShadow = shadowed;
      if (
        ts.isFunctionDeclaration(n)
        || ts.isFunctionExpression(n)
        || ts.isArrowFunction(n)
        || ts.isMethodDeclaration(n)
      ) {
        activeShadow = new Set(shadowed);
        if ((ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) && n.name) {
          activeShadow.add(n.name.text);
        }
        for (const p of n.parameters) {
          collectBoundParamNames(p.name, activeShadow);
        }
      } else if (ts.isBlock(n)) {
        activeShadow = new Set(shadowed);
        for (const st of n.statements) {
          if (ts.isVariableStatement(st)) {
            for (const d of st.declarationList.declarations) {
              collectBoundParamNames(d.name, activeShadow);
            }
          } else if (ts.isFunctionDeclaration(st) && st.name) {
            activeShadow.add(st.name.text);
          }
        }
      } else if (ts.isCatchClause(n) && n.variableDeclaration) {
        activeShadow = new Set(shadowed);
        collectBoundParamNames(n.variableDeclaration.name, activeShadow);
      }

      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && !activeShadow.has(n.expression.text)) {
        calls.add(n.expression.text);
      }

      if (ts.isIdentifier(n)) {
        const id = n.text;
        if (!activeShadow.has(id) && stateByIdent.has(id)) {
          const parent = n.parent;
          const isMemberPropName =
            parent && ts.isPropertyAccessExpression(parent) && parent.name === n;
          const isObjPropKey =
            parent && ts.isPropertyAssignment(parent) && parent.name === n;
          const isTypePos =
            parent && (ts.isTypeReferenceNode(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isPropertySignature(parent));
          const isVarDeclName =
            parent && (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === n && !ts.isShorthandPropertyAssignment(parent);
          const isJsxAttrName =
            parent && ts.isJsxAttribute(parent) && parent.name === n;

          if (!isMemberPropName && !isObjPropKey && !isTypePos && !isVarDeclName && !isJsxAttrName) {
            const slotName = stateByIdent.get(id)!;
            const slot = stateSlots.find((s) => s.name === slotName);
            const isRefCurrentMut =
              slot?.kind === "ref"
              && parent
              && ts.isPropertyAccessExpression(parent)
              && parent.expression === n
              && parent.name.text === "current"
              && parent.parent
              && ts.isBinaryExpression(parent.parent)
              && parent.parent.left === parent
              && parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
            if (slot?.setter === id || isRefCurrentMut) {
              writes.add(slotName);
            } else {
              reads.add(slotName);
            }
          }
        }
      }

      ts.forEachChild(n, (child) => walk(child, activeShadow));
    };

    walk(rootNode, new Set<string>());
    return { reads: [...reads], writes: [...writes], calls };
  };

  // Pass 1: Collect all state/ref/reducer/memo declarations first
  for (const stmt of targetBody.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!decl.initializer || !ts.isCallExpression(decl.initializer)) continue;
      const callee = decl.initializer.expression.getText(sf).replace(/^React\./, "");
      const ln = lineOf(decl.getStart(sf));

      if ((callee === "useState" || callee === "useReducer") && ts.isArrayBindingPattern(decl.name)) {
        const [el0, el1] = decl.name.elements;
        const valName = el0 && ts.isBindingElement(el0) && ts.isIdentifier(el0.name) ? el0.name.text : undefined;
        const setName = el1 && ts.isBindingElement(el1) && ts.isIdentifier(el1.name) ? el1.name.text : undefined;
        if (valName) {
          stateSlots.push({ name: valName, setter: setName, kind: callee === "useReducer" ? "reducer" : "state", line: ln });
          stateByIdent.set(valName, valName);
          if (setName) stateByIdent.set(setName, valName);
        }
      } else if ((callee === "useRef" || callee === "useMemo") && ts.isIdentifier(decl.name)) {
        const name = decl.name.text;
        stateSlots.push({ name, kind: callee === "useRef" ? "ref" : "memo", line: ln });
        stateByIdent.set(name, name);
      }
    }
  }

  // Pass 2: Collect all effects, callbacks, local handlers, AND JSX return consumers
  for (const stmt of targetBody.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer) continue;
        const ln = lineOf(decl.getStart(sf));
        const endLn = lineOf(decl.getEnd());

        if (ts.isCallExpression(decl.initializer)) {
          const callee = decl.initializer.expression.getText(sf).replace(/^React\./, "");
          if ((callee === "useCallback" || callee === "useMemo") && ts.isIdentifier(decl.name)) {
            const cbName = decl.name.text;
            const bodyText = decl.initializer.getText(sf);
            const { reads, writes, calls } = collectStateTouchesAst(decl.initializer);
            units.push({
              name: cbName,
              kind: "callback",
              startLine: ln,
              endLine: endLn,
              reads,
              writes,
              hasLifetimeHandle: LIFETIME_HANDLE_RE.test(bodyText),
              calledIdentifiers: calls,
            });
          }
        } else if ((ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) && ts.isIdentifier(decl.name)) {
          const fnName = decl.name.text;
          const bodyText = decl.initializer.getText(sf);
          const { reads, writes, calls } = collectStateTouchesAst(decl.initializer);
          units.push({
            name: fnName,
            kind: "handler",
            startLine: ln,
            endLine: endLn,
            reads,
            writes,
            hasLifetimeHandle: LIFETIME_HANDLE_RE.test(bodyText),
            calledIdentifiers: calls,
          });
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      const fnName = stmt.name.text;
      const bodyText = stmt.body.getText(sf);
      const { reads, writes, calls } = collectStateTouchesAst(stmt);
      units.push({
        name: fnName,
        kind: "handler",
        startLine: lineOf(stmt.getStart(sf)),
        endLine: lineOf(stmt.getEnd()),
        reads,
        writes,
        hasLifetimeHandle: LIFETIME_HANDLE_RE.test(bodyText),
        calledIdentifiers: calls,
      });
    } else if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      const callee = stmt.expression.expression.getText(sf).replace(/^React\./, "");
      if (callee === "useEffect" || callee === "useLayoutEffect") {
        const startLn = lineOf(stmt.getStart(sf));
        const endLn = lineOf(stmt.getEnd());
        const exprText = stmt.expression.getText(sf);
        const { reads, writes, calls } = collectStateTouchesAst(stmt.expression);
        units.push({
          name: `effect@L${startLn}`,
          kind: "effect",
          startLine: startLn,
          endLine: endLn,
          reads,
          writes,
          hasLifetimeHandle: LIFETIME_HANDLE_RE.test(exprText),
          calledIdentifiers: calls,
        });
      }
    } else if (ts.isReturnStatement(stmt) && stmt.expression) {
      // Capture inline JSX handlers (`<input value={filter} onChange={(e) => setFilter(...)} />`)
      // for states not already owned by a named handler/effect!
      const walkJsxInline = (n: TypeScriptModule.Node) => {
        if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
          const openEl = ts.isJsxElement(n) ? n.openingElement : n;
          for (const attr of openEl.attributes.properties) {
            if (
              ts.isJsxAttribute(attr)
              && attr.initializer
              && ts.isJsxExpression(attr.initializer)
              && attr.initializer.expression
              && (ts.isArrowFunction(attr.initializer.expression) || ts.isFunctionExpression(attr.initializer.expression))
            ) {
              const { reads, writes, calls } = collectStateTouchesAst(attr.initializer.expression);
              if (reads.length > 0 || writes.length > 0) {
                const ln = lineOf(attr.getStart(sf));
                units.push({
                  name: `jsx:${attr.name.getText(sf)}@L${ln}`,
                  kind: "jsx",
                  startLine: ln,
                  endLine: lineOf(attr.getEnd()),
                  reads,
                  writes,
                  hasLifetimeHandle: false,
                  calledIdentifiers: calls,
                });
              }
            }
          }
        }
        ts.forEachChild(n, walkJsxInline);
      };
      walkJsxInline(stmt.expression);
    }
  }

  // Propagate intra-component helper calls (`open -> load -> quote/selected`) across 2 fixed-point hops
  const unitByName = new Map(units.map((u) => [u.name, u]));
  for (let hop = 0; hop < 2; hop++) {
    for (const u of units) {
      for (const calleeName of u.calledIdentifiers) {
        const target = unitByName.get(calleeName);
        if (!target || target === u) continue;
        for (const r of target.reads) {
          if (!u.reads.includes(r)) u.reads.push(r);
        }
        for (const w of target.writes) {
          if (!u.writes.includes(w)) u.writes.push(w);
        }
      }
    }
  }

  if (stateSlots.length === 0 && units.length < 3) return undefined;

  // Sub-linear capped bridge threshold (`4..8`) so 4,800L / 145-unit monoliths separate true cross-cutting bridge states (`mapRef`, `viewState`) cleanly!
  const consumerCountByState = new Map<string, number>();
  for (const s of stateSlots) consumerCountByState.set(s.name, 0);
  for (const u of units) {
    const touched = new Set([...u.reads, ...u.writes]);
    for (const stName of touched) {
      consumerCountByState.set(stName, (consumerCountByState.get(stName) ?? 0) + 1);
    }
  }

  const bridgeThreshold = Math.min(8, Math.max(4, Math.ceil(Math.sqrt(Math.max(1, units.length)) * 1.15)));
  const bridgeSet = new Set<string>();
  const bridgeStates: Array<{ name: string; consumerCount: number; line: number }> = [];
  for (const s of stateSlots) {
    const cnt = consumerCountByState.get(s.name) ?? 0;
    if (cnt >= bridgeThreshold) {
      bridgeSet.add(s.name);
      bridgeStates.push({ name: s.name, consumerCount: cnt, line: s.line });
    }
  }
  bridgeStates.sort((a, b) => b.consumerCount - a.consumerCount);

  // Connected components over NON-bridge states to reveal cohesive extractable islands!
  const nonBridgeStates = stateSlots.filter((s) => !bridgeSet.has(s.name)).map((s) => s.name);
  const parent = new Map<string, string>();
  for (const s of nonBridgeStates) parent.set(s, s);
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const u of units) {
    const nb = [...new Set([...u.reads, ...u.writes])].filter((s) => parent.has(s));
    for (let i = 1; i < nb.length; i++) union(nb[0]!, nb[i]!);
  }

  const statesByRoot = new Map<string, string[]>();
  for (const s of nonBridgeStates) {
    const r = find(s);
    const list = statesByRoot.get(r) ?? [];
    list.push(s);
    statesByRoot.set(r, list);
  }

  const islands: OwnershipIsland[] = [];
  let idx = 1;
  for (const [, stList] of statesByRoot) {
    const stSet = new Set(stList);
    const memberUnits = units.filter((u) => u.reads.some((r) => stSet.has(r)) || u.writes.some((w) => stSet.has(w)));
    if (memberUnits.length === 0 && stList.length <= 1) continue;
    const bridgesUsed = [...new Set(memberUnits.flatMap((u) => [...u.reads, ...u.writes]).filter((s) => bridgeSet.has(s)))];
    const hasHazard = memberUnits.some((u) => u.hasLifetimeHandle) || stList.some((sn) => stateSlots.find((s) => s.name === sn)?.kind === "ref");
    const minLn = Math.min(
      ...stList.map((sn) => stateSlots.find((s) => s.name === sn)?.line ?? Number.MAX_SAFE_INTEGER),
      ...memberUnits.map((u) => u.startLine),
    );
    const maxLn = Math.max(
      ...stList.map((sn) => stateSlots.find((s) => s.name === sn)?.line ?? 0),
      ...memberUnits.map((u) => u.endLine),
    );
    islands.push({
      id: `island-${idx++}`,
      states: stList,
      units: memberUnits.slice(0, 6).map((u) => ({ name: u.name, kind: u.kind, span: `L${u.startLine}..${u.endLine}` })),
      bridgeStates: bridgesUsed,
      unsharedLeaf: bridgesUsed.length === 0,
      hasLifetimeSurvivalHazard: hasHazard,
      ...(Number.isFinite(minLn) && maxLn >= minLn ? { suggestedRead: `${relPath}:${minLn}..${Math.min(maxLn, minLn + 180)}` } : {}),
    });
  }
  islands.sort((a, b) => Number(b.unsharedLeaf) - Number(a.unsharedLeaf) || a.bridgeStates.length - b.bridgeStates.length || b.units.length - a.units.length);

  const postAwaitSinks = detectPostAwaitUnguardedSinks(relPath, rawText).filter(
    (s) => s.sinkLine >= targetStartLine && s.sinkLine <= targetEndLine,
  );

  const out: string[] = [
    `=== Intra-Module Ownership & Lifetime Map (${targetName || relPath} · ${lines.length}L · ${stateSlots.length} state/ref slots · ${units.length} effects/handlers) ===`,
  ];
  if (bridgeStates.length > 0) {
    out.push(
      `Cross-Cutting Bridge States (splitting across these creates wide prop-forwarding bags unless kept at lifetime root):`,
      `  ${bridgeStates.slice(0, 6).map((b) => `${b.name}@L${b.line} (${b.consumerCount} consumers)`).join(", ")}`,
    );
  }
  if (islands.length > 0) {
    out.push(`State & Handler Islands (${islands.length}):`);
    for (const isl of islands.slice(0, 8)) {
      const tag = isl.unsharedLeaf
        ? "[CLEAN LEAF — 0 bridge dependencies]"
        : `[reads bridge${isl.bridgeStates.length === 1 ? "" : "s"}: ${isl.bridgeStates.join(", ")}]`;
      const life = isl.hasLifetimeSurvivalHazard ? " [lifetime-ref/timer]" : "";
      const uPreview = isl.units.slice(0, 4).map((u) => `${u.name}(${u.span})`).join(", ");
      out.push(`  - ${isl.id} ${tag}${life}: states=[${isl.states.slice(0, 6).join(", ")}] -> ${uPreview || "(JSX-only)"}`);
    }
  }
  if (postAwaitSinks.length > 0) {
    out.push(`Post-Await Unguarded Sinks (${postAwaitSinks.length}):`);
    for (const s of postAwaitSinks.slice(0, 4)) {
      out.push(`  - ${s.symbol} (await L${s.awaitLine} -> sink L${s.sinkLine}): ${s.sinkPreview}`);
    }
  }

  return {
    path: relPath,
    ...(targetName ? { symbol: targetName } : {}),
    totalLines: lines.length,
    stateCount: stateSlots.length,
    unitCount: units.length,
    bridgeStates,
    islands: islands.slice(0, 12),
    postAwaitSinks,
    text: out.join("\n"),
  };
}

function isBuiltinCoercionOrUtilityCall(calleeExpr: TypeScriptModule.Expression, sf: TypeScriptModule.SourceFile): boolean {
  if (tsIdentCheck(calleeExpr)) {
    return BUILTIN_NON_FORWARDING_CALLEES.has(calleeExpr.getText(sf));
  }
  const txt = calleeExpr.getText(sf);
  const dotIdx = txt.indexOf(".");
  if (dotIdx > 0) {
    return BUILTIN_NON_FORWARDING_NAMESPACES.has(txt.slice(0, dotIdx));
  }
  return false;
}

function tsIdentCheck(e: TypeScriptModule.Expression): boolean {
  return !e.getText().includes(".");
}

/**
 * Audit a working-tree or commit diff for contested-boundary hazards.
 */
export function auditContestedBoundariesOnDiff(params: {
  root: string;
  totalCandidateFiles?: number;
  files: ReadonlyArray<{
    path: string;
    status: string;
    content: string;
    addedRanges?: ReadonlyArray<{ start: number; end: number }>;
  }>;
}): ContestedBoundariesDiffReport {
  const trampData: TrampDataFinding[] = [];
  const postAwaitSinks: PostAwaitSinkFinding[] = [];
  const competingAuthority: CompetingAuthorityFinding[] = [];
  const barrelConeWarnings: Array<{ path: string; line: number; detail: string }> = [];

  const ts = loadTs();
  const prodFiles = params.files.filter((f) => f.status !== "D" && !isTestLikePath(f.path) && f.content);

  for (const file of prodFiles) {
    const ext = extname(file.path).toLowerCase();
    const norm = normalizeToLF(stripBom(file.content).text);
    const codeOnly = stripCommentsPreserveLines(norm, ext === ".py" ? "python" : "c_like");
    const codeLines = splitLogicalLines(codeOnly).lines;

    // 1. Post-await unguarded sinks (scoped to added/modified diff ranges)
    for (const sink of detectPostAwaitUnguardedSinks(file.path, norm, file.addedRanges)) {
      postAwaitSinks.push(sink);
    }

    if (!JS_TS_EXTS.has(ext)) continue;

    // 2. Cross-feature `export *` barrel import-cone expansion
    if (/(?:^|\/)index\.[mc]?[jt]sx?$/i.test(file.path)) {
      for (let i = 0; i < codeLines.length; i++) {
        const l = codeLines[i]!.trim();
        if (/^export\s+\*\s+from\s+["'](?:\.\.\/|@\/)/.test(l)) {
          const inAdded = !file.addedRanges || file.addedRanges.some((r) => i + 1 >= r.start && i + 1 <= r.end);
          if (inAdded) {
            barrelConeWarnings.push({
              path: file.path,
              line: i + 1,
              detail: `Wildcard re-export \`${l.slice(0, 90)}\` pulls cross-parent/alias graph into barrel import cone`,
            });
          }
        }
      }
    }

    // 3. Competing local state-machine authority alongside store/sync imports
    //    Scoped strictly to newly created files (`A` / `?`) OR modified files that added >=3 new `useState` calls inside `addedRanges`!
    const isNewFile = file.status === "A" || file.status === "?";
    const addedCodeSlice = !isNewFile && file.addedRanges && file.addedRanges.length > 0
      ? file.addedRanges.map((r) => codeLines.slice(Math.max(0, r.start - 1), r.end).join("\n")).join("\n")
      : codeOnly;
    const addedUseStateCount = [...addedCodeSlice.matchAll(/\buseState\s*(?:<[^>]+>)?\s*\(/g)].length;
    const isPrimarySyncOrStoreOwner = /(?:^|\/)(?:use[A-Z]\w*Sync\b|sync\/|stores?\/)/i.test(file.path);
    if (!isPrimarySyncOrStoreOwner && (isNewFile || addedUseStateCount >= 3)) {
      const useStateCount = [...codeOnly.matchAll(/\buseState\s*(?:<[^>]+>)?\s*\(/g)].length;
      const hasManualAbortOrGen =
        /\bnew\s+AbortController\s*\(/.test(codeOnly)
        || /\buseRef\s*(?:<[^>]+>)?\s*\(\s*0\s*\)/.test(codeOnly);
      const storeImports = [...codeOnly.matchAll(/^\s*import\b[^\n]*from\s+["']([^"']*(?:store|sync|query)[^"']*)["']/gim)].map((m) => m[1]!);
      if (useStateCount >= 6 && hasManualAbortOrGen && storeImports.length > 0) {
        competingAuthority.push({
          path: file.path,
          stateSlots: useStateCount,
          hasManualAbortOrGen: true,
          importedStoreOrSync: [...new Set(storeImports)].slice(0, 4),
        });
      }
    }

    // 4. Tramp-data / pass-through parameter forwarding + upstream caller counterevidence
    if (!ts) continue;
    const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file.path, norm, ts.ScriptTarget.Latest, true, kind);
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

    // Collect `ReturnType<typeof use*>` counts per type/interface declaration so sibling components don't leak counts!
    const hookBagCountByTypeName = new Map<string, number>();
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
        const cnt = [...stmt.getText(sf).matchAll(/\bReturnType<\s*typeof\s+use[A-Z]\w*\s*>/g)].length;
        if (cnt > 0) hookBagCountByTypeName.set(stmt.name.text, cnt);
      }
    }

    const inspectCallable = (
      fnName: string,
      paramsList: TypeScriptModule.NodeArray<TypeScriptModule.ParameterDeclaration>,
      body: TypeScriptModule.Node,
      startLn: number,
    ) => {
      if (file.addedRanges && file.addedRanges.length > 0 && file.status !== "A" && file.status !== "?") {
        const endLn = lineOf(body.getEnd());
        const overlaps = file.addedRanges.some((r) => r.end >= startLn && r.start <= endLn);
        if (!overlaps) return;
      }

      const paramLocalToExt = new Map<string, string>();
      let callableHookBagCount = 0;
      for (const p of paramsList) {
        if (p.type) {
          const typeTxt = p.type.getText(sf);
          callableHookBagCount += [...typeTxt.matchAll(/\bReturnType<\s*typeof\s+use[A-Z]\w*\s*>/g)].length;
          for (const [tName, cnt] of hookBagCountByTypeName.entries()) {
            if (new RegExp(`\\b${escapeRegexLiteral(tName)}\\b`).test(typeTxt)) {
              callableHookBagCount += cnt;
            }
          }
        }
        if (ts.isObjectBindingPattern(p.name)) {
          for (const el of p.name.elements) {
            if (ts.isIdentifier(el.name)) {
              const localName = el.name.text;
              const extName = el.propertyName && ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : localName;
              paramLocalToExt.set(localName, extName);
            }
          }
        } else if (ts.isIdentifier(p.name)) {
          paramLocalToExt.set(p.name.text, p.name.text);
        }
      }
      const paramNames = [...paramLocalToExt.keys()];
      if (paramNames.length < 6 && callableHookBagCount < 3) return;

      const paramSet = new Set(paramNames);
      const interpreted = new Set<string>();
      const forwarded = new Set<string>();

      const walkUses = (n: TypeScriptModule.Node) => {
        if (ts.isIdentifier(n) && paramSet.has(n.text)) {
          const parent = n.parent;
          const isJsxForward =
            (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent))
            || ts.isJsxSpreadAttribute(parent);
          const isPropForward =
            (ts.isPropertyAssignment(parent) && parent.initializer === n)
            || ts.isShorthandPropertyAssignment(parent)
            || ts.isSpreadAssignment(parent)
            || (ts.isCallExpression(parent) && parent.arguments.includes(n as any) && !isBuiltinCoercionOrUtilityCall(parent.expression, sf));
          if (isJsxForward || isPropForward) {
            forwarded.add(n.text);
          } else if (
            !(ts.isPropertyAssignment(parent) && parent.name === n)
            && !(ts.isJsxAttribute(parent) && parent.name === n)
          ) {
            interpreted.add(n.text);
          }
        }
        ts.forEachChild(n, walkUses);
      };
      walkUses(body);

      const forwardedUntouchedLocal = paramNames.filter((p) => forwarded.has(p) && !interpreted.has(p));
      const forwardedUntouched = forwardedUntouchedLocal.map((p) => paramLocalToExt.get(p) ?? p);
      const interpretedLocally = paramNames.filter((p) => interpreted.has(p)).map((p) => paramLocalToExt.get(p) ?? p);
      const ratio = paramNames.length > 0 ? forwardedUntouched.length / paramNames.length : 0;

      if ((paramNames.length >= 6 && ratio >= 0.55) || callableHookBagCount >= 4) {
        const upstreamCounterevidence: string[] = [];
        for (const other of prodFiles) {
          if (other.path === file.path) continue;
          if (!other.content.includes(fnName)) continue;
          const otherLines = splitLogicalLines(normalizeToLF(stripBom(other.content).text)).lines;

          // Map `<FnName extProp={parentVar} {...spreadBag} />` attribute aliases in parent!
          const parentAliasByExtProp = new Map<string, Set<string>>();
          const parentSpreadVars = new Set<string>();
          const jsxTagRe = new RegExp(`<${escapeRegexLiteral(fnName)}\\b([\\s\\S]*?)(?:\\/>|>)`, "g");
          for (const tagMatch of other.content.matchAll(jsxTagRe)) {
            const attrsBlob = tagMatch[1] ?? "";
            for (const attrM of attrsBlob.matchAll(/\b([A-Za-z_$][\w$]*)\s*=\s*\{\s*([A-Za-z_$][\w$]*)\s*\}/g)) {
              const set = parentAliasByExtProp.get(attrM[1]!) ?? new Set<string>();
              set.add(attrM[2]!);
              parentAliasByExtProp.set(attrM[1]!, set);
            }
            for (const spM of attrsBlob.matchAll(/\{\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*\}/g)) {
              parentSpreadVars.add(spM[1]!);
            }
          }

          for (const extProp of forwardedUntouched) {
            const candidateParentVars = new Set<string>([
              extProp,
              ...(parentAliasByExtProp.get(extProp) ?? []),
              ...parentSpreadVars,
            ]);
            for (const pVar of candidateParentVars) {
              const propUseRe = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegexLiteral(pVar)}\\.[A-Za-z_$][\\w$]*`);
              for (let idx = 0; idx < otherLines.length; idx++) {
                const ol = otherLines[idx]!;
                if (ol.includes(`<${fnName}`)) continue;
                if (propUseRe.test(ol)) {
                  upstreamCounterevidence.push(`${other.path}:${idx + 1} reads \`${ol.trim().slice(0, 80)}\``);
                  break;
                }
              }
              if (upstreamCounterevidence.length >= 3) break;
            }
            if (upstreamCounterevidence.length >= 3) break;
          }
        }

        if (upstreamCounterevidence.length === 0 && params.root) {
          try {
            const absDir = dirname(resolve(params.root, file.path));
            if (existsSync(absDir)) {
              // bounded to files already in diff; full-repo caller reach is handled by seam-digest graph
            }
          } catch {}
        }

        trampData.push({
          path: file.path,
          symbol: fnName,
          line: startLn,
          totalParams: paramNames.length,
          forwardedUntouched,
          interpretedLocally,
          forwardingRatio: Math.round(ratio * 100) / 100,
          hookBagParams: callableHookBagCount,
          upstreamCounterevidence: [...new Set(upstreamCounterevidence)].slice(0, 3),
        });
      }
    };

    const visitTop = (node: TypeScriptModule.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        inspectCallable(node.name.text, node.parameters, node.body, lineOf(node.getStart(sf)));
      } else if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.initializer
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        inspectCallable(node.name.text, node.initializer.parameters, node.initializer.body, lineOf(node.getStart(sf)));
      }
      ts.forEachChild(node, visitTop);
    };
    visitTop(sf);
  }

  return {
    examinedFiles: prodFiles.length,
    totalCandidateFiles: params.totalCandidateFiles ?? prodFiles.length,
    trampData: trampData.slice(0, 10),
    postAwaitSinks: postAwaitSinks.slice(0, 10),
    competingAuthority: competingAuthority.slice(0, 6),
    barrelConeWarnings: barrelConeWarnings.slice(0, 6),
  };
}
