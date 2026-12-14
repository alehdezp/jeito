// Polyglot Contested-Boundary Physics (`refs` monolith ownership islands & `diff({ view: "seams" })`).
// Exposes factual structural tensions — zero fail-closed edit jails, zero React-only lock-in:
//   1. Intra-monolith state & lifetime islands (connected state <-> handler clusters, bridge bindings, unshared leaves).
//   2. Tramp-data / pass-through forwarding paired with upstream parent/caller consumer counterevidence.
//   3. Post-suspension (`.await` / `await`) unguarded shared-state or network write sinks (TS/JS, Python, Rust).
//   4. Competing state-machine / timer authority & cross-feature barrel import-cone expansion.

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, resolve } from "node:path";
import type * as TypeScriptModule from "typescript";

import { isTestLikePath, JS_TS_EXTS } from "./edges-footer.ts";
import { stripCommentsPreserveLines } from "./state-map.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";

const requireTs = createRequire(import.meta.url);
let cachedTs: typeof TypeScriptModule | null | undefined;

function loadTs(): typeof TypeScriptModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = requireTs("typescript") as typeof TypeScriptModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

export interface OwnershipStateSlot {
  name: string;
  setter?: string;
  kind: "state" | "ref" | "query" | "context" | "store" | "field";
  line: number;
}

export interface OwnershipConsumerUnit {
  name: string;
  kind: "effect" | "callback" | "memo" | "function" | "method";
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
  hookBagParams: number;
  forwardedUntouched: string[];
  interpretedLocally: string[];
  forwardingRatio: number;
  upstreamCounterevidence: string[];
}

export interface PostAwaitSinkFinding {
  path: string;
  symbol: string;
  awaitLine: number;
  sinkLine: number;
  sinkPreview: string;
  language: "ts" | "py" | "rs";
}

export interface CompetingAuthorityFinding {
  path: string;
  line: number;
  stateSlots: number;
  hasManualAbortOrGen: boolean;
  importedStoreOrSync: string[];
}

export interface ContestedBoundariesDiffReport {
  trampData: TrampDataFinding[];
  postAwaitSinks: PostAwaitSinkFinding[];
  competingAuthority: CompetingAuthorityFinding[];
  barrelConeWarnings: Array<{ path: string; line: number; detail: string }>;
}

const LIFETIME_HANDLE_RE =
  /\b(?:setTimeout|setInterval|requestAnimationFrame|AbortController|addEventListener|IntersectionObserver|ResizeObserver|BroadcastChannel|WebSocket)\b/;

const EPOCH_OR_CANCEL_GUARD_RE =
  /\b(?:aborted|signal\.aborted|isCancelled|isCanceled|cancelled|canceled|disposed|unmounted|isMounted|mountedRef|epoch|generation|gen\b|reqId|requestId|activeAccount|accountId|tripId|sessionId|stale)\b/i;

