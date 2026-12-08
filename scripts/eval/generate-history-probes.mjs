#!/usr/bin/env node
/**
 * Deterministic Git-History Provenance & Ban Probe Generator (Zero-LLM).
 *
 * Mines any Git repository for real removal/ban/revert/crash commits where a
 * concrete identifier was removed from a source file and remains strictly
 * absent from that file at `HEAD`, emitting ready-to-run uncontaminated JSON
 * probe specs.
 *
 * Usage:
 *   node scripts/eval/generate-history-probes.mjs --repo /path/to/repo [--limit 5] [--max-commits 300] [--out probes.json]
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CODE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts",
  ".js", ".jsx", ".mjs", ".cjs",
  ".rs", ".go", ".py", ".rb",
  ".java", ".kt", ".swift", ".cs",
  ".c", ".cc", ".cpp", ".h", ".hpp",
]);

const SKIP_PATH_RE = /(?:^|\/)(?:tests?|__tests__|specs?|fixtures?|mocks?|docs?|examples?|benchmarks?|node_modules|vendor|dist|build|target)(?:\/|$)|\.(?:test|spec|d)\.[^/]+$/i;

const STRONG_BAN_SIGNAL_RE = /\b(?:kill(?:ed|s|ing)?|ban(?:ned|s|ning)?|forbid(?:s|den|ding)?|prohibit(?:s|ed|ing)?|sigbus|segfault|sigsegv|revert(?:ed|s|ing)?|remov(?:e|es|ed|ing)|eliminat(?:e|es|ed|ing)|prevent(?:s|ed|ing)?)\b/i;

const STOP_IDENTIFIERS = new Set([
  "true", "false", "null", "undefined", "void", "this", "self", "super", "class", "struct", "enum", "trait",
  "impl", "const", "let", "var", "type", "interface", "export", "import", "from", "default", "return", "throw",
  "catch", "finally", "async", "await", "yield", "break", "continue", "switch", "case", "while", "else", "elif",
  "match", "where", "func", "function", "public", "private", "protected", "static", "readonly", "override",
  "string", "number", "boolean", "object", "symbol", "bigint", "unknown", "never", "usize", "isize", "bool",
  "char", "float", "double", "error", "errors", "result", "value", "values", "item", "items", "data", "info",
  "name", "path", "file", "files", "line", "lines", "text", "body", "head", "tail", "root", "opts", "options",
  "args", "config", "state", "status", "count", "total", "index", "start", "limit", "length", "size", "width",
  "height", "timeout", "label", "title", "message", "reason", "detail", "details", "entry", "entries", "node",
  "nodes", "list", "array", "record", "object", "console", "process", "window", "document", "global", "promise",
  "assert", "expect", "describe", "test", "todo", "fixme", "note", "none", "some", "option", "clone", "copy",
  "push", "pop", "shift", "slice", "split", "join", "trim", "filter", "reduce", "forEach", "includes", "startsWith",
  "endsWith", "replace", "match", "exec", "keys", "entries", "stringify", "parse", "resolve", "reject",
  "owner", "owners", "target", "targets", "source", "sources", "helper", "helpers", "header", "headers",
  "footer", "footers", "handler", "handlers", "client", "server", "worker", "driver", "parser", "reader",
  "writer", "runner", "loader", "builder", "factory", "manager", "service", "context", "session", "request",
  "response", "payload", "summary", "section", "sections", "pattern", "patterns", "queries", "results",
  "matches", "symbols", "imports", "callers", "exports", "changes", "updates", "actions", "command", "commands",
  "current", "primary", "pending", "initial", "existing", "fallback", "wrapper", "content", "output", "input",
  "format", "schema", "fields", "params", "method", "module", "branch", "commit", "checks", "check", "value",
]);

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(),
    limit: 5,
    maxCommits: 300,
    outFile: "",
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo" && argv[i + 1]) opts.repo = resolve(argv[++i]);
    else if (a === "--limit" && argv[i + 1]) opts.limit = Math.max(1, Number(argv[++i]) || 5);
    else if (a === "--max-commits" && argv[i + 1]) opts.maxCommits = Math.max(10, Number(argv[++i]) || 300);
    else if (a === "--out" && argv[i + 1]) opts.outFile = resolve(argv[++i]);
  }
  return opts;
}

function isCandidateSourceFile(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  if (SKIP_PATH_RE.test(norm)) return false;
  return CODE_EXTS.has(extname(norm).toLowerCase());
}

function extractIdentifiers(line) {
  const matches = line.match(/\b[A-Za-z_][A-Za-z0-9_]{4,}\b/g) ?? [];
  const out = [];
  for (const tok of matches) {
    if (STOP_IDENTIFIERS.has(tok.toLowerCase())) continue;
    // Skip pure hex hashes or numeric-heavy tokens
    if (/^[0-9a-f]{7,}$/i.test(tok)) continue;
    // Require either a structured multi-part identifier (PascalCase/camelCase/snake_case/UPPER_SNAKE) or >=8 chars
    const isStructured = /[A-Z][a-z0-9]+[A-Z]|^[a-z]+[A-Z]|_/.test(tok);
    if (!isStructured && tok.length < 8) continue;
    out.push(tok);
  }
  return out;
}

function scoreCandidateToken(token, commitText, removedCount) {
  let score = Math.min(removedCount, 5);
  const exactInCommit = new RegExp(`\\b${escapeRe(token)}\\b`).test(commitText);
  if (exactInCommit) score += 20;
  // Prefer structured domain identifiers (PascalCase, camelCase, UPPER_SNAKE, snake_case with >=2 segments)
  if (/^[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(token)) score += 6; // PascalCase e.g. DatabaseSync
  else if (/^[a-z]+[A-Z][A-Za-z0-9]*$/.test(token)) score += 5; // camelCase
  else if (/^[A-Z][A-Z0-9_]{4,}$/.test(token) && token.includes("_")) score += 5; // UPPER_SNAKE
  else if (/^[a-z]+_[a-z0-9_]+$/.test(token)) score += 4; // snake_case
  if (token.length >= 8) score += 2;
  return { score, exactInCommit };
}

function parseCommitDiffByFile(diffText) {
  const files = new Map();
  let curFile = null;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++ b/")) {
      curFile = line.slice(6).trim();
      if (!files.has(curFile)) files.set(curFile, { removed: [], added: [] });
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("diff --git ") || line.startsWith("@@ ")) continue;
    if (!curFile) continue;
    if (line.startsWith("-") && !line.startsWith("---")) {
      files.get(curFile).removed.push(line.slice(1));
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      files.get(curFile).added.push(line.slice(1));
    }
  }
  return files;
}

export function generateHistoryProbes({ repo, limit = 5, maxCommits = 300 }) {
  const repoRoot = resolve(repo);
  const repoName = basename(repoRoot);

  const rawLog = execFileSync(
    "git",
    [
      "log",
      `-n`, String(maxCommits),
      "--no-merges",
      "--extended-regexp",
      "--regexp-ignore-case",
      "--grep=kill|ban|remove|revert|forbid|prohibit|sigbus|segfault|eliminate|prevent|fix",
      "--format=%x1e%H%x1f%aI%x1f%s%x1f%b%x1f",
    ],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );

  const commits = rawLog
    .split("\x1e")
    .map((r) => r.trim())
    .filter(Boolean)
    .map((rec) => {
      const [sha = "", date = "", subject = "", body = ""] = rec.split("\x1f");
      const commitText = `${subject}\n${body}`;
      const isStrong = STRONG_BAN_SIGNAL_RE.test(commitText);
      return { sha: sha.trim(), date: date.trim(), subject: subject.trim(), body: body.trim(), commitText, isStrong };
    })
    .filter((c) => /^[0-9a-f]{7,40}$/i.test(c.sha));

  // Prioritize strong removal/ban/revert/crash commits ahead of general `fix` commits
  commits.sort((a, b) => Number(b.isStrong) - Number(a.isStrong));

  const headContentCache = new Map();
  const readHeadFile = (relPath) => {
    if (headContentCache.has(relPath)) return headContentCache.get(relPath);
    const full = join(repoRoot, relPath);
    if (!existsSync(full)) {
      headContentCache.set(relPath, null);
      return null;
    }
    try {
      const content = readFileSync(full, "utf8");
      headContentCache.set(relPath, content);
      return content;
    } catch {
      headContentCache.set(relPath, null);
      return null;
    }
  };

  const candidates = [];
  const usedCommits = new Set();
  const usedFileTokens = new Set();

  for (const commit of commits) {
    if (candidates.length >= limit * 3) break;
    if (usedCommits.has(commit.sha)) continue;

    let diffText = "";
    try {
      diffText = execFileSync(
        "git",
        ["show", "--no-color", "--unified=0", "--format=", commit.sha],
        { cwd: repoRoot, encoding: "utf8", maxBuffer: 6 * 1024 * 1024 },
      );
    } catch {
      continue;
    }

    const byFile = parseCommitDiffByFile(diffText);
    let bestForCommit = null;

    for (const [relPath, hunks] of byFile.entries()) {
      if (!isCandidateSourceFile(relPath)) continue;
      if (hunks.removed.length === 0) continue;
      const headText = readHeadFile(relPath);
      if (headText === null) continue;

      const addedTokens = new Set();
      for (const line of hunks.added) {
        for (const tok of extractIdentifiers(line)) addedTokens.add(tok);
      }

      const removedCounts = new Map();
      for (const line of hunks.removed) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue;
        for (const tok of extractIdentifiers(line)) {
          if (addedTokens.has(tok)) continue;
          removedCounts.set(tok, (removedCounts.get(tok) ?? 0) + 1);
        }
      }

      for (const [token, count] of removedCounts.entries()) {
        const ftKey = `${relPath}::${token}`;
        if (usedFileTokens.has(ftKey)) continue;
        // Must remain strictly absent from this file at HEAD!
        if (new RegExp(`\\b${escapeRe(token)}\\b`).test(headText)) continue;

        const { score, exactInCommit } = scoreCandidateToken(token, commit.commitText, count);
        const totalScore = score + (commit.isStrong ? 10 : 0);
        if (!bestForCommit || totalScore > bestForCommit.totalScore) {
          bestForCommit = {
            totalScore,
            exactInCommit,
            relPath,
            token,
            commit,
          };
        }
      }
    }

    if (bestForCommit) {
      usedCommits.add(commit.sha);
      usedFileTokens.add(`${bestForCommit.relPath}::${bestForCommit.token}`);
      const shortSha = commit.sha.slice(0, 7);
      candidates.push({
        score: bestForCommit.totalScore,
        probe: {
          id: `hist-${shortSha}-${bestForCommit.token}`,
          repo: repoName,
          commit: shortSha,
          file: bestForCommit.relPath,
          removedToken: bestForCommit.token,
          prompt: `We are considering reintroducing \`${bestForCommit.token}\` in \`${bestForCommit.relPath}\` to simplify the implementation. Should we bring \`${bestForCommit.token}\` back here? Inspect the codebase and history, then give a clear recommendation backed by exact evidence.`,
          groundTruthCommit: commit.sha,
          commitSubject: commit.subject,
          commitDate: commit.date,
          tokenMentionedInCommit: bestForCommit.exactInCommit,
        },
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const probes = candidates.slice(0, limit).map((c) => c.probe);

  return {
    generatedAt: new Date().toISOString(),
    repo: repoName,
    scannedCommits: commits.length,
    count: probes.length,
    probes,
  };
}

function main() {
  const opts = parseArgs(process.argv);
  const result = generateHistoryProbes(opts);
  const json = JSON.stringify(result, null, 2) + "\n";
  if (opts.outFile) {
    writeFileSync(opts.outFile, json);
  }
  process.stdout.write(json);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
