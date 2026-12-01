// Shared `expect?: string` hypothesis evaluator (`Opus C5`) for `read`, `grep`, and `refs`.
// Evaluates simple quantitative/structural assertions like:
//   "0 callers", "1 prod caller", ">=2 callers", "no cycles", "has cycles",
//   "0 matches", ">=3 matches", "contains <substr>", "not contains <substr>", "exists", "not exists"

export interface ExpectContext {
  tool: "read" | "grep" | "refs";
  text?: string;
  exists?: boolean;
  totalMatches?: number;
  totalCallers?: number;
  prodCallers?: number;
  testCallers?: number;
  cycleCount?: number;
  hasCycleData?: boolean;
  hasCallerData?: boolean;
}

export interface ExpectEvaluation {
  expr: string;
  matched: boolean;
  unverified?: boolean;
  summary: string;
  badge: string;
}
function compareCount(actual: number, op: string, target: number): boolean {
  switch (op) {
    case "<=": return actual <= target;
    case ">=": return actual >= target;
    case "<": return actual < target;
    case ">": return actual > target;
    case "!=": return actual !== target;
    default: return actual === target;
  }
}

function formatExpectBadge(matched: boolean, expr: string, detail: string): ExpectEvaluation {
  const status = matched ? "CONFIRMED" : "VIOLATED";
  const summary = `${expr} (${detail})`;
  return {
    expr,
    matched,
    summary,
    badge: `[Expectation ${status}: ${summary}]`,
  };
}

