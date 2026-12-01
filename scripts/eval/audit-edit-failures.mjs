#!/usr/bin/env node
// Stage-3 Edit Failure Taxonomy Auditor (EXP-05: `O2: REPLACE N..M IN <Symbol>:`)
// Scans deduplicated real Pi `.jsonl` session transcripts across `~/.pi/agent/sessions/`
// and `/private/tmp/v5-*`, classifies every failed/refused/warned/retried `edit` call,
// and decomposes `syntax_regression_refused` + silent compile-failure casualties to measure
// the exact incremental fraction solvable by `REPLACE N..M IN <Symbol>:`.

import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

function walkJsonl(dir, out = []) {
  if (!existsSync(dir)) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walkJsonl(p, out);
    else if (ent.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

function readFirstLine(filePath) {
  try {
    const fd = openSync(filePath, "r");
    const buf = Buffer.alloc(1024);
    const n = readSync(fd, buf, 0, 1024, 0);
    closeSync(fd);
    return buf.toString("utf8", 0, n).split(/\r?\n/)[0] ?? "";
  } catch {
    return "";
  }
}

export function collectDeduplicatedSessions(roots) {
  const raw = [];
  for (const r of roots) walkJsonl(r, raw);
  const byId = new Map();
  for (const f of raw) {
    let st;
    try {
      st = statSync(f);
    } catch {
      continue;
    }
    const first = readFirstLine(f);
    let key = f;
    try {
      const h = JSON.parse(first);
      if (h?.type === "session" && h?.id) key = String(h.id);
    } catch {
      // non-session jsonl (e.g. stdout stream)
    }
    const isTmp = f.startsWith("/private/tmp/");
    const prev = byId.get(key);
    if (!prev || st.size > prev.size) {
      byId.set(key, { path: f, size: st.size, mtime: st.mtimeMs, isTmp, sessionId: key });
    }
  }
  return [...byId.values()].sort((a, b) => Number(b.isTmp) - Number(a.isTmp) || b.mtime - a.mtime);
}

function parseEditOps(inputText) {
  const ops = [];
  const text = String(inputText ?? "");
  let currentFile = null;
  for (const line of text.split(/\r?\n/)) {
    const hdr = /^\[([^\]#]+)#([0-9A-Fa-f]{6,12})\]/.exec(line.trim());
    if (hdr) {
      currentFile = hdr[1].trim();
      continue;
    }
    const rep = /^(REPLACE|DELETE)\s+(\d+)(?:\.\.(\d+))?\s*:?/.exec(line.trim());
    if (rep) {
      ops.push({
        file: currentFile,
        kind: rep[1],
        start: Number(rep[2]),
        end: rep[3] ? Number(rep[3]) : Number(rep[2]),
      });
      continue;
    }
    const ins = /^INSERT\s+(BEFORE|AFTER)\s+(\d+)\s*:?/.exec(line.trim());
    if (ins) {
      ops.push({
        file: currentFile,
        kind: `INSERT_${ins[1]}`,
        start: Number(ins[2]),
        end: Number(ins[2]),
      });
      continue;
    }
    if (/^(?:REPLACE\s+MATCH|MATCH)\s*:/.test(line.trim())) {
      ops.push({ file: currentFile, kind: "MATCH", start: null, end: null });
    } else if (/^(?:REPLACE|DELETE|INSERT)\s+(?:BEFORE|AFTER\s+)?(?:SYMBOL|BLOCK)\b/.test(line.trim())) {
      ops.push({ file: currentFile, kind: "AST_OP", start: null, end: null });
    }
  }
  return ops;
}

/**
 * Inspect a `syntax_regression_refused` result + edit input to determine whether the
 * root cause was:
 *   - `boundary_symbol_overflow`: end-line off-by-1 / crossing an enclosing symbol or top-level function boundary
 *   - `intra_symbol_syntax`: malformed JSX/paren/brace/comma or off-by-1 strictly inside the same function/component body
 *   - `unknown_budget_withheld`: supplemental syntax detail withheld due to text budget
 */
function decomposeSyntaxRefusal(inputText, resultText, ops) {
  if (/Supplemental detail withheld/i.test(resultText)) {
    // Still check if ops look like multi-hunk JSX/intra-body replacements
    const hasReplace = ops.some(o => o.kind === "REPLACE");
    return {
      subcause: "unknown_budget_withheld",
      hasBoundaryClue: false,
      detail: hasReplace ? "REPLACE hunk(s), detail withheld by budget" : "detail withheld by budget",
    };
  }

  // Extract first grammar error line number
  const errLineMatch = /:(\d+):\d+\s+(?:ERROR|MISSING)/i.exec(resultText);
  const errLine = errLineMatch ? Number(errLineMatch[1]) : null;

  // Extract proposed snippet & untouched disk lines if present
  const proposedIdx = resultText.indexOf("Proposed result around");
  const untouchedIdx = resultText.indexOf("Untouched current disk lines");
  const proposedBlock = proposedIdx >= 0
    ? resultText.slice(proposedIdx, untouchedIdx > proposedIdx ? untouchedIdx : proposedIdx + 900)
    : "";
  const untouchedBlock = untouchedIdx >= 0 ? resultText.slice(untouchedIdx, untouchedIdx + 900) : "";

  // Check if error line sits right at or within ±2 lines of an op's end line AND a top-level symbol header / closing brace appears
  const topLevelDeclRe = /^\s*\d+:\s*(?:export\s+)?(?:async\s+)?(?:function\s+\w+|func\s+(?:\([^)]*\)\s*)?\w+|class\s+\w+|pub\s+(?:async\s+)?fn\s+\w+|fn\s+\w+|def\s+\w+|impl\b)/m;
  const topLevelCloseThenDeclRe = /^\s*\d+:\s*\}\s*\n\s*\d+:\s*(?:$|\/\/|\/\*|(?:export\s+)?(?:async\s+)?(?:function|func|class|pub\s+fn|fn|def))/m;

  let nearOpEnd = false;
  for (const op of ops) {
    if (op.end !== null && errLine !== null && Math.abs(errLine - op.end) <= 3) {
      nearOpEnd = true;
    }
  }

  // Check if proposed block shows a top-level declaration or column-0 closing brace colliding at/after error
  const hasTopLevelCollision =
    topLevelDeclRe.test(proposedBlock) ||
    topLevelCloseThenDeclRe.test(untouchedBlock) ||
    /^\s*\d+:\}\s*$/m.test(proposedBlock);

  if (nearOpEnd && hasTopLevelCollision) {
    return {
      subcause: "boundary_symbol_overflow",
      hasBoundaryClue: true,
      errLine,
      detail: `error at L${errLine} adjacent to op end & top-level symbol boundary`,
    };
  }

  // Check for JSX / indented intra-symbol mismatch
  const indentedLineRe = /^>\s*\d+:\s{2,}/m;
  if (indentedLineRe.test(proposedBlock) || /<\w+|<\/\w+|\),\s*$|;\s*$/m.test(proposedBlock)) {
    return {
      subcause: "intra_symbol_syntax",
      hasBoundaryClue: false,
      errLine,
      detail: `error at L${errLine} inside indented symbol body (JSX/expression/nested block)`,
    };
  }

  return {
    subcause: hasTopLevelCollision ? "boundary_symbol_overflow" : "intra_symbol_syntax",
    hasBoundaryClue: hasTopLevelCollision,
    errLine,
    detail: `error at L${errLine ?? "?"}`,
  };
}

