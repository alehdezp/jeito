#!/usr/bin/env node
/**
 * Wave A2 Deterministic Replay Gate for Real Nov-29 `.tsx`/`.ts` Failed Edits.
 *
 * Scans `~/.pi/agent/sessions/*<project-filter>*\/2026-11-29*.jsonl` (gracefully skipping
 * with exit 0 if absent in CI), reconstructs exact `#HASH`-verified file states from
 * session `read`/`write`/`edit` snapshots (plus read-only disk/git blob fallback),
 * replays recorded `syntax_regression_refused` and `'-' rows are not valid` edits
 * inside an isolated temp directory, and verifies:
 *   - 0% budget-withheld syntax diagnostics across ALL replayed refusals
 *   - Count of `edit-repair.ts:57-60` / `matchingTrailingPayload` victims that flip to clean
 *   - Multi-hunk `Culprit hunk(s):` isolation rate & timing
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { applyPatch } from "../../extensions/codeweave-pi/src/core/patch-apply.ts";
import { parsePatch } from "../../extensions/codeweave-pi/src/core/patch-parser.ts";
import { computeTag, snapshots } from "../../extensions/codeweave-pi/src/core/snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "../../extensions/codeweave-pi/src/core/text-normalize.ts";
import { shutdownStructuralBlockResolver } from "../../extensions/codeweave-pi/src/core/structural-block-resolver.ts";

const SESSIONS_ROOT = process.env.PI_SESSIONS_ROOT ?? join(homedir(), ".pi", "agent", "sessions");
const WITHHELD_RE = /Supplemental detail withheld|diagnostics truncated to text budget|more distinct diagnostic line\(s\) omitted|preview withheld: text budget/i;
const HEADER_RE = /^\[([^\]#\r\n]+)#([0-9A-Fa-f]{8})\]\s*$/;
const NUMBERED_LINE_RE = /^(\d+):(.*)$/;
const LANDED_ARROW_RE = /^\[([^\]#\r\n]+)#([0-9A-Fa-f]{8})\]\s*→\s*\[([^\]#\r\n]+)#([0-9A-Fa-f]{8})\]/gm;

function isStructuralCloser(text) {
  return /^\s*[)\]}]+[;,]?\s*$/.test(text) || /^\s*(?:<\/>|<\/[A-Za-z][\w.:-]*>|\/>)\s*[;,]?\s*$/.test(text);
}

function wouldOldCloserAmputationFire(text, section) {
  const source = splitLogicalLines(text).lines;
  for (const hunk of section.hunks) {
    if (hunk.kind !== "replace") continue;
    const after = hunk.end < source.length ? source[hunk.end] : undefined;
    if (hunk.body.length > 0 && after !== undefined && hunk.body.at(-1) === after && isStructuralCloser(after)) {
      return true;
    }
  }
  return false;
}

function normalizeText(raw) {
  return normalizeToLF(stripBom(raw).text);
}

function verifyHash(text, expectedTag) {
  const tag = expectedTag.toUpperCase();
  if (computeTag(text) === tag) return text;
  if (!text.endsWith("\n") && computeTag(`${text}\n`) === tag) return `${text}\n`;
  if (text.endsWith("\n") && computeTag(text.slice(0, -1)) === tag) return text.slice(0, -1);
  return undefined;
}

function collectTargetDateSessions(rootDir, projectFilter = process.env.JEITO_REPLAY_PROJECT_FILTER ?? "example-webapp", datePrefix = process.env.JEITO_REPLAY_DATE_PREFIX ?? "2026-11-29") {
  if (!existsSync(rootDir)) return [];
  const files = [];
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || (projectFilter && !ent.name.includes(projectFilter))) continue;
    const dir = join(rootDir, ent.name);
    let children;
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.isFile() && (!datePrefix || child.name.startsWith(datePrefix)) && child.name.endsWith(".jsonl")) {
        files.push(join(dir, child.name));
      }
    }
  }
  return files.sort();
}

function extractReadLineMaps(text, partialLinesByKey, knownByTag) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let currentPath = null;
  let currentTag = null;
  let hasElision = false;
  let map = null;

  const commitIfComplete = () => {
    if (!currentPath || !currentTag || !map || map.size === 0) return;
    const key = `${currentPath}#${currentTag}`;
    let merged = partialLinesByKey.get(key);
    if (!merged) {
      merged = new Map();
      partialLinesByKey.set(key, merged);
    }
    for (const [ln, content] of map.entries()) merged.set(ln, content);
    let maxLine = 0;
    for (const ln of merged.keys()) if (ln > maxLine) maxLine = ln;
    if (maxLine > 0 && merged.size === maxLine) {
      const assembled = [];
      let complete = true;
      for (let i = 1; i <= maxLine; i++) {
        if (!merged.has(i)) { complete = false; break; }
        assembled.push(merged.get(i));
      }
      if (complete) {
        const verified = verifyHash(assembled.join("\n"), currentTag);
        if (verified !== undefined) {
          knownByTag.set(currentTag, verified);
          knownByTag.set(`${currentPath}#${currentTag}`, verified);
        }
      }
    }
  };

  for (const line of lines) {
    const hdr = HEADER_RE.exec(line.trim());
    if (hdr) {
      commitIfComplete();
      currentPath = hdr[1].trim();
      currentTag = hdr[2].toUpperCase();
      hasElision = false;
      map = new Map();
      continue;
    }
    if (!map) continue;
    if (line.startsWith("…") || line.startsWith("[Edges]") || line.startsWith("[Certified") || line.startsWith("[ADR]")) {
      hasElision = true;
      continue;
    }
    const num = NUMBERED_LINE_RE.exec(line);
    if (num) {
      map.set(Number(num[1]), num[2]);
    }
  }
  commitIfComplete();
}

function tryRecoverFromDiskOrGit(filePath, expectedTag, gitCache) {
  const missKey = `miss:${filePath}#${expectedTag.toUpperCase()}`;
  if (gitCache.has(missKey)) return undefined;
  const tag = expectedTag.toUpperCase();
  // 1. Live disk check
  if (filePath && existsSync(filePath)) {
    try {
      const norm = normalizeText(readFileSync(filePath, "utf8"));
      const verified = verifyHash(norm, tag);
      if (verified !== undefined) return verified;
    } catch {}
  }
  // 2. Bounded git history check if parent repo exists
  if (!filePath) return undefined;
  let probeDir = dirname(filePath);
  while (probeDir && probeDir !== dirname(probeDir) && !existsSync(probeDir)) {
    probeDir = dirname(probeDir);
  }
  if (!probeDir || !existsSync(probeDir)) return undefined;
  let repoRoot = gitCache.get(probeDir);
  if (repoRoot === undefined) {
    try {
      repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: probeDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      repoRoot = "";
    }
    gitCache.set(probeDir, repoRoot);
  }
  if (!repoRoot || !filePath.startsWith(`${repoRoot}/`)) return undefined;
  const rel = filePath.slice(repoRoot.length + 1);
  try {
    const shas = execFileSync("git", ["log", "-n", "8", "--format=%H", "--", rel], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .map(s => s.trim())
      .filter(Boolean);
    for (const sha of shas) {
      try {
        const blob = execFileSync("git", ["show", `${sha}:${rel}`], { cwd: repoRoot, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
        const verified = verifyHash(normalizeText(blob), tag);
        if (verified !== undefined) return verified;
      } catch {}
    }
  } catch {}
  gitCache.set(missKey, true);
  return undefined;
}

function rewritePatchToTemp(rawInput, pathMap) {
  return rawInput.replace(/^\[([^\]#\r\n]+)#([0-9A-Fa-f]{8})\]\s*$/gm, (match, rawPath, tag) => {
    const mapped = pathMap.get(`${rawPath.trim()}#${tag.toUpperCase()}`) ?? pathMap.get(tag.toUpperCase());
    return mapped ? `[${mapped}#${tag.toUpperCase()}]` : match;
  });
}

async function advanceKnownState(rawInput, resultText, knownByTag, scratchDir, relevantPaths) {
  let match;
  LANDED_ARROW_RE.lastIndex = 0;
  const transitions = [];
  while ((match = LANDED_ARROW_RE.exec(resultText)) !== null) {
    const beforePath = match[1].trim();
    const afterPath = match[3].trim();
    if (relevantPaths && relevantPaths.size > 0 && !relevantPaths.has(beforePath) && !relevantPaths.has(afterPath)) continue;
    transitions.push({
      beforePath,
      beforeTag: match[2].toUpperCase(),
      afterPath,
      afterTag: match[4].toUpperCase(),
    });
  }
  if (transitions.length === 0) return;

  const pathMap = new Map();
  const tempFiles = [];
  for (let i = 0; i < transitions.length; i++) {
    const tr = transitions[i];
    if (knownByTag.has(`${tr.afterPath}#${tr.afterTag}`)) continue;
    const beforeBytes = knownByTag.get(`${tr.beforePath}#${tr.beforeTag}`) ?? knownByTag.get(tr.beforeTag);
    if (beforeBytes === undefined) continue;
    const ext = extname(tr.beforePath) || ".ts";
    const tempFile = join(scratchDir, `adv_${i}_${tr.beforeTag}${ext}`);
    writeFileSync(tempFile, beforeBytes, "utf8");
    pathMap.set(`${tr.beforePath}#${tr.beforeTag}`, tempFile);
    pathMap.set(tr.beforeTag, tempFile);
    tempFiles.push({ tempFile, tr });
  }
  if (tempFiles.length === 0) return;
  try {
    const rewritten = rewritePatchToTemp(rawInput, pathMap);
    await applyPatch({
      cwd: scratchDir,
      patch: rewritten,
      syntaxResolver: async () => ({ diagnostics: [], parseMs: 0 }),
      computeImpactHint: async () => undefined,
      isLspWarm: () => false,
    });
    for (const { tempFile, tr } of tempFiles) {
      const updated = normalizeText(readFileSync(tempFile, "utf8"));
      const verified = verifyHash(updated, tr.afterTag);
      if (verified !== undefined) {
        knownByTag.set(tr.afterTag, verified);
        knownByTag.set(`${tr.afterPath}#${tr.afterTag}`, verified);
      }
    }
  } catch {
    // Best-effort state chaining only.
  }
}

export async function runReplay(options = {}) {
  const rootDir = options.sessionsRoot ?? SESSIONS_ROOT;
  const projectFilter = options.projectFilter ?? process.env.JEITO_REPLAY_PROJECT_FILTER ?? "example-webapp";
  const datePrefix = options.datePrefix ?? process.env.JEITO_REPLAY_DATE_PREFIX ?? "2026-11-29";
  const sessionFiles = collectTargetDateSessions(rootDir, projectFilter, datePrefix);
  if (sessionFiles.length === 0) {
    return {
      skipped: true,
      reason: `No ${datePrefix} ${projectFilter} session JSONL files found under ${rootDir}`,
      sessionsScanned: 0,
      syntaxRefusedTotal: 0,
      syntaxRefusedRecoverable: 0,
      withheldBefore: 0,
      withheldAfter: 0,
      flippedToClean: 0,
      oldCloserAmputationVictims: 0,
      stillRefused: 0,
      multiHunkRefused: 0,
      multiHunkIsolated: 0,
      minusRowErrorsTotal: 0,
      minusRowRecoverable: 0,
      minusRowFlippedToClean: 0,
      minusRowCrispAssertion: 0,
      samples: [],
    };
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "wave-a2-replay-"));
  const gitCache = new Map();
  const report = {
    skipped: false,
    sessionsScanned: sessionFiles.length,
    syntaxRefusedTotal: 0,
    syntaxRefusedRecoverable: 0,
    withheldBefore: 0,
    withheldBeforeAmongRecoverable: 0,
    withheldAfter: 0,
    flippedToClean: 0,
    oldCloserAmputationVictims: 0,
    stillRefused: 0,
    multiHunkRefused: 0,
    multiHunkIsolated: 0,
    avgReplayMs: 0,
    maxReplayMs: 0,
    minusRowErrorsTotal: 0,
    minusRowRecoverable: 0,
    minusRowFlippedToClean: 0,
    minusRowCrispAssertion: 0,
    samples: [],
  };

  let totalReplayMs = 0;
  let replayRuns = 0;

  try {
    for (const sessionFile of sessionFiles) {
      const rawContent = readFileSync(sessionFile, "utf8");
      if (!rawContent.includes("syntax_regression_refused") && !rawContent.includes("'-' rows are not valid")) continue;
      const knownByTag = new Map();
      const partialLinesByKey = new Map();
      const pendingCalls = new Map();
      const rawLines = rawContent.split("\n");
      // Pre-collect file paths referenced by failed edits so state-chaining skips unrelated files.
      const relevantPaths = new Set();
      for (const rawLine of rawLines) {
        if (!rawLine.includes("syntax_regression_refused") && !rawLine.includes("'-' rows are not valid")) continue;
        for (const m of rawLine.matchAll(/\[([^\]#\r\n]+)#([0-9A-Fa-f]{8})\]/g)) {
          if (m[1]) relevantPaths.add(m[1].trim());
        }
      }
      for (const rawLine of rawLines) {
        if (!rawLine.trim()) continue;
        let entry;
        try { entry = JSON.parse(rawLine); } catch { continue; }
        const msg = entry?.message;
        if (!msg) continue;

        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part?.type === "toolCall" && (part.name === "read" || part.name === "write" || part.name === "edit")) {
              pendingCalls.set(part.id, { name: part.name, args: part.arguments ?? {} });
            }
          }
          continue;
        }

        if (msg.role !== "toolResult") continue;
        const call = pendingCalls.get(msg.toolCallId);
        const text = Array.isArray(msg.content) ? msg.content.map(c => c?.text ?? "").join("\n") : "";

        if (msg.toolName === "read" && text) {
          extractReadLineMaps(text, partialLinesByKey, knownByTag);
          continue;
        }

        if (msg.toolName === "write" && !msg.isError && typeof call?.args?.content === "string") {
          const norm = normalizeText(call.args.content);
          const tag = computeTag(norm);
          knownByTag.set(tag, norm);
          if (typeof call.args.path === "string") {
            knownByTag.set(`${call.args.path}#${tag}`, norm);
          }
          continue;
        }

        if (msg.toolName !== "edit" || typeof call?.args?.input !== "string") continue;

        const rawInput = call.args.input;
        const isSyntaxRefused = text.includes("syntax_regression_refused");
        const isMinusRowErr = text.includes("'-' rows are not valid");

        if (!isSyntaxRefused && !isMinusRowErr) {
          if (!msg.isError && text.includes("→")) {
            await advanceKnownState(rawInput, text, knownByTag, scratchDir, relevantPaths);
          }
          continue;
        }

        if (isSyntaxRefused) {
          report.syntaxRefusedTotal++;
          const hadWithheld = WITHHELD_RE.test(text);
          if (hadWithheld) report.withheldBefore++;

          let parsed;
          try { parsed = parsePatch(rawInput); } catch { continue; }
          const sectionTargets = [];
          const pathMap = new Map();
          let anyVictim = false;

          for (let sIdx = 0; sIdx < parsed.sections.length; sIdx++) {
            const sec = parsed.sections[sIdx];
            const tag = sec.tag.toUpperCase();
            let bytes = knownByTag.get(`${sec.path}#${tag}`) ?? knownByTag.get(tag);
            if (bytes === undefined) {
              bytes = tryRecoverFromDiskOrGit(sec.path, tag, gitCache);
              if (bytes !== undefined) {
                knownByTag.set(tag, bytes);
                knownByTag.set(`${sec.path}#${tag}`, bytes);
              }
            }
            if (bytes === undefined) continue;
            if (wouldOldCloserAmputationFire(bytes, sec)) anyVictim = true;
            const ext = extname(sec.path) || ".tsx";
            const tempPath = join(scratchDir, `syn_${replayRuns}_${sIdx}_${tag}${ext}`);
            writeFileSync(tempPath, bytes, "utf8");
            pathMap.set(`${sec.path}#${tag}`, tempPath);
            pathMap.set(tag, tempPath);
            sectionTargets.push({ sec, tempPath, tag });
          }

          if (sectionTargets.length === 0) continue;
          // Only replay sections whose pre-edit bytes we actually recovered.
          const sectionChunks = [];
          const inputLines = rawInput.replace(/\r\n?/g, "\n").split("\n");
          const hdrIndices = [];
          for (let i = 0; i < inputLines.length; i++) {
            const m = HEADER_RE.exec(inputLines[i].trim());
            if (m) hdrIndices.push({ idx: i, path: m[1].trim(), tag: m[2].toUpperCase() });
          }
          for (let i = 0; i < hdrIndices.length; i++) {
            const h = hdrIndices[i];
            const mapped = pathMap.get(`${h.path}#${h.tag}`) ?? pathMap.get(h.tag);
            if (!mapped) continue;
            const end = i + 1 < hdrIndices.length ? hdrIndices[i + 1].idx : inputLines.length;
            const chunk = [`[${mapped}#${h.tag}]`, ...inputLines.slice(h.idx + 1, end)].join("\n");
            sectionChunks.push(chunk);
          }
          if (sectionChunks.length === 0) continue;

          report.syntaxRefusedRecoverable++;
          if (hadWithheld) report.withheldBeforeAmongRecoverable++;

          const t0 = performance.now();
          let replayed;
          try {
            replayed = await applyPatch({ cwd: scratchDir, patch: sectionChunks.join("\n"), computeImpactHint: async () => undefined, isLspWarm: () => false });
          } catch (err) {
            replayed = { text: String(err), details: { status: "error", files: [] } };
          }
          const elapsedMs = performance.now() - t0;
          totalReplayMs += elapsedMs;
          replayRuns++;
          if (elapsedMs > report.maxReplayMs) report.maxReplayMs = elapsedMs;

          const nowRefused = replayed.text.includes("syntax_regression_refused");
          const nowWithheld = nowRefused && WITHHELD_RE.test(replayed.text);
          const hasCulpritLine = replayed.text.includes("Culprit hunk(s):");
          const refusedFiles = (replayed.details?.files ?? []).filter(f => f.reason === "syntax_regression_refused");
          const refusedSectionHunks = refusedFiles.length > 0
            ? Math.max(...refusedFiles.map(f => {
                const matched = sectionTargets.find(t => basename(t.tempPath) === basename(f.path ?? ""));
                return matched ? matched.sec.hunks.length : 1;
              }))
            : Math.max(...sectionTargets.map(t => t.sec.hunks.length));

          if (!nowRefused && replayed.details.status === "success") {
            report.flippedToClean++;
            if (anyVictim) report.oldCloserAmputationVictims++;
          } else if (nowRefused) {
            report.stillRefused++;
            if (nowWithheld) report.withheldAfter++;
            if (refusedSectionHunks >= 2) {
              report.multiHunkRefused++;
              if (hasCulpritLine) report.multiHunkIsolated++;
            }
          }
          if (report.samples.length < 15) {
            report.samples.push({
              session: basename(sessionFile).slice(0, 36),
              file: basename(sectionTargets[0].sec.path),
              hunks: refusedSectionHunks,
              outcome: !nowRefused && replayed.details.status === "success" ? "flipped_clean" : nowRefused ? "refused" : "other_error",
              oldCloserVictim: anyVictim,
              withheldBefore: hadWithheld,
              withheldAfter: nowWithheld,
              culpritIsolated: hasCulpritLine,
              ms: Number(elapsedMs.toFixed(1)),
              culpritLine: replayed.text.split("\n").find(l => l.startsWith("Culprit hunk(s):")) ?? null,
            });
          }
        } else if (isMinusRowErr) {
          report.minusRowErrorsTotal++;
          let parsed;
          try { parsed = parsePatch(rawInput); } catch { continue; }
          const pathMap = new Map();
          for (let sIdx = 0; sIdx < parsed.sections.length; sIdx++) {
            const sec = parsed.sections[sIdx];
            const tag = sec.tag.toUpperCase();
            let bytes = knownByTag.get(`${sec.path}#${tag}`) ?? knownByTag.get(tag);
            if (bytes === undefined) bytes = tryRecoverFromDiskOrGit(sec.path, tag, gitCache);
            if (bytes === undefined) continue;
            const ext = extname(sec.path) || ".ts";
            const tempPath = join(scratchDir, `minus_${report.minusRowRecoverable}_${sIdx}_${tag}${ext}`);
            writeFileSync(tempPath, bytes, "utf8");
            pathMap.set(`${sec.path}#${tag}`, tempPath);
            pathMap.set(tag, tempPath);
          }
          if (pathMap.size === 0) continue;
          report.minusRowRecoverable++;
          try {
            const replayed = await applyPatch({ cwd: scratchDir, patch: rewritePatchToTemp(rawInput, pathMap), computeImpactHint: async () => undefined, isLspWarm: () => false });
            if (replayed.details.status === "success") report.minusRowFlippedToClean++;
            else if (replayed.text.includes("stale_content_assertion")) report.minusRowCrispAssertion++;
          } catch {}
        }
      }
    }
  } finally {
    await shutdownStructuralBlockResolver();
    rmSync(scratchDir, { recursive: true, force: true });
    snapshots.clear?.();
  }

  report.avgReplayMs = replayRuns > 0 ? Number((totalReplayMs / replayRuns).toFixed(2)) : 0;
  report.maxReplayMs = Number(report.maxReplayMs.toFixed(2));
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const report = await runReplay();
  console.log(JSON.stringify(report, null, 2));
  if (!report.skipped && report.withheldAfter > 0) {
    console.error(`FAIL: ${report.withheldAfter} replayed syntax refusal(s) still had budget-withheld diagnostics!`);
    process.exit(1);
  }
}
