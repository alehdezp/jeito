// Zero-DSL `<15ms` inline guardrails for `edit` & `write`:
// 1. `[contract-shift]` — direct `localStorage`/`sessionStorage` replaced/guarded by a callback.
// 2. `[complexity-ratchet]` — `useEffect` / `useRef` hook accretion jump on JS/TS/JSX/TSX edits.
// 3. `[doc-claim-broken]` — missing workspace repo paths referenced in edited/written `.md` files.

import { existsSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

import { isTestLikePath, JS_TS_EXTS } from "./edges-footer.ts";
import { detectProjectRoot } from "./project-root.ts";
import { blankOutStringsAndComments } from "./source-mask.ts";
import { stripCommentsPreserveLines } from "./state-map.ts";
import { checkShapeProprioceptionNote } from "./shape-proprioception.ts";

const LOCAL_STORAGE_CALL_RE = /\blocalStorage\.(?:getItem|setItem|removeItem)\s*\(/g;
const SESSION_STORAGE_CALL_RE = /\bsessionStorage\.(?:getItem|setItem|removeItem)\s*\(/g;
const STORAGE_CALLBACK_RE = /\b(?:getLocal[A-Za-z0-9_]*|setLocal[A-Za-z0-9_]*|deleteLocal[A-Za-z0-9_]*|removeLocal[A-Za-z0-9_]*|storage\.[A-Za-z0-9_]+)\s*\(/g;

const USE_EFFECT_RE = /\buseEffect\s*\(/g;
const USE_REF_RE = /\buseRef\s*(?:<[^;\n{}]*>)?\s*\(/g;

const RECOGNIZED_DOC_PATH_EXTS = new Set([
  ".md", ".mdx", ".markdown", ".txt",
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".pyi", ".rs", ".go", ".java", ".kt", ".rb", ".php", ".cs", ".cpp", ".cc", ".c", ".h", ".hpp", ".swift", ".scala",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".sql", ".sh", ".bash", ".zsh", ".css", ".scss", ".less", ".html", ".htm", ".xml", ".svg", ".csv", ".proto", ".graphql", ".gql", ".tf",
]);

const PLACEHOLDER_SEGMENT_RE = /^(?:path|to|your|your[_-].+|example|examples|foo|bar|baz|my[_-].+|placeholder|sample|dummy|xxx|\.{3})$/i;
const GLOB_OR_PLACEHOLDER_RE = /[*?<>{}$\[\]]|\.{3}|YOUR_|REPLACE_ME/i;
const URL_SCHEME_RE = /^(?:https?|mailto|ftp|tel|data|javascript|file|ws|wss|node|urn):/i;
const BARE_PATH_RE = /(?<![A-Za-z0-9_/@:.-])((?:\.\.?\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:md|mdx|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|rs|go|json|ya?ml|toml|sql))(?=$|[\s)`"',;:.!?\]])/gi;

function countMatches(re: RegExp, text: string): number {
  re.lastIndex = 0;
  let count = 0;
  while (re.exec(text) !== null) count++;
  return count;
}

function isStorageGuardedByCallback(strippedCode: string, storageName: "localStorage" | "sessionStorage"): boolean {
  // Ternary branch: `cond ? getLocalOrder(...) : localStorage.getItem(...)`
  // (where a stubbed truthy callback returning undefined bypasses direct storage fallback!)
  const ternaryRe = new RegExp(
    `\\?[^:\\n;]*\\b(?:getLocal\\w*|setLocal\\w*|deleteLocal\\w*|removeLocal\\w*|storage\\.\\w+)\\s*\\([^:\\n;]*:[^;\\n]*\\b${storageName}\\.(?:getItem|setItem|removeItem)\\s*\\(`,
  );
  if (ternaryRe.test(strippedCode)) return true;

  // If-else guard: `if (typeof getLocalOrder === 'function') { ... } else { localStorage.getItem(...) }`
  const ifBranchRe = new RegExp(
    `\\bif\\s*\\([^)\\n]*\\b(?:getLocal\\w*|setLocal\\w*|deleteLocal\\w*|removeLocal\\w*|storage\\.\\w+)[^)\\n]*\\)[\\s\\S]{0,220}\\b${storageName}\\.(?:getItem|setItem|removeItem)\\s*\\(`,
  );
  if (ifBranchRe.test(strippedCode)) {
    // Do not flag explicit nullish/logical fallback `getLocalOrder(...) ?? localStorage.getItem(...)`
    const nullishFallbackRe = new RegExp(
      `\\b(?:getLocal\\w*|storage\\.\\w+)\\s*\\([^\\n;]*\\)\\s*(?:\\?\\?|\\|\\|)\\s*${storageName}\\.(?:getItem|setItem|removeItem)\\s*\\(`,
    );
    if (!nullishFallbackRe.test(strippedCode)) return true;
  }
  return false;
}

/**
 * `<5ms` factual notice when an edit to an existing file removes or guards direct
 * `localStorage.*` / `sessionStorage.*` access while introducing a prop/context callback.
 */
export function checkContractShiftNote(filePath: string, beforeText: string, afterText: string): string | undefined {
  if (!beforeText || !afterText || beforeText === afterText) return undefined;
  const ext = extname(filePath).toLowerCase();
  if (!JS_TS_EXTS.has(ext) || isTestLikePath(filePath)) return undefined;
  if (!beforeText.includes("localStorage") && !beforeText.includes("sessionStorage")) return undefined;

  const beforeStripped = stripCommentsPreserveLines(beforeText, ext);
  const afterStripped = stripCommentsPreserveLines(afterText, ext);

  const beforeLocal = countMatches(LOCAL_STORAGE_CALL_RE, beforeStripped);
  const afterLocal = countMatches(LOCAL_STORAGE_CALL_RE, afterStripped);
  const beforeSession = countMatches(SESSION_STORAGE_CALL_RE, beforeStripped);
  const afterSession = countMatches(SESSION_STORAGE_CALL_RE, afterStripped);
  if (beforeLocal === 0 && beforeSession === 0) return undefined;

  const beforeCallbacks = countMatches(STORAGE_CALLBACK_RE, beforeStripped);
  const afterCallbacks = countMatches(STORAGE_CALLBACK_RE, afterStripped);
  if (afterCallbacks <= beforeCallbacks) return undefined;

  const localAffected = beforeLocal > 0 && (
    afterLocal < beforeLocal
    || (isStorageGuardedByCallback(afterStripped, "localStorage") && !isStorageGuardedByCallback(beforeStripped, "localStorage"))
  );
  const sessionAffected = beforeSession > 0 && (
    afterSession < beforeSession
    || (isStorageGuardedByCallback(afterStripped, "sessionStorage") && !isStorageGuardedByCallback(beforeStripped, "sessionStorage"))
  );

  if (!localAffected && !sessionAffected) return undefined;

  const storageLabel = localAffected && sessionAffected
    ? "localStorage/sessionStorage"
    : localAffected
      ? "localStorage"
      : "sessionStorage";
  return `[contract-shift] Direct storage access (${storageLabel}) was replaced by a callback; verify callers/locked tests passing stubbed functions (e.g. vi.fn() -> undefined) still fall back to storage as expected.`;
}

/**
 * `<5ms` factual notice when an edit grows React `useEffect` (`>=4 && delta >= +2`)
 * or `useRef` (`delta >= +4`) counts in an existing JS/TS/JSX/TSX file.
 */
export function checkComplexityRatchetNote(filePath: string, beforeText: string, afterText: string): string | undefined {
  if (!beforeText || !afterText || beforeText === afterText) return undefined;
  const ext = extname(filePath).toLowerCase();
  if (!JS_TS_EXTS.has(ext) || isTestLikePath(filePath)) return undefined;
  if (!afterText.includes("useEffect") && !afterText.includes("useRef")) return undefined;

  const beforeMasked = blankOutStringsAndComments(beforeText, ext);
  const afterMasked = blankOutStringsAndComments(afterText, ext);

  const beforeEffects = countMatches(USE_EFFECT_RE, beforeMasked);
  const afterEffects = countMatches(USE_EFFECT_RE, afterMasked);
  const beforeRefs = countMatches(USE_REF_RE, beforeMasked);
  const afterRefs = countMatches(USE_REF_RE, afterMasked);

  const effectsTriggered = afterEffects >= 4 && (afterEffects - beforeEffects) >= 2;
  const refsTriggered = (afterRefs - beforeRefs) >= 4;
  if (!effectsTriggered && !refsTriggered) return undefined;

  const grew: string[] = [];
  if (effectsTriggered) grew.push(`useEffect ${beforeEffects} -> ${afterEffects}`);
  if (refsTriggered) grew.push(`useRef ${beforeRefs} -> ${afterRefs}`);

  return `[complexity-ratchet] Hook count grew (${grew.join(", ")}); prefer render-phase derived state over state-mirroring effects, while keeping genuinely distinct imperative DOM lifecycles separate.`;
}

function stripFencedCodeBlocks(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const ch = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (!inFence) out.push(rawLine);
  }
  return out;
}

function normalizeCandidateRepoPath(raw: string, allowRelativeDot: boolean): string | undefined {
  let token = raw.trim().replace(/^['"<(]+|['">)]+$/g, "");
  if (!token) return undefined;
  if (token.startsWith("#") || token.startsWith("/") || token.startsWith("@") || token.startsWith("~")) return undefined;
  if (URL_SCHEME_RE.test(token)) return undefined;
  if (GLOB_OR_PLACEHOLDER_RE.test(token)) return undefined;

  // Strip Markdown #anchor, ?query, and :line / ::Symbol suffixes
  token = token.split("#")[0]!.split("?")[0]!;
  token = token.replace(/::[A-Za-z0-9_./-]+$/, "").replace(/:\d+(?:(?:\.\.|-)\d+)?$/, "");
  if (!token) return undefined;

  // Require at least one `/` (for backtick/bare paths) unless it's a Markdown link target
  if (!allowRelativeDot && !token.includes("/")) return undefined;
  if (/\s/.test(token)) return undefined;

  const ext = extname(token).toLowerCase();
  if (!ext || !RECOGNIZED_DOC_PATH_EXTS.has(ext)) return undefined;

  const segments = token.split("/").filter(Boolean);
  if (segments.length === 0) return undefined;
  const first = segments[0]!;
  // Skip domain-like paths (`example.com/a/b.json`, `github.com/org/repo.md`)
  if (first !== "." && first !== ".." && !first.startsWith(".") && /\.[A-Za-z]{2,}$/.test(first)) return undefined;
  // Skip common placeholder prefixes (`path/to/file.md`, `example/foo.ts`, `your-dir/x.md`)
  if (segments.some(seg => PLACEHOLDER_SEGMENT_RE.test(seg))) return undefined;

  return token;
}

function isContainedInRoot(root: string, absPath: string): boolean {
  const rel = relative(root, absPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function repoPathExists(candidate: string, docDir: string, projectRoot: string, cwd: string): boolean {
  const bases = [docDir, projectRoot, cwd];
  for (const base of bases) {
    const abs = resolve(base, candidate);
    if (!isContainedInRoot(projectRoot, abs)) continue;
    if (existsSync(abs)) return true;
  }
  return false;
}

/**
 * `<5ms` zero-subprocess check for missing repo paths in edited/written `.md` files inside a git repo.
 * Ignores fenced code blocks, URLs, globs, placeholders (`<...>`), and untouched lines on `edit`.
 */
export function checkBrokenDocRepoPaths(params: {
  cwd: string;
  absolutePath: string;
  display: string;
  text: string;
  beforeText?: string;
  mode: "edit" | "write";
}): string | undefined {
  const { cwd, absolutePath, display, text, beforeText, mode } = params;
  if (!/\.(?:md|mdx)$/i.test(absolutePath) || !text.trim()) return undefined;

  const proj = detectProjectRoot(absolutePath);
  if (!proj.markers.includes(".git") && !existsSync(join(proj.root, ".git"))) return undefined;

  const afterLines = stripFencedCodeBlocks(text).slice(0, 400);
  let targetLines = afterLines;
  if (mode === "edit" && typeof beforeText === "string" && beforeText.length > 0) {
    const beforeSet = new Set(stripFencedCodeBlocks(beforeText).map(l => l.trim()));
    targetLines = afterLines.filter(l => {
      const t = l.trim();
      return t.length > 0 && !beforeSet.has(t);
    });
  }
  if (targetLines.length === 0) return undefined;

  const docDir = dirname(absolutePath);
  const checked = new Set<string>();
  const broken: string[] = [];

  const testCandidate = (raw: string, allowRelativeDot: boolean) => {
    if (broken.length >= 3) return;
    const cand = normalizeCandidateRepoPath(raw, allowRelativeDot);
    if (!cand || checked.has(cand)) return;
    checked.add(cand);
    if (!repoPathExists(cand, docDir, proj.root, cwd)) {
      broken.push(cand);
    }
  };

  for (const line of targetLines) {
    if (broken.length >= 3) break;
    // 1. Markdown links: `[label](target)`
    for (const m of line.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
      testCandidate(m[1]!, true);
    }
    // 2. Backticked paths: `` `dir/file.ext` ``
    for (const m of line.matchAll(/`([^`\n]{3,200})`/g)) {
      testCandidate(m[1]!, false);
    }
    // 3. Bare relative paths in prose/frontmatter (URLs, links, and backticks stripped first)
    const stripped = line
      .replace(/https?:\/\/[^\s)]+/gi, " ")
      .replace(/\[[^\]]+\]\([^)\s]+\)/g, " ")
      .replace(/`[^`\n]*`/g, " ");
    BARE_PATH_RE.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = BARE_PATH_RE.exec(stripped)) !== null) {
      testCandidate(bm[1]!, false);
      if (broken.length >= 3) break;
    }
  }

  if (broken.length === 0) return undefined;
  return `[doc-claim-broken] ${display}: repo path(s) not found: ${broken.join(", ")}`;
}

/** Collect all triggered `<15ms` inline guardrail notes for an `edit` operation. */
export function computeInlineEditGuardrailNotes(params: {
  cwd: string;
  absolutePath: string;
  display: string;
  beforeText: string;
  afterText: string;
  sessionId?: string;
}): string[] {
  const notes: string[] = [];
  const contractNote = checkContractShiftNote(params.absolutePath, params.beforeText, params.afterText);
  if (contractNote) notes.push(contractNote);
  const ratchetNote = checkComplexityRatchetNote(params.absolutePath, params.beforeText, params.afterText);
  if (ratchetNote) notes.push(ratchetNote);
  const shapeNote = checkShapeProprioceptionNote({
    filePath: params.absolutePath,
    display: params.display,
    beforeText: params.beforeText,
    afterText: params.afterText,
    mode: "edit",
    sessionId: params.sessionId,
  });
  if (shapeNote) notes.push(shapeNote);
  const docNote = checkBrokenDocRepoPaths({
    cwd: params.cwd,
    absolutePath: params.absolutePath,
    display: params.display,
    text: params.afterText,
    beforeText: params.beforeText,
    mode: "edit",
  });
  if (docNote) notes.push(docNote);
  return notes;
}

/** Collect all triggered `<15ms` inline guardrail notes for a `write` operation. */
export function computeInlineWriteGuardrailNotes(params: {
  cwd: string;
  absolutePath: string;
  display: string;
  beforeText: string;
  afterText: string;
  sessionId?: string;
}): string[] {
  const notes: string[] = [];
  if (params.beforeText) {
    const contractNote = checkContractShiftNote(params.absolutePath, params.beforeText, params.afterText);
    if (contractNote) notes.push(contractNote);
    const ratchetNote = checkComplexityRatchetNote(params.absolutePath, params.beforeText, params.afterText);
    if (ratchetNote) notes.push(ratchetNote);
  }
  const shapeNote = checkShapeProprioceptionNote({
    filePath: params.absolutePath,
    display: params.display,
    beforeText: params.beforeText,
    afterText: params.afterText,
    mode: "write",
    sessionId: params.sessionId,
  });
  if (shapeNote) notes.push(shapeNote);
  const docNote = checkBrokenDocRepoPaths({
    cwd: params.cwd,
    absolutePath: params.absolutePath,
    display: params.display,
    text: params.afterText,
    beforeText: params.beforeText || undefined,
    mode: "write",
  });
  if (docNote) notes.push(docNote);
  return notes;
}