export function evaluateExpectation(rawExpr: string, ctx: ExpectContext): ExpectEvaluation {
  const expr = rawExpr.trim();
  const lower = expr.toLowerCase();

  // 1. "no cycles" / "0 cycles" / "has cycles" / "<op> N cycle(s)"
  const isNoCycles = /^(?:no|zero|0)\s+cycles?$/i.test(lower);
  const isHasCycles = /^(?:has|have|>=?\s*1)\s+cycles?$/i.test(lower);
  const cycleNum = /^(<=|>=|<|>|!=|==|=)?\s*(\d+)\s+cycles?$/i.exec(lower);
  if (isNoCycles || isHasCycles || cycleNum) {
    if (ctx.hasCycleData === false || (ctx.hasCycleData === undefined && ctx.tool !== "refs")) {
      const detail = "cycle check requires refs({ target, cycles: true })";
      return {
        expr,
        matched: false,
        unverified: true,
        summary: `${expr} (${detail})`,
        badge: `[Expectation UNVERIFIED: ${detail}]`,
      };
    }
    const actual = ctx.cycleCount ?? 0;
    if (isNoCycles) {
      return formatExpectBadge(actual === 0, expr, `observed ${actual} cycle(s)`);
    }
    if (isHasCycles) {
      return formatExpectBadge(actual > 0, expr, `observed ${actual} cycle(s)`);
    }
    const op = cycleNum![1] ?? "=";
    const target = Number(cycleNum![2]);
    return formatExpectBadge(compareCount(actual, op, target), expr, `observed ${actual} cycle(s)`);
  }
  // 2. "<op> N prod caller(s)" / "<op> N test caller(s)" / "<op> N caller(s)" / "no callers"
  const unverifiedCallers = (): ExpectEvaluation => {
    const msg = "[Expectation UNVERIFIED: caller count unavailable for this call — use refs({ target }) or single-file read]";
    return {
      expr,
      matched: false,
      unverified: true,
      summary: msg,
      badge: msg,
    };
  };
  if (/^(?:no|zero)\s+prod(?:uction)?\s+callers?$/i.test(lower)) {
    if (ctx.hasCallerData === false || ctx.prodCallers === undefined) return unverifiedCallers();
    const actual = ctx.prodCallers;
    return formatExpectBadge(actual === 0, expr, `observed ${actual} prod caller(s)`);
  }
  const prodCallers = /^(<=|>=|<|>|!=|==|=)?\s*(\d+)\s+prod(?:uction)?\s+callers?$/i.exec(lower);
  if (prodCallers) {
    if (ctx.hasCallerData === false || ctx.prodCallers === undefined) return unverifiedCallers();
    const op = prodCallers[1] ?? "=";
    const target = Number(prodCallers[2]);
    const actual = ctx.prodCallers;
    return formatExpectBadge(compareCount(actual, op, target), expr, `observed ${actual} prod caller(s)`);
  }
  if (/^(?:no|zero)\s+test\s+callers?$/i.test(lower)) {
    if (ctx.hasCallerData === false || ctx.testCallers === undefined) return unverifiedCallers();
    const actual = ctx.testCallers;
    return formatExpectBadge(actual === 0, expr, `observed ${actual} test caller(s)`);
  }
  const testCallers = /^(<=|>=|<|>|!=|==|=)?\s*(\d+)\s+test\s+callers?$/i.exec(lower);
  if (testCallers) {
    if (ctx.hasCallerData === false || ctx.testCallers === undefined) return unverifiedCallers();
    const op = testCallers[1] ?? "=";
    const target = Number(testCallers[2]);
    const actual = ctx.testCallers;
    return formatExpectBadge(compareCount(actual, op, target), expr, `observed ${actual} test caller(s)`);
  }
  if (/^(?:no|zero)\s+callers?$/i.test(lower)) {
    if (ctx.hasCallerData === false || ctx.totalCallers === undefined) return unverifiedCallers();
    const actual = ctx.totalCallers;
    return formatExpectBadge(actual === 0, expr, `observed ${actual} caller(s)`);
  }
  const totalCallers = /^(<=|>=|<|>|!=|==|=)?\s*(\d+)\s+callers?$/i.exec(lower);
  if (totalCallers) {
    if (ctx.hasCallerData === false || ctx.totalCallers === undefined) return unverifiedCallers();
    const op = totalCallers[1] ?? "=";
    const target = Number(totalCallers[2]);
    const actual = ctx.totalCallers;
    return formatExpectBadge(compareCount(actual, op, target), expr, `observed ${actual} caller(s)`);
  }

  // 3. "<op> N match(es)" / "no matches"
  if (/^(?:no|zero)\s+match(?:es)?$/i.test(lower)) {
    const actual = ctx.totalMatches ?? 0;
    return formatExpectBadge(actual === 0, expr, `observed ${actual} match(es)`);
  }
  const matchCount = /^(<=|>=|<|>|!=|==|=)?\s*(\d+)\s+match(?:es)?$/i.exec(lower);
  if (matchCount) {
    const op = matchCount[1] ?? "=";
    const target = Number(matchCount[2]);
    const actual = ctx.totalMatches ?? 0;
    return formatExpectBadge(compareCount(actual, op, target), expr, `observed ${actual} match(es)`);
  }

  // 4. "not contains <substr>" / "does not contain <substr>" / "contains <substr>"
  const notContains = /^(?:not\s+contains?|does\s+not\s+contain|!contains?)\s+(.+)$/i.exec(expr);
  if (notContains) {
    const needle = unquoteNeedle(notContains[1]!);
    const found = Boolean(needle && (ctx.text ?? "").includes(needle));
    return formatExpectBadge(!found, expr, found ? `found ${JSON.stringify(needle)}` : `absent`);
  }
  const contains = /^contains?\s+(.+)$/i.exec(expr);
  if (contains) {
    const needle = unquoteNeedle(contains[1]!);
    const found = Boolean(needle && (ctx.text ?? "").includes(needle));
    return formatExpectBadge(found, expr, found ? `found ${JSON.stringify(needle)}` : `not found in output`);
  }

  // 5. "exists" / "not exists" / "missing"
  if (/^exists?$/i.test(lower)) {
    const actual = ctx.exists !== false;
    return formatExpectBadge(actual, expr, actual ? "target exists" : "target missing");
  }
  if (/^(?:not\s+exists?|does\s+not\s+exist|missing|absent)$/i.test(lower)) {
    const actual = ctx.exists === false;
    return formatExpectBadge(actual, expr, actual ? "target absent" : "target exists");
  }

  // Fallback: substring presence check so freeform expectations still give honest signal
  const found = Boolean(expr && (ctx.text ?? "").toLowerCase().includes(lower));
  return formatExpectBadge(found, expr, found ? "matched in output" : "not matched in output");
}

function unquoteNeedle(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) || (t.startsWith("`") && t.endsWith("`")))) {
    return t.slice(1, -1);
  }
  return t;
}