function classifyDirectEditFailure(inputText, resultText, isError) {
  const t = String(resultText ?? "");
  const ops = parseEditOps(inputText);

  // (a) Stale / unknown / unviewed hash / concurrent modification
  if (
    /unknown_hash|stale_hash|HELD:\s*stale|HELD:\s*unseen|hash mismatch|not a retained version|changed since #|has not been read|unviewed|changed_after_preflight|changed before staging/i.test(t)
  ) {
    let sub = "stale_or_unknown_hash";
    if (/unseen|not been read|unviewed/i.test(t)) sub = "unseen_authority";
    else if (/changed_after_preflight|changed before staging/i.test(t)) sub = "changed_after_preflight";
    return { bucket: "a_stale_hash", subcause: sub, ops };
  }

  // (d) Syntax error caught by V5.10 Tree-sitter guard
  if (/syntax_regression_refused|Syntax check refused edit/i.test(t)) {
    const sub = decomposeSyntaxRefusal(inputText, t, ops);
    return { bucket: "d_syntax_guard_v510", subcause: sub.subcause, detail: sub.detail, ops };
  }

  // (b) Explicit out-of-range / EOF overflow (caught by bounds check)
  if (/outside the file|past EOF|end line .* exceeds|out of bounds/i.test(t)) {
    return { bucket: "b_end_line_overflow", subcause: "eof_range_overflow", ops };
  }

  // (c) Intra-symbol wrong line / match miss / ambiguity / pre-V5.10 syntax warning / block_unavailable / conflicting hunks
  if (/matched 0|no match|not found in|ambiguous|matched \d+ locations|anchor .* did not match/i.test(t)) {
    return { bucket: "c_intra_symbol_wrong_line", subcause: "match_miss_or_ambiguous", ops };
  }
  if (/Syntax check (?:failed|found \d+ newly introduced)/i.test(t)) {
    const sub = decomposeSyntaxRefusal(inputText, t, ops);
    return { bucket: "c_intra_symbol_wrong_line", subcause: `pre_v510_syntax_warning::${sub.subcause}`, detail: sub.detail, ops };
  }
  if (/conflicts with/i.test(t)) {
    return { bucket: "c_intra_symbol_wrong_line", subcause: "overlapping_hunks_conflict", ops };
  }
  if (/block_unavailable|has no exact certified block/i.test(t)) {
    return { bucket: "c_intra_symbol_wrong_line", subcause: "ast_block_anchor_miss", ops };
  }

  // (e) Other: edit DSL syntax error, tool validation error, staging/IO error, file not found, retry state
  if (/Validation failed for tool "edit"|unknown field/i.test(t)) {
    return { bucket: "e_other", subcause: "tool_schema_validation_verify_field", ops };
  }
  if (/Edit rejected:\s*syntax_error|'-' rows are not valid|expected \[PATH#HASH\]|invalid edit/i.test(t)) {
    return { bucket: "e_other", subcause: "edit_dsl_format_error", ops };
  }
  if (/no_retry_available/i.test(t)) {
    return { bucket: "e_other", subcause: "no_retry_available", ops };
  }
  if (/file_not_found|ENOENT|no such file|does not exist/i.test(t)) {
    return { bucket: "e_other", subcause: "file_not_found", ops };
  }
  if (/staging_failed|permission denied/i.test(t)) {
    return { bucket: "e_other", subcause: "fs_or_staging_error", ops };
  }
  if (/no-op|identical|unchanged/i.test(t)) {
    return { bucket: "e_other", subcause: "noop_edit", ops };
  }

  return { bucket: "e_other", subcause: isError ? "other_error" : "other_warning", ops };
}

export function auditEditFailures(roots, options = {}) {
  const maxSessions = options.maxSessions ?? 1500;
  const sessions = collectDeduplicatedSessions(roots);

  let scannedSessions = 0;
  let totalEditCalls = 0;
  let totalAutoRepairs = 0;
  let totalAutoRepairBraceShifts = 0;
  let totalAutoRepairDupBoundary = 0;

  const directFailures = [];
  const silentRetryCasualties = [];

  for (const sess of sessions) {
    if (scannedSessions >= maxSessions) break;
    scannedSessions++;
    let raw;
    try {
      raw = readFileSync(sess.path, "utf8");
    } catch {
      continue;
    }
    if (!raw.includes("\"edit\"")) continue;

    const lines = raw.split(/\r?\n/).filter(Boolean);
    const callById = new Map();
    const recentSuccessfulEdits = []; // track for silent-compile-error / immediate-retry detection

    for (let i = 0; i < lines.length; i++) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      const msg = entry?.message ?? entry;
      if (!msg) continue;

      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (b?.type === "toolCall" || b?.type === "tool_use") {
            const args = b.arguments ?? b.input ?? {};
            callById.set(b.id, { name: b.name, args, line: i });
            if (b.name === "edit") totalEditCalls++;
          }
        }
      } else if (msg.role === "toolResult") {
        const call = callById.get(msg.toolCallId);
        if (!call) continue;
        const text = Array.isArray(msg.content)
          ? msg.content.map(c => c?.text ?? "").join("\n")
          : String(msg.content ?? "");

        if (call.name === "edit") {
          const inputText = String(call.args?.input ?? JSON.stringify(call.args ?? {}));
          const isExplicitFail =
            Boolean(msg.isError) ||
            /^failed\s+\S+:/im.test(text) ||
            /^Edit (?:rejected|failed|refused):/im.test(text) ||
            /\bREJECTED:|\bHELD:\s*(?:stale|unseen)|syntax_regression_refused|Syntax check (?:failed|found \d+ newly introduced)/i.test(text);

          if (/\(repaired:/i.test(text)) {
            totalAutoRepairs++;
            if (/closing brace|moved after/i.test(text)) totalAutoRepairBraceShifts++;
            if (/duplicate|boundary/i.test(text)) totalAutoRepairDupBoundary++;
          }

          if (isExplicitFail) {
            const cls = classifyDirectEditFailure(inputText, text, Boolean(msg.isError));
            directFailures.push({
              sessionId: sess.sessionId,
              sessionFile: basename(sess.path),
              isBenchmarkTmp: sess.isTmp,
              entryLine: i,
              bucket: cls.bucket,
              subcause: cls.subcause,
              detail: cls.detail ?? null,
              opsCount: cls.ops.length,
              opKinds: [...new Set(cls.ops.map(o => o.kind))],
              errHead: text.replace(/\s+/g, " ").slice(0, 220),
            });
          } else {
            // Successful edit — record for silent compile-error correlation (focus on benchmark / recent code edits)
            const ops = parseEditOps(inputText);
            for (const op of ops) {
              if (op.file && /\.(?:go|ts|tsx|js|mjs|rs|py)$/.test(op.file)) {
                recentSuccessfulEdits.push({
                  file: op.file,
                  base: basename(op.file),
                  op,
                  entryLine: i,
                  claimed: false,
                });
                if (recentSuccessfulEdits.length > 25) recentSuccessfulEdits.shift();
              }
            }
          }
        } else if (call.name === "bash" && msg.isError) {
          // Strictly match true compiler/parser syntax errors (NOT unit-test assertion "expected X, got Y"!)
          const hasStrictSyntaxErr =
            /(?:SyntaxError:|error TS1\d{3}:|syntax error:|non-declaration statement outside function body|expected operand, found|expected declaration, found|expected ';', found|expected 1 expression|expected '\}', found|unexpected token|error: expected `?[^`]+`?, found)/i.test(text);
          if (hasStrictSyntaxErr) {
            for (const ed of recentSuccessfulEdits) {
              if (ed.claimed || i - ed.entryLine > 8) continue;
              const esc = ed.base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const fileRe = new RegExp(`${esc}[:(](\\d+)`, "i");
              const m = fileRe.exec(text);
              if (m) {
                ed.claimed = true;
                const errLine = Number(m[1]);
                const nearEnd = ed.op.end !== null && Math.abs(errLine - ed.op.end) <= 4;
                silentRetryCasualties.push({
                  sessionId: sess.sessionId,
                  sessionFile: basename(sess.path),
                  isBenchmarkTmp: sess.isTmp,
                  file: ed.file,
                  opKind: ed.op.kind,
                  opRange: `${ed.op.start}..${ed.op.end}`,
                  compileErrLine: errLine,
                  nearOpEnd: nearEnd,
                  isSyntaxCompileErr: true,
                  errSample: text.replace(/\s+/g, " ").slice(0, 220),
                });
              }
            }
          }
        }
      }
    }
  }

  const countBy = (arr, fn) => {
    const out = {};
    for (const item of arr) {
      const k = fn(item);
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };

  const bucketCounts = countBy(directFailures, d => d.bucket);
  const subcauseCounts = countBy(directFailures, d => `${d.bucket}::${d.subcause}`);
  const v510Only = directFailures.filter(d => d.bucket === "d_syntax_guard_v510");
  const v510Subcauses = countBy(v510Only, d => d.subcause);

  return {
    scannedSessions,
    totalDeduplicatedSessionsAvailable: sessions.length,
    totalEditCalls,
    directFailureCount: directFailures.length,
    directFailureRate: totalEditCalls > 0 ? Number((directFailures.length / totalEditCalls).toFixed(4)) : 0,
    autoRepairs: {
      total: totalAutoRepairs,
      closingBraceShifts: totalAutoRepairBraceShifts,
      duplicateBoundaryRepairs: totalAutoRepairDupBoundary,
    },
    bucketCounts,
    subcauseCounts,
    v510SyntaxGuardDecomposition: {
      total: v510Only.length,
      subcauses: v510Subcauses,
    },
    silentCompileCasualties: {
      total: silentRetryCasualties.length,
      syntaxCompileErrors: silentRetryCasualties.filter(c => c.isSyntaxCompileErr).length,
      syntaxNearOpEnd: silentRetryCasualties.filter(c => c.isSyntaxCompileErr && c.nearOpEnd).length,
      semanticOrTypeErrors: silentRetryCasualties.filter(c => !c.isSyntaxCompileErr).length,
      samples: silentRetryCasualties.slice(0, 20),
    },
    sampleFailuresByBucket: {
      a_stale_hash: directFailures.filter(d => d.bucket === "a_stale_hash").slice(0, 5),
      b_end_line_overflow: directFailures.filter(d => d.bucket === "b_end_line_overflow").slice(0, 5),
      c_intra_symbol_wrong_line: directFailures.filter(d => d.bucket === "c_intra_symbol_wrong_line").slice(0, 5),
      d_syntax_guard_v510: v510Only.slice(0, 8),
      e_other: directFailures.filter(d => d.bucket === "e_other").slice(0, 8),
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getFlag = (name, def = undefined) => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const maxSessions = Number(getFlag("--max-sessions", "2000"));
  const outPath = getFlag("--out", null);
  const roots = [
    "/private/tmp/v5-frontier-suite1",
    "/private/tmp/v5-frontier-suite2",
    "/private/tmp/v511-craft-ofrep",
    "/private/tmp/v5-eval-monorepo",
    join(homedir(), ".pi", "agent", "sessions"),
  ];
  const report = auditEditFailures(roots, { maxSessions });
  const serialized = JSON.stringify(report, null, 2);
  if (outPath) writeFileSync(resolve(outPath), serialized);
  console.log(serialized);
}