const TS_POST_AWAIT_SINK_RE =
  /\b(?:set[A-Z][A-Za-z0-9_]*\s*\(|store\.(?:set|setState|dispatch)|dispatch\s*\(|queryClient\.(?:setQueryData|invalidateQueries)|localStorage\.(?:setItem|removeItem|clear)|sessionStorage\.(?:setItem|removeItem|clear)|fetch\s*\(|apiClient\.[A-Za-z0-9_]+\s*\(|axios\.[A-Za-z0-9_]+\s*\(|(?:\w+Store|\w+Cache)\.(?:set|delete|clear|update)\s*\()/;

const PY_POST_AWAIT_SINK_RE =
  /\b(?:self\.[A-Za-z_][A-Za-z0-9_]*\s*=|(?:\w+_store|\w+_cache|\w+_state)\s*(?:\[[^\]]+\]\s*=|\.(?:update|pop|clear|set)\s*\()|(?:client|session|httpx)\.(?:post|put|patch|delete)\s*\()/;

const RS_POST_AWAIT_SINK_RE =
  /(?:\.(?:lock|write)\s*\(\s*\)|(?:\w+_store|\w+_state|\w+_map)\.(?:insert|remove|clear)\s*\(|\.(?:send|post|put|delete)\s*\()/;

function extractIdentifiers(code: string): Set<string> {
  const out = new Set<string>();
  for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    out.add(m[1]!);
  }
  return out;
}

/**
 * Detect post-suspension (`await` / `.await`) writes or secondary network dispatches
 * lacking an intervening cancellation, identity, or epoch guard after resumption.
 */
export function detectPostAwaitUnguardedSinks(
  relPath: string,
  rawText: string,
  addedRanges?: ReadonlyArray<{ start: number; end: number }>,
): PostAwaitSinkFinding[] {
  if (isTestLikePath(relPath)) return [];
  const ext = extname(relPath).toLowerCase();
  const isJsTs = JS_TS_EXTS.has(ext);
  const isPy = ext === ".py";
  const isRs = ext === ".rs";
  if (!isJsTs && !isPy && !isRs) return [];

  const norm = normalizeToLF(stripBom(rawText).text);
  const clean = stripCommentsPreserveLines(norm, ext);
  const lines = splitLogicalLines(clean).lines;
  const rawLines = splitLogicalLines(norm).lines;
  const inAdded = (ln: number): boolean => {
    if (!addedRanges || addedRanges.length === 0) return true;
    return addedRanges.some((r) => ln >= r.start - 2 && ln <= r.end + 2);
  };

  const findings: PostAwaitSinkFinding[] = [];

  if (isJsTs) {
    const ts = loadTs();
    if (ts) {
      const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(relPath, norm, ts.ScriptTarget.Latest, true, kind);
      const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

      const visit = (node: TypeScriptModule.Node, currentFnName?: string) => {
        const isFn =
          ts.isFunctionDeclaration(node)
          || ts.isMethodDeclaration(node)
          || ts.isArrowFunction(node)
          || ts.isFunctionExpression(node);
        let fnName = currentFnName;
        if (isFn) {
          if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
            fnName = node.name.getText(sf);
          } else if (node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
            fnName = node.parent.name.text;
          } else if (node.parent && ts.isPropertyAssignment(node.parent)) {
            fnName = node.parent.name.getText(sf);
          } else {
            fnName = currentFnName || "<async>";
          }
          const isAsync = Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
          if (isAsync && node.body && ts.isBlock(node.body)) {
            let firstAwaitLn = -1;
            let guardSeenAfterAwait = false;
            let reportedForFn = false;
            const isNestedFunction = (n: TypeScriptModule.Node): boolean =>
              n !== node
              && (
                ts.isFunctionDeclaration(n)
                || ts.isMethodDeclaration(n)
                || ts.isArrowFunction(n)
                || ts.isFunctionExpression(n)
              );
            const recordSinkAtLine = (ln: number) => {
              if (reportedForFn || firstAwaitLn < 0 || guardSeenAfterAwait || !inAdded(ln)) return;
              findings.push({
                path: relPath,
                symbol: fnName || "<async>",
                awaitLine: firstAwaitLn,
                sinkLine: ln,
                sinkPreview: (rawLines[ln - 1] ?? lines[ln - 1] ?? "").trim().slice(0, 110),
                language: "ts",
              });
              reportedForFn = true;
            };
            const scanOwnAsyncAst = (n: TypeScriptModule.Node): void => {
              if (reportedForFn || isNestedFunction(n)) return;
              if (ts.isTryStatement(n)) {
                scanOwnAsyncAst(n.tryBlock);
                if (n.catchClause) scanOwnAsyncAst(n.catchClause);
                if (n.finallyBlock) {
                  guardSeenAfterAwait = false;
                  scanOwnAsyncAst(n.finallyBlock);
                }
                return;
              }
              if (ts.isIfStatement(n) && firstAwaitLn > 0) {
                const condText = n.expression.getText(sf);
                const thenText = n.thenStatement.getText(sf);
                if (
                  EPOCH_OR_CANCEL_GUARD_RE.test(condText)
                  && /\b(?:return|throw|break|continue)\b/.test(thenText)
                ) {
                  guardSeenAfterAwait = true;
                  return;
                }
              }
              if (ts.isAwaitExpression(n)) {
                // Evaluate awaited expression first so a second `await fetch('/b')` is caught as a post-await sink!
                scanOwnAsyncAst(n.expression);
                if (reportedForFn) return;
                const awaitLn = lineOf(n.getStart(sf));
                if (firstAwaitLn < 0) firstAwaitLn = awaitLn;
                guardSeenAfterAwait = false;
                return;
              }
              if (ts.isCallExpression(n) && firstAwaitLn > 0 && !guardSeenAfterAwait) {
                const calleeProbe = `${n.expression.getText(sf)}(`;
                if (TS_POST_AWAIT_SINK_RE.test(calleeProbe)) {
                  recordSinkAtLine(lineOf(n.getStart(sf)));
                  if (reportedForFn) return;
                }
              }
              ts.forEachChild(n, scanOwnAsyncAst);
            };
            scanOwnAsyncAst(node.body);
          }
        }
        ts.forEachChild(node, (child) => visit(child, fnName));
      };
      visit(sf);
      return findings.slice(0, 6);
    }
  }

  // Python (`async def`) and Rust (`async fn`) line-scoped block scan
  const fnStartRe = isPy
    ? /^(\s*)async\s+def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/
    : /^\s*(?:pub(?:\([^)]*\))?\s+)?async\s+fn\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const sinkRe = isPy ? PY_POST_AWAIT_SINK_RE : RS_POST_AWAIT_SINK_RE;
  const awaitRe = isPy ? /\bawait\s+/ : /\.await\b/;

  for (let i = 0; i < lines.length; i++) {
    const m = fnStartRe.exec(lines[i]!);
    if (!m) continue;
    const indentLen = isPy ? (m[1]?.length ?? 0) : 0;
    const fnName = (isPy ? m[2] : m[1]) ?? "<async>";
    let braceDepth = 0;
    let opened = false;
    let firstAwaitLn = -1;
    let guardAfterAwait = false;
    for (let j = i; j < Math.min(lines.length, i + 220); j++) {
      const l = lines[j]!;
      const ln = j + 1;
      if (isPy) {
        if (j > i && l.trim().length > 0) {
          const curIndent = /^(\s*)/.exec(l)?.[1]?.length ?? 0;
          if (curIndent <= indentLen) break;
        }
      } else {
        for (const ch of l) {
          if (ch === "{") { braceDepth++; opened = true; }
          else if (ch === "}") braceDepth--;
        }
      }
      if (awaitRe.test(l) && firstAwaitLn < 0) {
        firstAwaitLn = ln;
        guardAfterAwait = false;
      } else if (firstAwaitLn > 0) {
        if (/\b(?:if|return|raise|break|continue|assert)\b/.test(l) && EPOCH_OR_CANCEL_GUARD_RE.test(l)) {
          guardAfterAwait = true;
        }
        if (!guardAfterAwait && sinkRe.test(l) && inAdded(ln)) {
          findings.push({
            path: relPath,
            symbol: fnName,
            awaitLine: firstAwaitLn,
            sinkLine: ln,
            sinkPreview: (rawLines[j] ?? l).trim().slice(0, 110),
            language: isPy ? "py" : "rs",
          });
          break;
        }
      }
      if (!isPy && opened && braceDepth <= 0) break;
    }
    if (findings.length >= 6) break;
  }

  return findings;
}

/**
 * Analyze intra-monolith state & lifetime islands inside a large function/component/class (`>=250L`).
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

  // Locate target container function/component (largest >=200L function/arrow or matching `symbol`)
  let targetBody: TypeScriptModule.Block | undefined;
  let targetName = symbol || "";
  let bestSpan = 0;

  const findContainer = (node: TypeScriptModule.Node) => {
    let candName = "";
    let body: TypeScriptModule.Node | undefined;
    if (ts.isFunctionDeclaration(node) && node.body) {
      candName = node.name?.text ?? "default";
      body = node.body;
    } else if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      && ts.isBlock(node.initializer.body)
    ) {
      candName = node.name.text;
      body = node.initializer.body;
    }
    if (body && ts.isBlock(body)) {
      const span = lineOf(body.getEnd()) - lineOf(body.getStart(sf));
      if (symbol && candName === symbol && span >= 80) {
        targetBody = body;
        targetName = candName;
        bestSpan = Number.MAX_SAFE_INTEGER;
      } else if (!symbol && span >= 180 && span > bestSpan) {
        targetBody = body;
        targetName = candName;
        bestSpan = span;
      }
    }
    if (bestSpan < Number.MAX_SAFE_INTEGER) {
      ts.forEachChild(node, findContainer);
    }
  };
  findContainer(sf);
  if (!targetBody) return undefined;

  const stateSlots: OwnershipStateSlot[] = [];
  const stateByIdent = new Map<string, string>();
  const units: OwnershipConsumerUnit[] = [];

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

  const collectStateTouchesAst = (rootNode: TypeScriptModule.Node): { reads: string[]; writes: string[] } => {
    const reads: string[] = [];
    const writes: string[] = [];
    const walk = (n: TypeScriptModule.Node, shadowed: ReadonlySet<string>): void => {
      let nextShadowed = shadowed;
      if (
        ts.isFunctionDeclaration(n)
        || ts.isFunctionExpression(n)
        || ts.isArrowFunction(n)
        || ts.isMethodDeclaration(n)
      ) {
        const local = new Set(shadowed);
        for (const p of n.parameters) collectBoundParamNames(p.name, local);
        if (n.body && ts.isBlock(n.body)) {
          for (const st of n.body.statements) {
            if (ts.isVariableStatement(st)) {
              for (const d of st.declarationList.declarations) collectBoundParamNames(d.name, local);
            }
          }
        }
        nextShadowed = local;
      }
      if (ts.isIdentifier(n)) {
        const id = n.text;
        if (!nextShadowed.has(id)) {
          const par = n.parent;
          const isNonRefPosition =
            par
            && (
              (ts.isPropertyAccessExpression(par) && par.name === n)
              || (ts.isPropertyAssignment(par) && par.name === n)
              || (ts.isBindingElement(par) && (par.name === n || par.propertyName === n))
              || (ts.isParameter(par) && par.name === n)
              || (ts.isVariableDeclaration(par) && par.name === n)
              || ((ts.isFunctionDeclaration(par) || ts.isMethodDeclaration(par)) && par.name === n)
              || (ts.isJsxAttribute(par) && par.name === n)
            );
          if (!isNonRefPosition) {
            const owner = stateByIdent.get(id);
            if (owner) {
              const slot = stateSlots.find((s) => s.name === owner);
              if (slot?.setter === id) {
                if (!writes.includes(owner)) writes.push(owner);
              } else if (!reads.includes(owner)) {
                reads.push(owner);
              }
            }
          }
        }
      }
      ts.forEachChild(n, (c) => walk(c, nextShadowed));
    };
    walk(rootNode, new Set());
    return { reads, writes };
  };

  // Pass 1: Collect all state slots first so handlers declared earlier (`function onChange` above `useState`) still resolve!
  for (const stmt of targetBody.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!decl.initializer) continue;
      const ln = lineOf(decl.getStart(sf));
      const initText = decl.initializer.getText(sf);

      if (ts.isArrayBindingPattern(decl.name) && /\buse(?:State|Reducer|QueryState)\s*[<(]/.test(initText)) {
        const e0 = decl.name.elements[0];
        const e1 = decl.name.elements[1];
        const sName = e0 && ts.isBindingElement(e0) && ts.isIdentifier(e0.name) ? e0.name.text : undefined;
        const setName = e1 && ts.isBindingElement(e1) && ts.isIdentifier(e1.name) ? e1.name.text : undefined;
        if (sName) {
          stateSlots.push({ name: sName, ...(setName ? { setter: setName } : {}), kind: "state", line: ln });
          stateByIdent.set(sName, sName);
          if (setName) stateByIdent.set(setName, sName);
        }
        continue;
      }

      if (ts.isObjectBindingPattern(decl.name) && /\buse(?:Query|Mutation|InfiniteQuery|SuspenseQuery|Context|[A-Z][A-Za-z0-9_]*Store)\s*[<(]/.test(initText)) {
        const kind: OwnershipStateSlot["kind"] = /\buseContext\b/.test(initText)
          ? "context"
          : /Store\b/.test(initText)
            ? "store"
            : "query";
        const bound = new Set<string>();
        collectBoundParamNames(decl.name, bound);
        for (const bName of bound) {
          stateSlots.push({ name: bName, kind, line: ln });
          stateByIdent.set(bName, bName);
        }
        continue;
      }

      if (ts.isIdentifier(decl.name)) {
        const name = decl.name.text;
        if (/\buseRef\s*[<(]/.test(initText)) {
          stateSlots.push({ name, kind: "ref", line: ln });
          stateByIdent.set(name, name);
        } else if (/\buse(?:Query|Mutation|InfiniteQuery|SuspenseQuery)\s*[<(]/.test(initText)) {
          stateSlots.push({ name, kind: "query", line: ln });
          stateByIdent.set(name, name);
        } else if (/\buseContext\s*[<(]/.test(initText)) {
          stateSlots.push({ name, kind: "context", line: ln });
          stateByIdent.set(name, name);
        } else if (/\buse[A-Z][A-Za-z0-9_]*Store\s*[<(]/.test(initText)) {
          stateSlots.push({ name, kind: "store", line: ln });
          stateByIdent.set(name, name);
        }
      }
    }
  }

  // Pass 2: Collect consumer units using lexical-scope-aware AST identifier resolution
  for (const stmt of targetBody.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer || !ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        if (stateByIdent.has(name)) continue;
        const ln = lineOf(decl.getStart(sf));
        const initText = decl.initializer.getText(sf);
        const isCallback = /\buseCallback\s*[<(]/.test(initText);
        const isMemo = /\buseMemo\s*[<(]/.test(initText);
        const isFnInit = ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer);
        if (isCallback || isMemo || isFnInit) {
          const sLn = ln;
          const eLn = lineOf(decl.getEnd());
          const { reads, writes } = collectStateTouchesAst(decl.initializer);
          units.push({
            name,
            kind: isCallback ? "callback" : isMemo ? "memo" : "function",
            startLine: sLn,
            endLine: eLn,
            reads,
            writes,
            hasLifetimeHandle: LIFETIME_HANDLE_RE.test(initText),
          });
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const fnText = stmt.getText(sf);
      const { reads, writes } = collectStateTouchesAst(stmt);
      units.push({
        name: stmt.name.text,
        kind: "function",
        startLine: lineOf(stmt.getStart(sf)),
        endLine: lineOf(stmt.getEnd()),
        reads,
        writes,
        hasLifetimeHandle: LIFETIME_HANDLE_RE.test(fnText),
      });
    } else if (ts.isExpressionStatement(stmt)) {
      const exprText = stmt.getText(sf);
      if (/^\s*(?:React\.)?use(?:Effect|LayoutEffect)\s*\(/.test(exprText)) {
        const sLn = lineOf(stmt.getStart(sf));
        const eLn = lineOf(stmt.getEnd());
        const { reads, writes } = collectStateTouchesAst(stmt.expression);
        units.push({
          name: `effect@L${sLn}`,
          kind: "effect",
          startLine: sLn,
          endLine: eLn,
          reads,
          writes,
          hasLifetimeHandle: LIFETIME_HANDLE_RE.test(exprText),
        });
      }
    }
  }

  if (stateSlots.length === 0 && units.length < 3) return undefined;

  // Identify high-fanout bridge states (consumed by >= 4 units — these cause prop-bag explosions if cut through!)
  const consumerCountByState = new Map<string, number>();
  for (const s of stateSlots) consumerCountByState.set(s.name, 0);
  for (const u of units) {
    const touched = new Set([...u.reads, ...u.writes]);
    for (const stName of touched) {
      consumerCountByState.set(stName, (consumerCountByState.get(stName) ?? 0) + 1);
    }
  }

  const bridgeThreshold = Math.max(4, Math.ceil(units.length * 0.35));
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
      unsharedLeaf: bridgesUsed.length <= 1,
      hasLifetimeSurvivalHazard: hasHazard,
      ...(Number.isFinite(minLn) && maxLn >= minLn ? { suggestedRead: `${relPath}:${minLn}..${Math.min(maxLn, minLn + 180)}` } : {}),
    });
  }
  islands.sort((a, b) => Number(b.unsharedLeaf) - Number(a.unsharedLeaf) || b.units.length - a.units.length);

  const postAwaitSinks = detectPostAwaitUnguardedSinks(relPath, rawText);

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
      const tag = isl.unsharedLeaf ? "[CLEAN LEAF]" : `[couples to bridges: ${isl.bridgeStates.join(", ")}]`;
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

/**
 * Audit diff files for Contested-Boundary Physics:
 *  - Tramp-data / pass-through parameter bags paired with upstream parent/caller consumer counterevidence
 *  - Post-suspension (`await` / `.await`) unguarded shared-state / network writes
 *  - Competing local state-machine / timer authority alongside store/sync modules
 *  - Cross-feature `export *` barrel import-cone expansion
 */
export function auditContestedBoundariesOnDiff(params: {
  root: string;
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
    const rawLines = splitLogicalLines(norm).lines;

    // 1. Post-suspension unguarded shared-state/network sinks (TS/JS, Python, Rust)
    for (const sink of detectPostAwaitUnguardedSinks(file.path, norm, file.addedRanges)) {
      postAwaitSinks.push(sink);
    }

    if (!JS_TS_EXTS.has(ext)) continue;
    const commentFreeCode = stripCommentsPreserveLines(norm, ext);
    const commentFreeLines = splitLogicalLines(commentFreeCode).lines;

    // 2. Cross-feature wide `export * from` barrel cone warnings
    for (let idx = 0; idx < commentFreeLines.length; idx++) {
      const ln = idx + 1;
      const l = commentFreeLines[idx]!;
      const bm = /^\s*export\s+\*\s+from\s+['"]([^'"]+)['"]/.exec(l);
      if (bm?.[1] && bm[1].includes("../")) {
        const inAdded = !file.addedRanges || file.addedRanges.length === 0 || file.addedRanges.some((r) => ln >= r.start && ln <= r.end);
        if (inAdded) {
          barrelConeWarnings.push({
            path: file.path,
            line: ln,
            detail: `export * from "${bm[1]}" re-exports across parent directory boundary — pulls transitive feature modules into entrypoints`,
          });
        }
      }
    }

    // 3. Competing local state-machine authority (`>=6` useStates + AbortController/generation alongside sync/store imports)
    const useStateMatches = [...commentFreeCode.matchAll(/\buseState\s*[<(]/g)].length;
    const hasManualAbortOrGen = /\bnew\s+AbortController\s*\(/.test(commentFreeCode) || /\b(?:generationRef|requestGen|seqRef|epochRef)\.current\s*\+\+/.test(commentFreeCode);
    if (useStateMatches >= 6 && hasManualAbortOrGen) {
      const storeImports: string[] = [];
      for (const im of commentFreeCode.matchAll(/^\s*import\s+[^\n]*from\s+['"]([^'"]*(?:sync\/|stores?\/|react-query)[^'"]*)['"]/gm)) {
        if (im[1]) storeImports.push(im[1]);
      }
      if (storeImports.length > 0) {
        competingAuthority.push({
          path: file.path,
          line: 1,
          stateSlots: useStateMatches,
          hasManualAbortOrGen: true,
          importedStoreOrSync: [...new Set(storeImports)].slice(0, 3),
        });
      }
    }

    // 4. Tramp-data / pass-through parameter bags + upstream consumer counterevidence
    if (!ts) continue;
    const hookReturnBagCount = [...norm.matchAll(/\bReturnType\s*<\s*typeof\s+use[A-Z][A-Za-z0-9_]*/g)].length;
    const kind = ext.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(file.path, norm, ts.ScriptTarget.Latest, true, kind);
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;

    const inspectCallable = (fnName: string, paramsList: readonly TypeScriptModule.ParameterDeclaration[], body: TypeScriptModule.Node, declLine: number) => {
      if (file.status !== "A" && file.status !== "?" && file.addedRanges && file.addedRanges.length > 0) {
        const touched = file.addedRanges.some((r) => declLine >= r.start - 5 && declLine <= r.end + 5);
        if (!touched) return;
      }
      const paramBindings: string[] = [];
      const externalPropByLocal = new Map<string, string>();
      for (const p of paramsList) {
        if (ts.isObjectBindingPattern(p.name)) {
          for (const el of p.name.elements) {
            if (ts.isIdentifier(el.name)) {
              const localName = el.name.text;
              const extName = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : localName;
              paramBindings.push(localName);
              externalPropByLocal.set(localName, extName);
            }
          }
        } else if (ts.isIdentifier(p.name)) {
          paramBindings.push(p.name.text);
          externalPropByLocal.set(p.name.text, p.name.text);
        }
      }
      if (paramBindings.length < 6 && hookReturnBagCount < 3) return;

      const forwardedOnly: string[] = [];
      const interpreted: string[] = [];

      for (const binding of paramBindings) {
        let totalUses = 0;
        let pureForwardUses = 0;

        const walkUses = (n: TypeScriptModule.Node) => {
          if (ts.isIdentifier(n) && n.text === binding) {
            const par = n.parent;
            // Skip non-reference label positions (`<Child prop={prop} />` attribute name, `{ prop: prop }` key, `obj.prop` member name)
            if (
              par
              && (
                (ts.isJsxAttribute(par) && par.name === n)
                || (ts.isPropertyAssignment(par) && par.name === n)
                || (ts.isPropertyAccessExpression(par) && par.name === n)
              )
            ) {
              return;
            }
            totalUses++;
            // Pure forwarding patterns:
            //   - JSX attribute value: `foo={binding}`
            //   - Shorthand property: `{ binding }`
            //   - Property assignment value: `{ foo: binding }`
            //   - Direct call argument: `childFn(binding)`
            const isJsxForward =
              par && ts.isJsxExpression(par) && par.expression === n && par.parent && ts.isJsxAttribute(par.parent);
            const isShorthandForward = par && ts.isShorthandPropertyAssignment(par) && par.name === n;
            const isPropForward = par && ts.isPropertyAssignment(par) && par.initializer === n;
            const isCallArgForward = par && ts.isCallExpression(par) && par.arguments.includes(n);
            if (isJsxForward || isShorthandForward || isPropForward || isCallArgForward) {
              pureForwardUses++;
            }
          }
          ts.forEachChild(n, walkUses);
        };
        walkUses(body);
        if (totalUses > 0 && pureForwardUses === totalUses) {
          forwardedOnly.push(binding);
        } else if (totalUses > 0) {
          interpreted.push(binding);
        }
      }

      const activeTotal = forwardedOnly.length + interpreted.length;
      const ratio = activeTotal > 0 ? forwardedOnly.length / activeTotal : 0;
      if ((forwardedOnly.length >= 5 && ratio >= 0.55) || (hookReturnBagCount >= 4 && paramBindings.length >= 5)) {
        // Scan sibling/parent files in the diff (and immediate parent directory) for upstream consumer counterevidence!
        const upstreamCounterevidence: string[] = [];
        for (const cand of prodFiles) {
          if (cand.path === file.path || !cand.content.includes(fnName)) continue;
          const candLines = splitLogicalLines(normalizeToLF(cand.content)).lines;
          const callsComponent = candLines.some((cl) => cl.includes(`<${fnName}`) || cl.includes(`${fnName}(`));
          if (!callsComponent) continue;
          for (const fwd of forwardedOnly.slice(0, 12)) {
            const extProp = externalPropByLocal.get(fwd) ?? fwd;
            for (let ci = 0; ci < candLines.length; ci++) {
              const cl = candLines[ci]!;
              if (cl.includes(`<${fnName}`) || cl.includes(`${fnName}(`)) continue;
              const memberMatch = new RegExp(`\\b${extProp}\\.([A-Za-z_$][A-Za-z0-9_$]*)`).exec(cl);
              if (memberMatch?.[1]) {
                upstreamCounterevidence.push(`${cand.path}:${ci + 1} also reads \`${extProp}.${memberMatch[1]}\``);
                break;
              }
            }
            if (upstreamCounterevidence.length >= 3) break;
          }
        }
        if (upstreamCounterevidence.length === 0) {
          const parentCandidatePaths = [
            resolve(params.root, dirname(file.path), "index.tsx"),
            resolve(params.root, dirname(file.path), "index.ts"),
          ];
          for (const absP of parentCandidatePaths) {
            if (!existsSync(absP)) continue;
            try {
              const txt = readFileSync(absP, "utf8");
              if (!txt.includes(fnName)) continue;
              const pLines = splitLogicalLines(normalizeToLF(txt)).lines;
              for (const fwd of forwardedOnly.slice(0, 8)) {
                const extProp = externalPropByLocal.get(fwd) ?? fwd;
                for (let ci = 0; ci < pLines.length; ci++) {
                  const cl = pLines[ci]!;
                  if (cl.includes(`<${fnName}`) || cl.includes(`${fnName}(`)) continue;
                  const memberMatch = new RegExp(`\\b${extProp}\\.([A-Za-z_$][A-Za-z0-9_$]*)`).exec(cl);
                  if (memberMatch?.[1]) {
                    upstreamCounterevidence.push(`${dirname(file.path)}/${absP.endsWith(".tsx") ? "index.tsx" : "index.ts"}:${ci + 1} also reads \`${extProp}.${memberMatch[1]}\``);
                    break;
                  }
                }
              }
            } catch {}
          }
        }

        trampData.push({
          path: file.path,
          symbol: fnName,
          line: declLine,
          totalParams: paramBindings.length,
          hookBagParams: hookReturnBagCount,
          forwardedUntouched: forwardedOnly,
          interpretedLocally: interpreted,
          forwardingRatio: Number(ratio.toFixed(2)),
          upstreamCounterevidence: [...new Set(upstreamCounterevidence)].slice(0, 3),
        });
      }
    };

    const walkDecls = (node: TypeScriptModule.Node) => {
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
      ts.forEachChild(node, walkDecls);
    };
    walkDecls(sf);
  }

  return {
    trampData: trampData.slice(0, 6),
    postAwaitSinks: postAwaitSinks.slice(0, 6),
    competingAuthority: competingAuthority.slice(0, 4),
    barrelConeWarnings: barrelConeWarnings.slice(0, 4),
  };
}
