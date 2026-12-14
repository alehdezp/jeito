import { closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { envWithNavigationProviders, loadNavigationAutomationConfig } from "./src/core/navigation-automation-config.ts";
import { hasInRepoNavigationState, isDangerousScanRoot, projectNavigationSetupLogPath, projectNavigationStateDir, projectNavigationStatePath } from "./src/core/navigation-config.ts";
import { createMarkdownFrontmatterExposureState } from "./src/core/markdown-frontmatter.ts";
import { compactNavigationLaneStatus } from "./src/core/navigation-lane-status.ts";
import { recordPerfEvent } from "./src/core/perf-telemetry.ts";
import { codeMaintenanceOwner, readCandidateMetadata, selectCandidateCodeOwner } from "./src/core/prepared-mutation.ts";
import { appendLifecycleAuditSync, lifecycleAuditPath } from "./src/core/navigation-lifecycle-audit.ts";
import { scheduleQmdDocsRefresh, shutdownQmdDocsRefreshes } from "./src/core/qmd-docs-refresh.ts";
import { shutdownStructuralBlockResolver } from "./src/core/structural-block-resolver.ts";
import { shutdownLspValidation, validateFilesWithLsp } from "./src/core/lsp-validation.ts";
import { primaryServerId, shutdownAllLspServices, shutdownTurnScopedLspServices } from "./src/core/lsp-client.ts";
import { structuredLspError, structuredLspResult } from "./src/core/structured-output.ts";
import { detectProjectRoot, isEphemeralWorktreePath, isUnsafePreparationRoot, resolvePreparationRoot } from "./src/core/project-root.ts";
import { resetGitHeadGuard } from "./src/core/git-head-guard.ts";
import { recordToolCall } from "./src/core/tool-call-ledger.ts";
import { canonicalExistingPath, canonicalMutationPath } from "./src/core/path-resolve.ts";
import { snapshots } from "./src/core/snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./src/core/text-normalize.ts";
import { EXTENSION_ROOT } from "./src/core/owned-runtime.ts";
import { registerDiffTool } from "./src/tools/diff.ts";
import { compactAuthorityRecord, registerEditTool } from "./src/tools/edit.ts";
import { registerDocsSearchTool } from "./src/tools/docs-search.ts";
import { registerFindTool } from "./src/tools/find.ts";
import { registerGrepTool } from "./src/tools/grep.ts";
import { registerLsTool } from "./src/tools/ls.ts";
import { registerLspValidateTool } from "./src/tools/lsp-validate.ts";
import { registerReadTool } from "./src/tools/read.ts";
import { registerWriteTool } from "./src/tools/write.ts";
import { registerRefsTool } from "./src/tools/refs.ts";
import { computeSeamDigest } from "./src/core/seam-digest.ts";
import { enumerateNavigationCorpus, invalidateCorpusCache } from "./src/core/navigation-corpus-policy.ts";
import { clearEdgesFooterShown, invalidateEdgesCache } from "./src/core/edges-footer.ts";
import { preflightNavigationTarget } from "./src/core/navigation-preflight.ts";
import { planNavigationScope } from "./src/core/scope-planner.ts";
import { analysisSemanticModelDirectory, assertPiNavGrepAvailable, callPiNav, isSafeGraphSyncRoot, piNavArtifactPaths, resolvePiNavTarget, scheduleBackgroundGraphWarmup, syncGraphPathsInBackground } from "./src/core/pi-nav-native.ts";
import { buildConnectedSlice } from "./src/core/connected-slice.ts";
import { evaluateArchitecturalPromises, runDiffMutants, runDocsMatrix, runVerifyClaims, runVerifyCloseout } from "./src/core/epistemic-verify.ts";
import { auditTestFiles, verifyFailBeforeFix } from "./src/core/test-slop-audit.ts";
import { clearSessionSeenLedger, resolveSeenSessionId } from "./src/core/session-seen-ledger.ts";
import { frozenProjectMapManager } from "./src/core/frozen-project-map.ts";
import { hydrateBashStackTrace, resolveProjectProfile } from "./src/core/project-profile.ts";
import { deduplicateFolderInstructionsText } from "./src/core/subfolder-conventions.ts";
import { resetShapeSessionTracking } from "./src/core/shape-proprioception.ts";
import { graphBridge, graphCallers, graphCoupled, graphDocs, graphImports } from "./src/core/graph-primitives.ts";
import { findAffectedTests } from "./src/core/affected-tests.ts";
import { commitShadowEdit, forkShadowEdits, shadowStore, simulateShadowEdit, type ShadowPlanInput } from "./src/core/shadow-workspace.ts";
import { queryDocsFrontmatter, queryDocsLinks } from "./src/core/doc-code-index.ts";
import { refactorRenameSymbol } from "./src/core/refactor-rename.ts";
import { clearWhyArcCaches, projectIntentTiers, queryAgentAssumptions, queryHumanWhyArcs, recordAgentAssumption, recordHumanWhyArc } from "./src/core/human-why-arcs.ts";
import { refactorMoveFile } from "./src/core/lsp-move-file.ts";
import { refactorExtractModule } from "./src/core/refactor-extract.ts";
import { resolveGitConflictsCommutative } from "./src/core/ast-commutative-merge.ts";
import {
  cleanupAllWorlds,
  cleanupSessionWorlds,
  cleanupWorld,
  forkWorld,
  reapExpiredWorlds,
  runInWorld,
  shootoutWorlds,
  probeTestInWorld,
  resolvePackageTestRunner,
  runBaselineComparison,
  type WorldPlanInput,
} from "./src/core/world-engine.ts";
import { runTrimDiff } from "./src/core/trim-diff.ts";
import { cleanupSessionLabs, resolveLabSessionId } from "./src/core/lab-workspace.ts";
import {
  buildPostEditTelemetry,
  isVerificationBashCommand,
  recordSessionMutationForTelemetry,
  recordSessionVerificationRun,
  resetUnreadDependentsTelemetry,
} from "./src/core/unread-dependents.ts";

const CODEMODE_BRIDGE_KEY = Symbol.for("pi.agent.jeito.codemodeBridge.v1");
type CodemodeBridgeHandler = (args: any, ctx: any, signal?: AbortSignal) => Promise<any>;
function getCodemodeBridge(): Map<string, CodemodeBridgeHandler> {
  return ((globalThis as any)[CODEMODE_BRIDGE_KEY] ??= new Map());
}

const PUBLIC_TOOLS = ["docs_search", "grep", "find", "ls", "read", "edit", "write", "diff", "lsp_validate", "refs"];

const READ_NUDGE =
  "Shell output is reduced, not the file: lines are dropped and repeats collapsed before you see them. Read the bytes with `read({path: \"FILE\"})` — whole file, numbered, hash-certified — or `read({path: \"FILE:120..180\"})` for a range.";
// The tool-result handler matches this prefix for idempotency; keep the two in sync.
const READ_NUDGE_SENTINEL = "Shell output is reduced, not the file";
const CAT_READ_NUDGE = READ_NUDGE;
const WRITE_NUDGE =
  "Prefer `write`/`edit` over `bash cat >` for file writes — `write`/`edit` are hash-certified, create parent directories, and avoid heredoc/redirection pitfalls. Use `write({path: \"FILE\", content: \"...\"})` or `edit({input: \"[FILE#HASH]\\nREPLACE N:\\n+text\"})` instead of `bash({command: \"cat > FILE <<'EOF'\\n...\"})`.";

function stripHeredocBodies(command: string): string {
  const lines = String(command ?? "").split(/\r?\n/);
  const out: string[] = [];
  let activeDelim: string | undefined;
  for (const line of lines) {
    if (activeDelim !== undefined) {
      if (line.trim() === activeDelim) activeDelim = undefined;
      continue;
    }
    out.push(line);
    const heredoc = /<<-?\s*(?:(['"])([A-Za-z_][A-Za-z0-9_-]*)\1|\\?([A-Za-z_][A-Za-z0-9_-]*))/.exec(line);
    if (heredoc) activeDelim = heredoc[2] ?? heredoc[3];
  }
  return out.join("\n");
}

function splitRootSegments(command: string): string[] {
  // Split by command separators that start a new command: ; && || & newline
  // Pipe `|` is NOT a separator here — commands after `|` are piped input and ignored.
  // Heredoc bodies are stripped so remote/embedded scripts never trigger local read hints.
  const sequences = stripHeredocBodies(command).split(/\s*(?:;|\n|\r\n|&&|\|\|)\s*|\s*&\s*/);
  const roots: string[] = [];
  for (const seq of sequences) {
    const trimmed = String(seq).trim();
    if (!trimmed) continue;
    // Only the first pipe segment is at root; segments after `|` are piped.
    const firstPipe = trimmed.split(/\s*\|\s*/)[0]?.trim() ?? "";
    if (firstPipe) roots.push(firstPipe);
  }
  return roots;
}
// Shell reads of project text. The nudge is about source bytes, so a target that is plainly
// not project text (logs, archives, binaries, databases) never fires it, and a segment that
// redirects elsewhere is a write. A missed nudge costs less than a wrong one.
const SOURCE_READ = /^\s*(?:cat|head|tail|nl|bat)\b/;
const NON_SOURCE_TARGET = /\.(?:log|out|err|txt|csv|tsv|dat|bin|gz|tgz|zip|tar|dmg|pdf|png|jpe?g|gif|webp|ico|mp4|mov|sqlite\d*|db|lock)$/i;

/** The file a root segment acts on: its last shell word, unquoted. */
function targetWord(seg: string): string {
  const words = seg.trim().split(/\s+/);
  return String(words[words.length - 1] ?? "").replace(/^["']|["']$/g, "");
}

function readsSourceAtRoot(command: string): boolean {
  for (const seg of splitRootSegments(command)) {
    if (!SOURCE_READ.test(seg)) continue;
    if (/>/.test(seg)) continue;
    if (/<<\s*/.test(seg)) {
      // Heredoc stdin (e.g. `cat <<'EOF'`) is not reading a project file unless a real file arg precedes `<<`.
      const beforeHeredoc = seg.split(/<<-?/)[0]!.trim();
      const args = beforeHeredoc.split(/\s+/).slice(1).filter(token => token && !token.startsWith("-"));
      if (args.length === 0) continue;
    }
    if (NON_SOURCE_TARGET.test(targetWord(seg))) continue;
    return true;
  }
  return false;
}

/** `sed` at root: `-i`/`--in-place` in its flags rewrites the file; otherwise it prints. */
function sedUsage(command: string): { read: boolean; write: boolean } {
  const usage = { read: false, write: false };
  for (const seg of splitRootSegments(command)) {
    if (!/^\s*sed\b/.test(seg)) continue;
    if (/(?:^|\s)-[A-Za-z]*i[A-Za-z0-9._-]*(?=\s|$)|\s--in-place(?=\s|=|$)/.test(seg)) usage.write = true;
    else usage.read = true;
  }
  return usage;
}
function hasCatWriteAtRoot(command: string): boolean {
  for (const seg of splitRootSegments(command)) if (/^\s*cat\s*>>?\s*/.test(seg)) return true;
  return false;
}
const BASH_CERTIFY_MAX_BYTES = 512 * 1024;
const SINGLE_FILE_CAT_NL = /^\s*(?:cat|nl)\b/;

function tokenizeSimpleShellWords(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (quote === '"' && ch === "\\" && i + 1 < command.length) current += command[++i]!;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ""; }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) { current += command[++i]!; continue; }
    current += ch;
  }
  if (quote) return undefined;
  if (current) tokens.push(current);
  return tokens;
}

function certifyBashSingleFileRead(
  command: string,
  cwd: string,
  root: string,
): { relPath: string; canonicalPath: string; tag: string; digest: string; lineCount: number; intervals: Array<{ start: number; end: number }> } | undefined {
  const trimmed = String(command ?? "").trim();
  if (!trimmed || /[|><;&\n\r`]|\$\(/.test(trimmed)) return undefined;
  if (!SINGLE_FILE_CAT_NL.test(trimmed)) return undefined;
  const tokens = tokenizeSimpleShellWords(trimmed);
  if (!tokens || tokens.length < 2) return undefined;
  const bin = tokens[0]!;
  const nlValueFlags = new Set(["-b", "-d", "-f", "-h", "-i", "-l", "-n", "-s", "-v", "-w"]);
  const fileArgs: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "--") { fileArgs.push(...tokens.slice(i + 1)); break; }
    if (tok.startsWith("-") && tok.length > 1) {
      if (bin === "nl" && nlValueFlags.has(tok) && i + 1 < tokens.length) i++;
      continue;
    }
    fileArgs.push(tok);
  }
  if (fileArgs.length !== 1) return undefined;
  const target = fileArgs[0]!;
  if (!target || target === "-" || /[*?[\]]/.test(target) || NON_SOURCE_TARGET.test(target)) return undefined;
  try {
    const absPath = resolve(cwd, target);
    if (!existsSync(absPath)) return undefined;
    const st = statSync(absPath);
    if (!st.isFile() || st.size > BASH_CERTIFY_MAX_BYTES) return undefined;
    const canonicalPath = canonicalExistingPath(absPath);
    const canonicalRoot = canonicalExistingPath(root);
    if (canonicalPath !== canonicalRoot && !canonicalPath.startsWith(canonicalRoot + sep)) return undefined;
    const buf = readFileSync(canonicalPath);
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) if (buf[i] === 0) return undefined;
    const { text } = stripBom(buf.toString("utf8"));
    const normalized = normalizeToLF(text);
    const { lines } = splitLogicalLines(normalized);
    const seenLines = lines.map((_, idx) => idx + 1);
    const snap = snapshots.record(canonicalPath, normalized, seenLines);
    const canonicalCwd = existsSync(cwd) ? canonicalExistingPath(cwd) : cwd;
    const relPath = relative(canonicalCwd, canonicalPath).replace(/\\/g, "/") || target;
    return {
      relPath,
      canonicalPath,
      tag: snap.tag,
      digest: snap.digest,
      lineCount: lines.length,
      intervals: lines.length ? [{ start: 1, end: lines.length }] : [],
    };
  } catch {
    return undefined;
  }
}

const broadAutoPrepared = new Set<string>();
const sessionStartPrepared = new Set<string>();

/**
 * C1 (git-only auto-setup gate, minimal): automatic install/prepare is allowed
 * only when the project root is explicitly opted-in (`.pi-navigation.json` present)
 * OR under git control (`.git` at root or any ancestor). Non-git folders with no
 * navigation artifacts do NOT auto-install; they get a `/navigation-setup` notice.
 * Auto-refresh still works once `.pi-navigation.json` exists. Local on purpose (D4).
 */
const ZERO_DISK_SMALL_REPO_FILE_LIMIT = 15_000;

function isExplicitlyInitializedProject(root: string): boolean {
  return existsSync(join(root, ".pi-navigation.json")) || existsSync(join(root, ".pi", "navigation"));
}

/** Fast bounded directory walk to check whether an uninitialized repo exceeds Tier 2 (15,000 files). */
function exceedsSmallRepoThreshold(root: string, limit = ZERO_DISK_SMALL_REPO_FILE_LIMIT): boolean {
  const skipDirs = new Set([".git", "node_modules", "target", "dist", "build", ".next", ".nuxt", ".venv", "venv", ".pi", ".cache", "vendor"]);
  const stack: string[] = [root];
  let count = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) stack.push(join(dir, entry.name));
      } else if (entry.isFile()) {
        count += 1;
        if (count > limit) return true;
      }
    }
  }
  return false;
}

function autoSetupAllowed(root: string): boolean {
  if (isUnsafePreparationRoot(root)) return false;
  if (isExplicitlyInitializedProject(root)) return true;
  if (isEphemeralWorktreePath(root)) return false;
  let hasGit = false;
  for (let current = root; ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) { hasGit = true; break; }
    const parent = dirname(current);
    if (parent === current) break;
  }
  if (!hasGit) return false;
  // Tier 2 zero-disk policy: repos <= 15,000 files stay in-RAM live unless explicitly initialized.
  return exceedsSmallRepoThreshold(root);
}

function normalizedPrompt(prompt: string): string {
  return String(prompt ?? "").toLowerCase().replace(/[“”]/g, '"').replace(/[’]/g, "'").replace(/\s+/g, " ").trim();
}

function isBroadNavigationPrompt(prompt: string): boolean {
  const text = normalizedPrompt(prompt);
  if (!text) return false;
  const metaMaintenance = /\b(agent instructions|coding assistant instructions|tool[- ]routing|prompt(?:ing)? rules|system prompt|append_system|navigation instructions)\b/.test(text);
  if (metaMaintenance && /\b(architecture docs?|docs? wording|instructions?)\b/.test(text)) return false;
  if (/\b(update|edit|improve|rewrite|review|fix|polish|document|write)\b.{0,120}\b(architecture docs?|docs? wording|agent instructions|tool[- ]routing|system prompt|prompt rules)\b/.test(text)) return false;
  if (/\b(help me understand|understand (this|the|current) (repo|repository|codebase|project|folder)|explain (this|the|current) (repo|repository|codebase|project|folder)|what is (this|the|current) (repo|repository|codebase|project|folder) about|repo overview|repository overview|codebase overview|project overview|folder overview|where should i start|first files to open|5-minute (repo |repository |codebase |project )?orientation)\b/.test(text)) return true;
  if (/\b(walk me through|explain|understand|overview of|map)\b.{0,60}\b(architecture|subsystems?|responsibilities)\b/.test(text)) return true;
  if (/\b(architecture|subsystem) overview\b/.test(text)) return true;
  if (/\bwhere does [^?]{2,120}\b(start|begin|enter)\b/.test(text)) return true;
  if (/\bhow do [^?]{2,120}\b(connect|fit together|interact|relate)\b/.test(text)) return true;
  if (/\bmap [^?]{2,120}\bresponsibilities\b/.test(text)) return true;
  return false;
}

function projectSetupAuditLogPath(root: string): string {
  const resolved = projectNavigationSetupLogPath(root);
  if (resolved.endsWith("navigation-setup.log.jsonl")) {
    return join(projectNavigationStateDir(root), "setup.log.jsonl");
  }
  return resolved;
}

function projectPrepareErrLogPath(root: string): string {
  return hasInRepoNavigationState(root)
    ? join(root, ".pi", "navigation-prepare-err.log")
    : join(projectNavigationStateDir(root), "prepare-err.log");
}

function setupSummary(prefix: string, result: any): string {
  const summary = result?.plan?.summary;
  if (!summary) return `${prefix}: unavailable`;
  const audit = result?.dryRun || result?.mode === "dry-run"
    ? "Audit log: not written in dry-run; it is written only when automatic setup executes."
    : `Audit log: ${projectSetupAuditLogPath(result.root)}`;
  return `${prefix}: ${result.status}; automatic=${summary.automatic}, guided=${summary.guided}, blocked=${summary.blocked}. ${audit}`;
}
function notifyNavigation(ctx: any, message: string, type: "info" | "warning" | "error" = "info"): void {
  let deliveredToUi = false;
  if (ctx?.hasUI !== false && typeof ctx?.ui?.notify === "function") {
    try {
      ctx.ui.notify(message, type);
      deliveredToUi = true;
    } catch {
      // Notifications are best-effort; stderr fallback below is the user-visible safety net.
    }
  }
  if (!deliveredToUi && process.env.PI_NAV_SUPPRESS_STDERR_NOTICE !== "1") {
    try { process.stderr.write(`[jeito-codeweave-pi] ${message}\n`); } catch {}
  }
}

function setupNotification(result: any): { message: string; type: "info" | "warning" } {
  const summary = result?.plan?.summary;
  const automatic = summary?.automatic ?? 0;
  const guided = summary?.guided ?? 0;
  const blocked = summary?.blocked ?? 0;
  const root = result?.root ?? "this folder";
  const rawAudit = result?.auditLog ?? (result?.root ? projectSetupAuditLogPath(result.root) : "external setup.log.jsonl");
  const audit = typeof rawAudit === "string" && rawAudit.includes("navigation-setup.log.jsonl")
    ? (result?.root ? join(projectNavigationStateDir(result.root), "setup.log.jsonl") : "external setup.log.jsonl")
    : rawAudit;
  if (result?.status === "started") {
    return { message: `Project navigation: preparing ${root} in background. Ordinary small projects should get local docs and code orientation indexes; monorepos may record guided/skipped scope decisions in the audit. Audit: ${audit}. If this does not finish, use navigation-debug for diagnosis.`, type: "info" };
  }
  if (result?.status === "already_running") {
    return { message: `Project navigation: prepare already running for ${root}; not starting another background job. ${result.reason ?? ""} Audit: ${audit}.`, type: "info" };
  }
  if (automatic > 0 || result?.execution?.length) {
    const followup = guided || blocked ? " Ask: prepare this folder for better navigation." : "";
    return { message: `Project navigation checked ${root}: ${result?.status ?? "planned"}; automatic=${automatic}, guided=${guided}, blocked=${blocked}.${followup} Audit: ${audit}.`, type: blocked || guided ? "warning" : "info" };
  }
  return { message: `Project navigation is not fully prepared for ${root}: automatic=${automatic}, guided=${guided}, blocked=${blocked}. Ask: prepare this folder for better navigation. Audit: ${audit}.`, type: "warning" };
}

function prepareLockPath(root: string, trigger: string): string {
  return join(projectNavigationStateDir(root), "locks", `prepare-${trigger}.lock.json`);
}

function preparePendingPath(root: string, trigger: string): string {
  return join(projectNavigationStateDir(root), "locks", `prepare-${trigger}.pending.json`);
}
function markPreparePending(root: string, trigger: string, reason: string): string {
  const pendingPath = preparePendingPath(root, trigger);
  const temporary = `${pendingPath}.tmp-${process.pid}-${randomUUID()}`;
  const contents = `${JSON.stringify({ root, trigger, reason, requestedAt: new Date().toISOString() }, null, 2)}\n`;
  mkdirSync(dirname(pendingPath), { recursive: true });
  try {
    writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
    renameSync(temporary, pendingPath);
    return contents;
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Move the actual record, rather than unlinking a path another process may replace.
function consumePreparePending(root: string, trigger: string): string | undefined {
  const pendingPath = preparePendingPath(root, trigger);
  const claim = `${pendingPath}.claim-${process.pid}-${randomUUID()}`;
  try { renameSync(pendingPath, claim); return claim; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function isPreparePendingIntent(contents: string, root: string, trigger: string): boolean {
  try {
    const intent = JSON.parse(contents);
    return intent.root === root && intent.trigger === trigger
      && typeof intent.reason === "string" && typeof intent.requestedAt === "string";
  } catch { return false; }
}

// A newer equivalent reconciliation subsumes this intent. An unrelated record
// does not: leave the claim intact if its identity cannot be established.
function restorePreparePending(root: string, trigger: string, claim: string): void {
  const pendingPath = preparePendingPath(root, trigger);
  try { linkSync(claim, pendingPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST"
        || !isPreparePendingIntent(readFileSync(pendingPath, "utf8"), root, trigger)) throw error;
  }
  rmSync(claim);
}

function retainPreparePending(root: string, trigger: string, contents: string): void {
  const claim = `${preparePendingPath(root, trigger)}.claim-${process.pid}-${randomUUID()}`;
  writeFileSync(claim, contents, { flag: "wx", mode: 0o600 });
  restorePreparePending(root, trigger, claim);
}

function cadenceHandoffFailure(root: string, phase: string): ReturnType<typeof startBackgroundPrepare> {
  const reason = `Docs cadence reconciliation service not established (${phase}); pending intent retained where possible.`;
  const auditRoot = hasInRepoNavigationState(root) ? root : projectNavigationStateDir(root);
  const auditLog = lifecycleAuditPath(auditRoot);
  try {
    appendLifecycleAuditSync({ root: auditRoot, lane: "docs", actorPid: process.pid, operation: "reconcile",
      trigger: "first_broad_request", result: "error", failure: reason });
  } catch { /* The returned warning/notice remains available when audit storage fails. */ }
  return { status: "warning", summary: `${reason} Audit: ${auditLog}`, root, auditLog,
    trigger: "first_broad_request", reason, pendingQueued: false };
}
function cadenceConsentAllowed(canReconcile?: () => boolean): boolean {
  try { return canReconcile?.() === true; }
  catch { return false; }
}

function cadenceQueuedWithOwner(root: string, canReconcile: (() => boolean) | undefined, published?: string): ReturnType<typeof startBackgroundPrepare> {
  if (!cadenceConsentAllowed(canReconcile)) return cadenceHandoffFailure(root, "automatic_preparation_suppressed");
  const trigger = "first_broad_request";
  const pendingPath = preparePendingPath(root, trigger);
  let pending = readPrepareLock(pendingPath);
  if (!isPreparePendingIntent(JSON.stringify(pending) ?? "", root, trigger)) {
    if (published === undefined) return cadenceHandoffFailure(root, "pending_not_established");
    // Publication may have been claimed concurrently. Retain this caller's
    // intent without replacing a newer one; the ordinary busy path writes once.
    retainPreparePending(root, trigger, published);
    pending = readPrepareLock(pendingPath);
  }
  if (!isPreparePendingIntent(JSON.stringify(pending) ?? "", root, trigger)) return cadenceHandoffFailure(root, "pending_not_established");
  // Consent and owner are observed after publication/restoration, not borrowed
  // from before a competing completion or a later no-setup instruction.
  if (!cadenceConsentAllowed(canReconcile)) return cadenceHandoffFailure(root, "automatic_preparation_suppressed");
  const owner = activePrepareAcrossTriggers(root);
  if (!owner || owner.existing.status !== "running") return cadenceHandoffFailure(root, "no_servicing_owner");
  const reason = "Automatic Docs reconciliation intent published; a running prepare owns the completion handoff, not successful coverage.";
  return { status: "already_running", summary: reason, reason, root,
    auditLog: projectSetupAuditLogPath(root), trigger,
    pid: owner.existing.pid, lockPath: owner.lockPath, pendingQueued: true };
}

// One claim/launch attempt per invocation. Lost reacquisition restores intent,
// rechecks the owner, then warns rather than spinning if service is unestablished.
function handoffPendingCadence(root: string, canReconcile: (() => boolean) | undefined, published?: string, ctx?: any): ReturnType<typeof startBackgroundPrepare> | undefined {
  const trigger = "first_broad_request";
  const pendingPath = preparePendingPath(root, trigger);
  if (published === undefined && !existsSync(pendingPath)) return undefined;
  let claim: string | undefined;
  try {
    if (!cadenceConsentAllowed(canReconcile)) return cadenceHandoffFailure(root, "automatic_preparation_suppressed");
    if (activePrepareAcrossTriggers(root)) return cadenceQueuedWithOwner(root, canReconcile, published);
    claim = consumePreparePending(root, trigger);
    if (!claim) {
      if (published === undefined) return undefined;
      return cadenceQueuedWithOwner(root, canReconcile, published);
    }
    if (!isPreparePendingIntent(readFileSync(claim, "utf8"), root, trigger)) {
      restorePreparePending(root, trigger, claim);
      return cadenceHandoffFailure(root, activePrepareAcrossTriggers(root)
        ? "invalid_pending_intent_with_owner" : "invalid_pending_intent_without_owner");
    }
    // The marker means canonical cadence reconciliation, not serialized options.
    // The detached worker still loads current policy and runs the existing planner.
    const loaded = loadNavigationAutomationConfig();
    if (loaded.loadFailed || loaded.config.automation.mode === "disabled") {
      restorePreparePending(root, trigger, claim);
      return cadenceHandoffFailure(root, activePrepareAcrossTriggers(root)
        ? "automatic_preparation_unavailable_with_owner" : "automatic_preparation_unavailable_without_owner");
    }
    const result = launchBackgroundPrepare(root, loaded, { trigger, startupSafe: false,
      fullStack: false, queueIfRunning: true, backends: ["qmd"] }, canReconcile, ctx);
    if (result.status === "started" && typeof result.pid === "number" && result.pid > 0) {
      rmSync(claim);
      return result;
    }
    restorePreparePending(root, trigger, claim);
    if (result.status === "already_running") return cadenceQueuedWithOwner(root, canReconcile);
    if (result.status === "warning") {
      activePrepareAcrossTriggers(root);
      return result;
    }
    return cadenceHandoffFailure(root, activePrepareAcrossTriggers(root)
      ? "launch_not_accepted_with_owner" : "launch_not_accepted_without_owner");
  } catch {
    if (claim && existsSync(claim)) {
      try { restorePreparePending(root, trigger, claim); }
      catch { return cadenceHandoffFailure(root, "restore_failed"); }
    }
    // An owner arriving during restoration may still service the retained marker,
    // but a failed handoff is reported explicitly, never upgraded to coverage.
    return cadenceHandoffFailure(root, activePrepareAcrossTriggers(root)
      ? "handoff_failed_with_owner" : "handoff_failed_without_owner");
  }
}

function readPrepareLock(lockPath: string): any | undefined {
  try { return JSON.parse(readFileSync(lockPath, "utf8")); } catch { return undefined; }
}

function pidIsAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function activePrepareAcrossTriggers(root: string, exceptTrigger?: string): { trigger: string; lockPath: string; existing: any } | undefined {
  for (const trigger of ["session_start", "first_broad_request", "stop_refresh"]) {
    if (trigger === exceptTrigger) continue;
    const lockPath = prepareLockPath(root, trigger);
    const existing = readPrepareLock(lockPath);
    if (existing && pidIsAlive(existing.pid)) return { trigger, lockPath, existing };
  }
  return undefined;
}

function acquirePrepareLock(root: string, trigger: string, ttlMs = 30 * 60 * 1000): { acquired: true; lockPath: string } | { acquired: false; lockPath: string; existing: any; reason: string } {
  const lockPath = prepareLockPath(root, trigger);
  mkdirSync(dirname(lockPath), { recursive: true });
  const existing = readPrepareLock(lockPath);
  const age = existing?.startedAt ? Date.now() - Date.parse(existing.startedAt) : Number.POSITIVE_INFINITY;
  if (existing && age < ttlMs && pidIsAlive(existing.pid)) {
    return { acquired: false, lockPath, existing, reason: `prepare already running for ${root} (${trigger}) as pid ${existing.pid}` };
  }
  if (existing && age < ttlMs && existing.status === "starting") {
    return { acquired: false, lockPath, existing, reason: `prepare recently started for ${root} (${trigger})` };
  }
  writeFileSync(lockPath, `${JSON.stringify({ root, trigger, pid: process.pid, status: "starting", startedAt: new Date().toISOString() }, null, 2)}\n`);
  return { acquired: true, lockPath };
}

function writePrepareLockStarted(lockPath: string, record: any): void {
  try { writeFileSync(lockPath, `${JSON.stringify({ ...record, status: "running", startedAt: new Date().toISOString() }, null, 2)}\n`); } catch {}
}

function releasePrepareLock(lockPath: string, pid: number | undefined): void {
  const current = readPrepareLock(lockPath);
  if (!current || current.pid === pid) {
    try { rmSync(lockPath, { force: true }); } catch {}
  }
}

const DEFAULT_STOP_REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;

function stopRefreshRecentPath(root: string): string {
  return join(projectNavigationStateDir(root), "locks", "prepare-stop_refresh.last.json");
}
function stopRefreshMinIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const raw = String(env.PI_NAV_STOP_REFRESH_MIN_INTERVAL_MS ?? "").trim();
  if (!raw) return DEFAULT_STOP_REFRESH_MIN_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_STOP_REFRESH_MIN_INTERVAL_MS;
  return Math.floor(value);
}

function activeStopRefreshLock(root: string): boolean {
  const existing = readPrepareLock(prepareLockPath(root, "stop_refresh"));
  return Boolean(existing && pidIsAlive(existing.pid));
}

function recentStopRefresh(root: string, env: Record<string, string | undefined> = process.env): { status: "throttled"; reason: string; root: string; auditLog: string; trigger: "stop_refresh"; recentPath: string; minIntervalMs: number } | undefined {
  const minIntervalMs = stopRefreshMinIntervalMs(env);
  if (minIntervalMs <= 0) return undefined;
  const recentPath = stopRefreshRecentPath(root);
  const recent = readPrepareLock(recentPath);
  const startedAt = typeof recent?.startedAt === "string" ? Date.parse(recent.startedAt) : Number.NaN;
  if (!Number.isFinite(startedAt)) return undefined;
  const age = Date.now() - startedAt;
  if (age < minIntervalMs) {
    const seconds = Math.ceil((minIntervalMs - age) / 1000);
    return { status: "throttled", root, trigger: "stop_refresh", auditLog: projectSetupAuditLogPath(root), recentPath, minIntervalMs, reason: `stop_refresh ran recently; next automatic refresh allowed in ~${seconds}s` };
  }
  return undefined;
}

function markStopRefreshStarted(root: string, record: any): void {
  const recentPath = stopRefreshRecentPath(root);
  mkdirSync(dirname(recentPath), { recursive: true });
  try { writeFileSync(recentPath, `${JSON.stringify({ root, trigger: "stop_refresh", pid: record.pid, auditLog: record.auditLog, startedAt: new Date().toISOString() }, null, 2)}\n`); } catch {}
}

export function startBackgroundPrepare(cwd: string, loaded: any, options: { trigger: "session_start" | "first_broad_request" | "stop_refresh"; query?: string; startupSafe?: boolean; fullStack?: boolean; queueIfRunning?: boolean; backends?: string[] }): { status: string; summary: string; root: string; auditLog: string; trigger: string; pid?: number; lockPath?: string; reason?: string; pendingQueued?: boolean } {
  const result = launchBackgroundPrepare(cwd, loaded, options);
  if (result.status !== "already_running" || !options.queueIfRunning) return result;
  const reason = "Prepare already running; deferred service is supported only for canonical registered Docs cadence with live session consent. Request not queued.";
  return { ...result, summary: reason, reason, pendingQueued: false };
}

// Only registered cadence publishes deferred intent; other launches stay literal.
function startDocsCadence(root: string, loaded: any, canReconcile: () => boolean, ctx?: any): ReturnType<typeof startBackgroundPrepare> {
  const result = launchBackgroundPrepare(root, loaded, {
    trigger: "first_broad_request", fullStack: false, queueIfRunning: true, backends: ["qmd"],
  }, canReconcile, ctx);
  if (result.status !== "already_running") return result;
  if (!cadenceConsentAllowed(canReconcile)) return cadenceHandoffFailure(root, "automatic_preparation_suppressed");
  try {
    const published = markPreparePending(root, "first_broad_request", result.reason ?? "prepare already running");
    return handoffPendingCadence(root, canReconcile, published, ctx)!;
  } catch {
    return cadenceHandoffFailure(root, "intent_publication_failed");
  }
}

function launchBackgroundPrepare(cwd: string, loaded: any, options: Parameters<typeof startBackgroundPrepare>[2], canReconcile?: () => boolean, ctx?: any): ReturnType<typeof startBackgroundPrepare> {
  const auditLog = projectSetupAuditLogPath(cwd);
  const backends = options.backends ?? ["qmd"];
  if (!backends.length) return { status: "suppressed", summary: "No backend requested; refusing to launch prepare", reason: "an empty backend list would select every prepare backend", root: cwd, auditLog, trigger: options.trigger };
  if (backends.some(backend => backend !== "qmd")) return { status: "suppressed", summary: "Graphify is retired; only QMD preparation is supported", reason: "retired backend requested", root: cwd, auditLog, trigger: options.trigger };
  const active = activePrepareAcrossTriggers(cwd, options.trigger);
  if (active) {
    const reason = `prepare already running for ${cwd} (${active.trigger}) as pid ${active.existing.pid}`;
    return { status: "already_running", summary: reason, root: cwd, auditLog, trigger: options.trigger, pid: active.existing.pid, lockPath: active.lockPath, reason, pendingQueued: false };
  }
  const lock = acquirePrepareLock(cwd, options.trigger);
  if (!lock.acquired) {
    return { status: "already_running", summary: lock.reason, root: cwd, auditLog, trigger: options.trigger, pid: lock.existing?.pid, lockPath: lock.lockPath, reason: lock.reason, pendingQueued: false };
  }
  // Preparation is detached from the UI. One bounded 20-minute ceiling lets
  // legitimate embedding/docs builds finish while still killing stuck work.
  const fullStack = options.fullStack ?? (loaded.config.automation.mode === "aggressive");
  const startupSafe = options.startupSafe ?? options.trigger === "session_start";
  const configuredBudget = Number(loaded.config.automation.startupAutoPrepareBudgetMs);
  const configuredTimeout = Number(loaded.config.automation.startupAutoPrepareActionTimeoutMs);
  const fallback = 20 * 60_000;
  const budgetValue = Number.isFinite(configuredBudget) && configuredBudget > 0 ? configuredBudget : fallback;
  const timeoutValue = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : fallback;
  const budget = String(Math.max(fallback, budgetValue));
  const timeout = String(Math.max(fallback, timeoutValue));
  const script = fileURLToPath(new URL("./scripts/navigation-prepare.mjs", import.meta.url));
  const args = [script, "--path", cwd, "--auto", "--startup-budget-ms", budget, "--action-timeout-ms", timeout, "--trigger", options.trigger, "--json"];
  if (startupSafe) args.push("--startup-safe");
  if (fullStack) args.push("--full-stack");
  if (options.query) args.push("--query", options.query.length > 4000 ? `${options.query.slice(0, 4000)}…` : options.query);
  for (const backend of backends) args.push("--backend", backend);
  const errLog = projectPrepareErrLogPath(cwd);
  mkdirSync(dirname(errLog), { recursive: true });
  let errFd: number | "ignore" = "ignore";
  try { errFd = openSync(errLog, "a"); } catch {}
  const childEnv = envWithNavigationProviders(loaded, process.env);
  const backgroundPolicy = process.platform === "darwin" && existsSync("/usr/sbin/taskpolicy") && existsSync("/usr/bin/nice");
  const launchCommand = backgroundPolicy ? "/usr/sbin/taskpolicy" : process.execPath;
  const launchArgs = backgroundPolicy ? ["-b", "/usr/bin/nice", "-n", "15", process.execPath, ...args] : args;
  const spawnOptions: SpawnOptions = {
    cwd,
    env: childEnv,
    detached: true,
    stdio: ["ignore", "ignore", errFd],
  };
  let child;
  if (canReconcile !== undefined && !cadenceConsentAllowed(canReconcile)) {
    try { if (typeof errFd === "number") closeSync(errFd); }
    finally { releasePrepareLock(lock.lockPath, process.pid); }
    return cadenceHandoffFailure(cwd, "automatic_preparation_suppressed");
  }
  try { child = spawn(launchCommand, launchArgs, spawnOptions); }
  catch (error) {
    if (typeof errFd === "number") closeSync(errFd);
    releasePrepareLock(lock.lockPath, process.pid);
    throw error;
  }
  const record = { status: "started", summary: `background prepare started for ${cwd}`, root: cwd, auditLog, trigger: options.trigger, pid: child.pid, lockPath: lock.lockPath };
  writePrepareLockStarted(lock.lockPath, record);
  if (options.trigger === "stop_refresh") markStopRefreshStarted(cwd, record);
  recordPerfEvent({ kind: "lifecycle_launch", root: cwd, trigger: options.trigger, status: "started", command: launchCommand, args: launchArgs, pid: child.pid, timeoutMs: Number(timeout), childCount: 1, backgroundPolicy }, { root: cwd, env: childEnv });
  let finalized = false;
  const finalize = (failed = false) => {
    if (finalized) return;
    finalized = true;
    if (typeof errFd === "number") { try { closeSync(errFd); } catch {} }
    releasePrepareLock(lock.lockPath, child.pid);
    if (failed) {
      if (existsSync(preparePendingPath(cwd, "first_broad_request"))
          || options.trigger === "first_broad_request" && options.queueIfRunning) {
        const warning = cadenceHandoffFailure(cwd, "prepare_child_error");
        notifyNavigation(ctx, warning.summary, "warning");
      }
      return; // Failed children terminate visibly; no automatic cadence retry.
    }
    try {
      const handoff = handoffPendingCadence(cwd, canReconcile, undefined, ctx);
      if (handoff?.status === "warning") notifyNavigation(ctx, handoff.summary, "warning");
    } catch {
      const warning = cadenceHandoffFailure(cwd, "completion_handoff_failed");
      notifyNavigation(ctx, warning.summary, "warning");
    }
  };
  child.on("close", () => finalize());
  child.on("error", () => finalize(true));
  child.unref();
  return record;
}

function backgroundPrepareSummary(result: { status?: string; root: string; auditLog: string; trigger?: string; reason?: string }): string {
  if (result.status === "suppressed") return `Navigation lifecycle prepare: suppressed. ${result.reason ?? "no backend was requested"}`;
  if (result.status === "warning") return `Navigation lifecycle prepare: ${result.reason ?? "service not established"}. Audit log: ${result.auditLog}`;
  if (result.status === "already_running") return `Navigation lifecycle prepare: not started because a prepare is already running for this folder. ${result.reason ?? ""} Audit log: ${result.auditLog}`;
  if (result.status === "throttled") return `Navigation lifecycle prepare: skipped because ${result.reason ?? "a recent refresh already ran"}. Audit log: ${result.auditLog}`;
  return `Navigation lifecycle prepare: started by ${result.trigger ?? "lifecycle"} and not awaited for this turn. It may create project-local navigation config/state or local index folders if policy allows. Query-time navigation remains non-mutating; complete live hash-certified rows from any capability are edit authority, and read supplies missing source authority. Audit log: ${result.auditLog}`;
}

function promptForbidsNavigationSetup(prompt: string): boolean {
  return /\b(read[- ]only|no writes?|without writing|don['’]?t write|do not write|don['’]?t mutate|do not mutate|no mutation|don['’]?t run setup|do not run setup|without setup|no setup|don['’]?t build (?:indexes?|indices)|do not build (?:indexes?|indices)|don['’]?t index|do not index|without indexing|no indexing|don['’]?t download|do not download|no downloads?|don['’]?t download models?|do not download models?|don['’]?t call providers?|do not call providers?|metered hotspot)\b/i.test(prompt);
}

function navigationSetupSuppressedByHost(event: any, ctx: any, env: Record<string, string | undefined> = process.env): boolean {
  if ([env.PI_NAV_NO_AUTO_SETUP, env.PI_NAV_READ_ONLY].some(value => /^(1|true|yes)$/i.test(String(value ?? "")))) return true;
  const values = [
    event?.readOnly, event?.readonly, event?.noSetup, event?.disableSetup, event?.disableNavigationSetup,
    event?.navigation?.readOnly, event?.navigation?.noSetup, event?.navigation?.disableSetup,
    ctx?.readOnly, ctx?.readonly, ctx?.noSetup, ctx?.disableSetup, ctx?.disableNavigationSetup,
    ctx?.navigation?.readOnly, ctx?.navigation?.noSetup, ctx?.navigation?.disableSetup,
  ];
  if (values.some(value => value === true || value === "true" || value === "1")) return true;
  return promptForbidsNavigationSetup(String(event?.prompt ?? ctx?.prompt ?? ""));
}

function setupSuppressedSummary(root: string): string {
  return `Navigation setup notice: no setup/indexing/writes started for this first prompt. Query-time navigation remains non-mutating; registered prepared capabilities remain directly callable and report active mode plus any request-specific diagnostic in their own result; complete live hash-certified rows are directly editable, and read supplies only missing source authority. Target: ${root}`;
}



export default function jeitoCodeweavePiExtension(pi: ExtensionAPI) {
  // jeito Ctrl+U density — one shortcut, one shared level, Pi's Ctrl+O untouched.
  // shell/websift/tooltap renderers read Symbol.for("pi.agent.jeitoDensity.v1") directly.
  // Single registration here; shell/websift/tooltap do NOT register another ctrl+u.
  try {
    (pi as any).registerShortcut?.("ctrl+u", {
      description: "Cycle jeito density ultra → normal → extended",
      handler: async () => {
        try {
          const { cycleDensity } = await import("./src/core/tui-render.ts");
          const d = cycleDensity();
          // appendEntry always triggers a TUI reflow — renderers re-derive from the shared global.
          (pi as any).appendEntry?.("jeito-density", { density: d });
        } catch {}
      },
    });
  } catch {}

  // Pi's runtime emits lifecycle/tool events that the currently published
  // ExtensionAPI declaration narrows to input-only. Keep that mismatch at one boundary.
  const markdownFrontmatterExposureState = createMarkdownFrontmatterExposureState();
  const codemodeRoots = new Map<string, string>();
  let grepRuntimeProblem: string | undefined;
  const on = pi.on.bind(pi) as (event: string, handler: (event: any, ctx: any) => any) => void;
  const ACTIVE_CODEMODE_SUBCALL_DEPTH_SYM = Symbol.for("pi.jeito.activeCodemodeSubcallDepth.v1");
  const isCodemodeCall = (id: string) =>
    codemodeRoots.has(id) || Number((globalThis as Record<symbol, unknown>)[ACTIVE_CODEMODE_SUBCALL_DEPTH_SYM] ?? 0) > 0;
  const splitRefsEnabled = process.env.JEITO_SPLIT_REFS !== "0";
  const capturedNavTools = new Map<string, any>();
  const capturingPi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "registerTool") {
        return (def: any) => {
          if (def && typeof def.name === "string") capturedNavTools.set(def.name, def);
          return target.registerTool(def);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  registerDocsSearchTool(capturingPi, markdownFrontmatterExposureState, { isCodemodeCall });
  registerFindTool(capturingPi, { isCodemodeCall });
  registerGrepTool(pi, { isCodemodeCall, splitRefs: splitRefsEnabled });
  if (splitRefsEnabled) registerRefsTool(capturingPi, { isCodemodeCall });
  registerLsTool(capturingPi, { isCodemodeCall });
  registerReadTool(pi, markdownFrontmatterExposureState, { isCodemodeCall });
  registerEditTool(pi, { isCodemodeCall });
  registerWriteTool(pi);
  registerLspValidateTool(pi);
  registerDiffTool(pi, { isCodemodeCall });
  // Register V5 codemode bridge handlers (code.slice, docs.matrix, verify.{claims,lsp,testAudit,failBeforeFix,closeout}, graph.*, nav.{find,ls,refs,docs_search}).
  const bridge = getCodemodeBridge();
  bridge.set("code.slice", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = args && typeof args === "object" && !Array.isArray(args) ? args : { spec: String(args ?? "") };
    const maxImports = input.maxImports !== undefined
      ? input.maxImports
      : input.imports === false
        ? 0
        : typeof input.imports === "number"
          ? input.imports
          : undefined;
    const maxCallers = input.maxCallers !== undefined
      ? input.maxCallers
      : input.callers === false
        ? 0
        : typeof input.callers === "number"
          ? input.callers
          : undefined;
    return buildConnectedSlice({
      cwd: input.cwd ?? ctx?.cwd ?? process.cwd(),
      spec: input.spec,
      path: input.path,
      symbol: input.symbol,
      fresh: input.fresh === true,
      dedupe: input.dedupe === "none" ? "none" : "session",
      maxImports,
      maxCallers,
      budgetTokens: input.budgetTokens ?? input.maxTokens,
      sessionId: resolveSeenSessionId(ctx),
      branchEntries: ctx?.sessionManager?.getBranch?.(),
      signal,
      frontmatterExposureState: markdownFrontmatterExposureState,
      inCodemode: true,
    });
  });
  for (const navName of ["find", "ls", "refs", "docs_search"] as const) {
    bridge.set(`nav.${navName}`, async (args: any, ctx: any, signal?: AbortSignal) => {
      const def = capturedNavTools.get(navName);
      if (!def || typeof def.execute !== "function") {
        return { ok: false, status: "error", error: `Navigation tool '${navName}' is not registered.` };
      }
      const callId = `cm-nav-${navName}-${randomUUID()}`;
      codemodeRoots.set(callId, callId);
      try {
        const res = await def.execute(callId, args ?? {}, signal, undefined, ctx);
        if (res?.structuredContent && typeof res.structuredContent === "object") {
          return res.structuredContent;
        }
        const textOut = Array.isArray(res?.content)
          ? res.content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text).join("\n")
          : "";
        return { ok: !res?.isError, status: res?.isError ? "error" : "success", text: textOut };
      } finally {
        codemodeRoots.delete(callId);
      }
    });
  }
  bridge.set("docs.matrix", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = Array.isArray(args)
      ? { questions: args }
      : typeof args === "string"
        ? { query: args }
        : args && typeof args === "object"
          ? args
          : {};
    return runDocsMatrix({
      ...input,
      limit: input.limit ?? input.topK,
      signal,
    }, ctx);
  });
  bridge.set("docs.frontmatter", async (args: any, ctx: any) => {
    const input = typeof args === "string"
      ? { path: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    return queryDocsFrontmatter({
      cwd: typeof input.cwd === "string" ? input.cwd : (ctx?.cwd ?? process.cwd()),
      path: typeof input.path === "string" ? input.path : typeof input.target === "string" ? input.target : undefined,
      glob: typeof input.glob === "string" ? input.glob : undefined,
      status: typeof input.status === "string" ? input.status : undefined,
      limit: typeof input.limit === "number" ? input.limit : undefined,
    });
  });
  bridge.set("docs.links", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = typeof args === "string"
      ? { target: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    return queryDocsLinks({
      cwd: typeof input.cwd === "string" ? input.cwd : (ctx?.cwd ?? process.cwd()),
      target: typeof input.target === "string" ? input.target : undefined,
      path: typeof input.path === "string" ? input.path : undefined,
      limit: typeof input.limit === "number" ? input.limit : undefined,
      signal,
    });
  });
  bridge.set("refactor.renameSymbol", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return refactorRenameSymbol({
      cwd,
      path: String(rawObj.path ?? rawObj.file ?? ""),
      line: typeof rawObj.line === "number" && Number.isFinite(rawObj.line) ? rawObj.line : undefined,
      character: typeof rawObj.character === "number" ? rawObj.character : undefined,
      symbolName: typeof rawObj.symbolName === "string" ? rawObj.symbolName : typeof rawObj.symbol === "string" ? rawObj.symbol : undefined,
      newName: String(rawObj.newName ?? ""),
      dryRun: rawObj.dryRun === true,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      signal,
    });
  });
  bridge.set("refactor.moveFile", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return refactorMoveFile({
      cwd,
      from: String(rawObj.from ?? rawObj.source ?? ""),
      to: String(rawObj.to ?? rawObj.destination ?? rawObj.dest ?? ""),
      dryRun: rawObj.dryRun === true,
      overwrite: rawObj.overwrite === true,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      signal,
    });
  });
  bridge.set("refactor.extract", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return refactorExtractModule({
      cwd,
      from: String(rawObj.from ?? rawObj.source ?? ""),
      to: String(rawObj.to ?? rawObj.destination ?? rawObj.dest ?? ""),
      reexport: rawObj.reexport === false ? false : true,
      verify: typeof rawObj.verify === "string" ? rawObj.verify : undefined,
      symbols: Array.isArray(rawObj.symbols) ? rawObj.symbols.map((s: unknown) => String(s)) : undefined,
      skipLsp: rawObj.skipLsp === true,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      signal,
    });
  });
  bridge.set("intent.why", async (args: any, ctx: any) => {
    const rawObj = typeof args === "string"
      ? { target: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    let pathArg = typeof rawObj.path === "string" ? rawObj.path.trim() || undefined : undefined;
    let symbolArg = typeof rawObj.symbol === "string" ? rawObj.symbol.trim() || undefined : undefined;
    let queryArg = typeof rawObj.query === "string" ? rawObj.query.trim() || undefined : undefined;
    const rawSpec = typeof rawObj.target === "string"
      ? rawObj.target.trim()
      : (!pathArg && !symbolArg && queryArg ? queryArg : "");
    if (rawSpec && !pathArg) {
      const dblIdx = rawSpec.indexOf("::");
      const singleMatch = dblIdx < 0
        ? /^([^:\s]+\.[A-Za-z0-9]{1,8}):([A-Za-z_$][A-Za-z0-9_$.]*)$/.exec(rawSpec)
        : null;
      const bareFileLike = dblIdx < 0 && !singleMatch && !/\s/.test(rawSpec)
        && (/\.[A-Za-z0-9]{1,8}$/.test(rawSpec) || rawSpec.includes("/"));
      if (dblIdx > 0) {
        pathArg = rawSpec.slice(0, dblIdx).trim() || undefined;
        symbolArg = symbolArg ?? (rawSpec.slice(dblIdx + 2).trim() || undefined);
        if (queryArg === rawSpec) queryArg = undefined;
      } else if (singleMatch?.[1] && singleMatch[2]) {
        pathArg = singleMatch[1].trim();
        symbolArg = symbolArg ?? singleMatch[2].trim();
        if (queryArg === rawSpec) queryArg = undefined;
      } else if (bareFileLike) {
        pathArg = rawSpec;
        if (queryArg === rawSpec) queryArg = undefined;
      } else if (!queryArg) {
        queryArg = rawSpec;
      }
    }
    return queryHumanWhyArcs({
      cwd,
      path: pathArg,
      symbol: symbolArg,
      query: queryArg,
      limit: typeof rawObj.limit === "number" ? rawObj.limit : undefined,
      minScore: typeof rawObj.minScore === "number" ? rawObj.minScore : undefined,
      minMargin: typeof rawObj.minMargin === "number" ? rawObj.minMargin : undefined,
    });
  });
  bridge.set("intent.record", async (args: any, ctx: any) => {
    const rawObj = typeof args === "string"
      ? { text: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const res = recordHumanWhyArc({
      cwd,
      text: String(rawObj.text ?? rawObj.rationale ?? rawObj.summary ?? ""),
      files: Array.isArray(rawObj.files) ? rawObj.files.map(String) : undefined,
      symbols: Array.isArray(rawObj.symbols) ? rawObj.symbols.map(String) : undefined,
      commitSha: typeof rawObj.commitSha === "string" ? rawObj.commitSha : undefined,
      sourceKind: typeof rawObj.sourceKind === "string" ? rawObj.sourceKind as any : undefined,
      authorRole: typeof rawObj.authorRole === "string" ? rawObj.authorRole : undefined,
      role: typeof rawObj.role === "string" ? rawObj.role : undefined,
      sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : undefined,
    });
    if (res.ok && rawObj.projectTiers === true) {
      const tiers = projectIntentTiers({
        cwd,
        sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : undefined,
      });
      return { ...res, tiers };
    }
    return res;
  });
  bridge.set("intent.assumption", async (args: any, ctx: any) => {
    const rawObj = typeof args === "string"
      ? { assumption: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const assumptionText = String(rawObj.assumption ?? rawObj.text ?? "").trim();
    if (rawObj.action === "list" || (!assumptionText && rawObj.query === true)) {
      return queryAgentAssumptions({
        cwd,
        sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : undefined,
        status: rawObj.status === "open" || rawObj.status === "confirmed" || rawObj.status === "rejected" ? rawObj.status : undefined,
        limit: typeof rawObj.limit === "number" ? rawObj.limit : undefined,
      });
    }
    return recordAgentAssumption({
      cwd,
      assumption: assumptionText,
      alternative: typeof rawObj.alternative === "string" ? rawObj.alternative : undefined,
      witness: typeof rawObj.witness === "string" ? rawObj.witness : undefined,
      files: Array.isArray(rawObj.files) ? rawObj.files.map(String) : undefined,
      symbols: Array.isArray(rawObj.symbols) ? rawObj.symbols.map(String) : undefined,
      sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : undefined,
      branch: typeof rawObj.branch === "string" ? rawObj.branch : undefined,
      status: rawObj.status === "confirmed" || rawObj.status === "rejected" ? rawObj.status : undefined,
    });
  });
  bridge.set("git.resolveConflict", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { path: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return resolveGitConflictsCommutative({
      cwd,
      path: typeof rawObj.path === "string" ? rawObj.path : undefined,
      apply: rawObj.apply === true,
      stageResolved: rawObj.stageResolved === false ? false : undefined,
      signal,
    });
  });
  bridge.set("verify.claims", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = Array.isArray(args)
      ? { claims: args }
      : typeof args === "string"
        ? { claims: [args] }
        : args && typeof args === "object"
          ? args
          : {};
    return runVerifyClaims({ ...input, signal }, ctx);
  });
  bridge.set("verify.lsp", async (args: any, ctx: any, signal?: AbortSignal) => {
    const cwd = (args && typeof args === "object" && !Array.isArray(args) && typeof args.cwd === "string")
      ? args.cwd
      : (ctx?.cwd ?? process.cwd());
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const rawPaths = Array.isArray(args)
      ? args
      : typeof args === "string"
        ? [args]
        : Array.isArray(rawObj.paths)
          ? rawObj.paths
          : typeof rawObj.paths === "string"
            ? [rawObj.paths]
            : Array.isArray(rawObj.arg0)
              ? rawObj.arg0
              : typeof rawObj.arg0 === "string"
                ? [rawObj.arg0]
                : undefined;
    let paths = (rawPaths ?? []).map((p: unknown) => String(p ?? "").trim()).filter(Boolean);
    if (paths.length === 0) {
      // When paths are omitted, inspect git dirty/untracked LSP-supported files in cwd.
      const execFileAsync = promisify(execFile);
      try {
        const { stdout } = await execFileAsync("git", ["status", "--porcelain", "-uall"], { cwd, timeout: 3_000, maxBuffer: 1024 * 1024 });
        const candidates: string[] = [];
        for (const line of String(stdout ?? "").split("\n")) {
          if (line.length < 4) continue;
          let rel = line.slice(3).trim();
          const arrow = rel.indexOf(" -> ");
          if (arrow >= 0) rel = rel.slice(arrow + 4).trim();
          rel = rel.replace(/^"(.*)"$/, "$1");
          if (!rel || !primaryServerId(rel)) continue;
          if (existsSync(resolve(cwd, rel))) candidates.push(rel);
        }
        paths = [...new Set(candidates)];
        if (paths.length === 0) {
          return { ok: true, status: "success" as const, clean: true, checked: 0, errors: 0, files: [], skipped: [] };
        }
      } catch {
        paths = ["."];
      }
    }
    try {
      const result = await validateFilesWithLsp({
        cwd,
        paths,
        root: typeof rawObj.root === "string" ? rawObj.root : undefined,
        limit: typeof rawObj.limit === "number" ? rawObj.limit : undefined,
        includeWarnings: rawObj.includeWarnings === true,
        deadlineMs: typeof rawObj.deadlineMs === "number" ? rawObj.deadlineMs : undefined,
        signal,
      });
      return structuredLspResult(result.files, result.envelope?.status);
    } catch (err) {
      return structuredLspError(err);
    }
  });
  bridge.set("verify.testAudit", async (args: any, ctx: any) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const paths = Array.isArray(args)
      ? args
      : typeof args === "string"
        ? [args]
        : rawObj.paths ?? rawObj.arg0;
    return auditTestFiles(cwd, paths);
  });
  bridge.set("verify.failBeforeFix", async (args: any, ctx: any) => {
    const rawObj = typeof args === "string"
      ? { testCmd: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return verifyFailBeforeFix(cwd, {
      testCmd: String(rawObj.testCmd ?? rawObj.command ?? ""),
      testPaths: rawObj.testPaths ?? rawObj.paths,
      prodPaths: rawObj.prodPaths,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
    });
  });
  bridge.set("verify.closeout", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const paths = Array.isArray(args)
      ? args
      : Array.isArray(rawObj.paths)
        ? rawObj.paths
        : typeof rawObj.paths === "string"
          ? [rawObj.paths]
          : undefined;
    return runVerifyCloseout(
      {
        cwd,
        paths,
        runLsp: rawObj.runLsp === true,
        claims: Array.isArray(rawObj.claims) ? rawObj.claims : undefined,
        runMutants: typeof rawObj.runMutants === "boolean" ? rawObj.runMutants : undefined,
        signal,
      },
      ctx,
    );
  });
  bridge.set("verify.seamDigest", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { source: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.root === "string"
      ? rawObj.root
      : typeof rawObj.cwd === "string"
        ? rawObj.cwd
        : (ctx?.cwd ?? process.cwd());
    return computeSeamDigest({
      root: cwd,
      source: typeof rawObj.source === "string" ? rawObj.source : undefined,
      scope: typeof rawObj.scope === "string" ? rawObj.scope : undefined,
      includeUntracked: typeof rawObj.includeUntracked === "boolean" ? rawObj.includeUntracked : undefined,
      signal,
    });
  });
  bridge.set("verify.affected", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = Array.isArray(args)
      ? { paths: args }
      : typeof args === "string"
        ? { paths: [args] }
        : args && typeof args === "object"
          ? args
          : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return findAffectedTests({
      cwd,
      targets: Array.isArray(rawObj.targets) ? rawObj.targets : undefined,
      paths: Array.isArray(rawObj.paths) ? rawObj.paths : undefined,
      overrides: rawObj.overrides && typeof rawObj.overrides === "object" ? rawObj.overrides : undefined,
      maxDepth: typeof rawObj.maxDepth === "number" ? rawObj.maxDepth : undefined,
      limit: typeof rawObj.limit === "number" ? rawObj.limit : undefined,
      signal,
    });
  });
  bridge.set("verify.mutants", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { testCmd: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return runDiffMutants({
      cwd,
      targets: Array.isArray(rawObj.targets) ? rawObj.targets : undefined,
      testCmd: typeof rawObj.testCmd === "string" ? rawObj.testCmd : undefined,
      baseOverrides: rawObj.baseOverrides && typeof rawObj.baseOverrides === "object" ? rawObj.baseOverrides : undefined,
      maxMutants: typeof rawObj.maxMutants === "number" ? rawObj.maxMutants : undefined,
      maxSurvivors: typeof rawObj.maxSurvivors === "number" ? rawObj.maxSurvivors : undefined,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      sessionId: resolveSeenSessionId(ctx),
      signal,
    });
  });
  bridge.set("verify.promises", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.root === "string"
      ? rawObj.root
      : typeof rawObj.cwd === "string"
        ? rawObj.cwd
        : (ctx?.cwd ?? process.cwd());
    return evaluateArchitecturalPromises({
      root: cwd,
      overrides: rawObj.overrides && typeof rawObj.overrides === "object" ? rawObj.overrides : undefined,
      extraRules: Array.isArray(rawObj.extraRules) ? rawObj.extraRules : undefined,
      includeBuiltin: typeof rawObj.includeBuiltin === "boolean" ? rawObj.includeBuiltin : undefined,
      signal,
    });
  });
  bridge.set("verify.test", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const affected = await findAffectedTests({
      cwd,
      targets: Array.isArray(rawObj.targets) ? rawObj.targets : undefined,
      testCmd: undefined,
      syncIfCold: rawObj.syncIfCold === true,
      signal,
    } as any);
    const testCmd = typeof rawObj.testCmd === "string" && rawObj.testCmd.trim()
      ? rawObj.testCmd.trim()
      : affected.command;
    const failBeforeFix = rawObj.failBeforeFix === true && testCmd
      ? await verifyFailBeforeFix(cwd, {
          testCmd,
          testPaths: rawObj.testPaths ?? rawObj.paths,
          prodPaths: rawObj.prodPaths,
          timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
        })
      : undefined;
    const mutants = rawObj.mutants === true
      ? await runDiffMutants({
          cwd,
          targets: Array.isArray(rawObj.targets) ? rawObj.targets : undefined,
          testCmd,
          maxMutants: typeof rawObj.maxMutants === "number" ? rawObj.maxMutants : undefined,
          maxSurvivors: typeof rawObj.maxSurvivors === "number" ? rawObj.maxSurvivors : undefined,
          timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
          sessionId: resolveSeenSessionId(ctx),
          signal,
        })
      : undefined;
    const ok = (failBeforeFix ? failBeforeFix.ok : true) && (mutants ? (mutants.ok || mutants.status === "skipped_slow_suite" || mutants.status === "no_affected_tests" || mutants.status === "no_mutants") : true);
    return {
      ok,
      affected,
      ...(failBeforeFix ? { failBeforeFix } : {}),
      ...(mutants ? { mutants } : {}),
    };
  });
  bridge.set("world.fork", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { input: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return forkWorld({
      cwd,
      sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : resolveSeenSessionId(ctx),
      ttlMs: typeof rawObj.ttlMs === "number" ? rawObj.ttlMs : undefined,
      plan: rawObj.plan as WorldPlanInput | undefined,
      files: rawObj.files && typeof rawObj.files === "object" ? rawObj.files : undefined,
      writes: Array.isArray(rawObj.writes) ? rawObj.writes : undefined,
      input: typeof rawObj.input === "string" ? rawObj.input : undefined,
      ops: Array.isArray(rawObj.ops) ? rawObj.ops : undefined,
      deletes: Array.isArray(rawObj.deletes) ? rawObj.deletes : undefined,
      signal,
    });
  });
  bridge.set("world.run", async (args: any, _ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    return runInWorld({
      worldId: typeof rawObj.worldId === "string" ? rawObj.worldId : (typeof rawObj.id === "string" ? rawObj.id : undefined),
      worldPath: typeof rawObj.worldPath === "string" ? rawObj.worldPath : undefined,
      command: String(rawObj.command ?? rawObj.cmd ?? ""),
      subCwd: typeof rawObj.subCwd === "string" ? rawObj.subCwd : undefined,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      env: rawObj.env && typeof rawObj.env === "object" ? rawObj.env : undefined,
      signal,
    });
  });
  bridge.set("world.cleanup", async (args: any, ctx: any) => {
    if (typeof args === "string" && args.trim()) {
      return cleanupWorld(args.trim());
    }
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    if (typeof rawObj.worldId === "string" && rawObj.worldId.trim()) {
      return cleanupWorld(rawObj.worldId.trim());
    }
    if (typeof rawObj.id === "string" && rawObj.id.trim()) {
      return cleanupWorld(rawObj.id.trim());
    }
    if (typeof rawObj.worldPath === "string" && rawObj.worldPath.trim()) {
      return cleanupWorld(rawObj.worldPath.trim());
    }
    if (rawObj.all === true) {
      return cleanupAllWorlds();
    }
    if (rawObj.expired === true) {
      return reapExpiredWorlds(typeof rawObj.ttlMs === "number" ? rawObj.ttlMs : undefined);
    }
    return cleanupSessionWorlds(typeof rawObj.sessionId === "string" ? rawObj.sessionId : resolveSeenSessionId(ctx));
  });
  bridge.set("world.shootout", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const plans: Record<string, WorldPlanInput> = {};
    const acceptPlan = (v: unknown): v is WorldPlanInput =>
      typeof v === "string" || (Boolean(v) && typeof v === "object" && !Array.isArray(v));
    if (rawObj.plans && typeof rawObj.plans === "object" && !Array.isArray(rawObj.plans)) {
      for (const [k, v] of Object.entries(rawObj.plans)) {
        if (acceptPlan(v)) plans[k] = v;
      }
    }
    return shootoutWorlds({
      cwd,
      plans,
      testCmd: typeof rawObj.testCmd === "string" ? rawObj.testCmd : undefined,
      sessionId: resolveSeenSessionId(ctx),
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      runMutants: typeof rawObj.runMutants === "boolean" ? rawObj.runMutants : undefined,
      keepWorlds: rawObj.keepWorlds === true,
      signal,
    });
  });
  bridge.set("world.probeTest", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { code: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return probeTestInWorld({
      cwd,
      code: String(rawObj.code ?? ""),
      near: typeof rawObj.near === "string" ? rawObj.near : undefined,
      baseDiff: rawObj.baseDiff === true,
      runner: typeof rawObj.runner === "string" ? rawObj.runner as any : undefined,
      command: typeof rawObj.command === "string" ? rawObj.command : undefined,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      nodeLoaderUrl: typeof rawObj.nodeLoaderUrl === "string" ? rawObj.nodeLoaderUrl : undefined,
      sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : resolveSeenSessionId(ctx),
      signal,
    });
  });
  bridge.set("world.baseline", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { command: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return runBaselineComparison({
      cwd,
      command: typeof rawObj.command === "string" ? rawObj.command : undefined,
      near: typeof rawObj.near === "string" ? rawObj.near : undefined,
      runner: typeof rawObj.runner === "string" ? rawObj.runner : undefined,
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : resolveSeenSessionId(ctx),
      signal,
    });
  });
  bridge.set("world.resolveTestRunner", async (args: any, ctx: any) => {
    const rawObj = typeof args === "string"
      ? { pkgRoot: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const pkgRoot = typeof rawObj.pkgRoot === "string" ? rawObj.pkgRoot : (typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd()));
    return resolvePackageTestRunner(pkgRoot, {
      workspaceRoot: typeof rawObj.workspaceRoot === "string" ? rawObj.workspaceRoot : undefined,
      lang: typeof rawObj.lang === "string" ? rawObj.lang as any : undefined,
      runnerHint: typeof rawObj.runner === "string" ? rawObj.runner : undefined,
      command: typeof rawObj.command === "string" ? rawObj.command : undefined,
    });
  });
  bridge.set("world.trim", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { test: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    return runTrimDiff({
      cwd,
      test: typeof rawObj.test === "string" ? rawObj.test : undefined,
      testCmd: typeof rawObj.testCmd === "string" ? rawObj.testCmd : undefined,
      maxHunks: typeof rawObj.maxHunks === "number" ? rawObj.maxHunks : undefined,
      maxBaselineMs: typeof rawObj.maxBaselineMs === "number" ? rawObj.maxBaselineMs : undefined,
      concurrency: typeof rawObj.concurrency === "number" ? rawObj.concurrency : undefined,
      apply: rawObj.apply === true,
      sessionId: typeof rawObj.sessionId === "string" ? rawObj.sessionId : resolveSeenSessionId(ctx),
      timeoutMs: typeof rawObj.timeoutMs === "number" ? rawObj.timeoutMs : undefined,
      signal,
    });
  });
  bridge.set("shadow.simulate", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { input: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const { cwd: _ignoredCwd, ...planRest } = rawObj;
    return simulateShadowEdit({
      cwd,
      plan: typeof args === "string" ? args : planRest as ShadowPlanInput,
      sessionId: resolveSeenSessionId(ctx),
      signal,
    });
  });
  bridge.set("shadow.fork", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const cwd = typeof rawObj.cwd === "string" ? rawObj.cwd : (ctx?.cwd ?? process.cwd());
    const plans: Record<string, ShadowPlanInput> = {};
    const acceptPlanValue = (v: unknown): v is ShadowPlanInput =>
      typeof v === "string" || (Boolean(v) && typeof v === "object" && !Array.isArray(v));
    if (rawObj.plans && typeof rawObj.plans === "object" && !Array.isArray(rawObj.plans)) {
      for (const [k, v] of Object.entries(rawObj.plans)) {
        if (acceptPlanValue(v)) plans[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(rawObj)) {
        if (k === "cwd") continue;
        if (acceptPlanValue(v)) plans[k] = v;
      }
    }
    return forkShadowEdits({
      cwd,
      plans,
      sessionId: resolveSeenSessionId(ctx),
      signal,
    });
  });
  bridge.set("shadow.commit", async (args: any, ctx: any, signal?: AbortSignal) => {
    const rawObj = typeof args === "string"
      ? { shadowId: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    const shadowId = String(rawObj.shadowId ?? rawObj.id ?? rawObj.commitShadow ?? "").trim();
    const explicitCwd = typeof rawObj.cwd === "string" && rawObj.cwd.trim() ? rawObj.cwd.trim() : undefined;
    const committed = await commitShadowEdit({
      shadowId,
      ...(explicitCwd ? { cwd: explicitCwd } : {}),
      sessionId: resolveSeenSessionId(ctx),
      signal,
    });
    if (!committed.ok) {
      return { ok: false, status: "error", error: committed.error, drifted: committed.drifted };
    }
    const appliedCwd = explicitCwd ? resolve(ctx?.cwd ?? process.cwd(), explicitCwd) : committed.entry.cwd;
    const landedFiles = committed.result.details.files.filter(f => f.effect === "landed");
    if (landedFiles.length > 0) {
      invalidateCorpusCache(appliedCwd);
      invalidateEdgesCache(appliedCwd);
      if (ctx?.cwd && appliedCwd !== ctx.cwd) {
        invalidateCorpusCache(ctx.cwd);
        invalidateEdgesCache(ctx.cwd);
      }
      for (const file of landedFiles) {
        if (file.path) {
          const resolvedPath = resolve(appliedCwd, file.path);
          invalidateCorpusCache(resolvedPath);
          invalidateEdgesCache(resolvedPath);
          clearEdgesFooterShown(canonicalMutationPath(resolvedPath));
        }
      }
      const landedGraphPaths = landedFiles
        .map(file => file.path ? canonicalMutationPath(resolve(appliedCwd, file.path)) : "")
        .filter(Boolean);
      if (landedGraphPaths.length > 0) {
        syncGraphPathsInBackground(detectProjectRoot(landedGraphPaths[0]!).root, landedGraphPaths);
      }
    }
    if (committed.result.details.refreshPaths.length > 0) {
      try { scheduleQmdDocsRefresh({ cwd: appliedCwd, paths: committed.result.details.refreshPaths, trigger: "edit" }); } catch {}
    }
    return {
      ok: committed.result.details.status === "success",
      status: committed.result.details.status,
      files: committed.result.details.files.map(f => ({
        path: f.path,
        status: f.status,
        effect: f.effect,
        hash: f.hash,
        beforeHash: f.beforeHash,
      })),
      text: committed.result.text,
    };
  });
  bridge.set("graph.imports", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = typeof args === "string"
      ? { path: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    return graphImports(String(input.path ?? input.target ?? ""), {
      cwd: input.cwd ?? ctx?.cwd ?? process.cwd(),
      limit: input.limit,
      signal,
    });
  });
  bridge.set("graph.callers", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = typeof args === "string"
      ? { target: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    return graphCallers(String(input.target ?? input.path ?? ""), {
      cwd: input.cwd ?? ctx?.cwd ?? process.cwd(),
      limit: input.limit,
      signal,
    });
  });
  bridge.set("graph.docs", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = typeof args === "string"
      ? { target: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    return graphDocs(String(input.target ?? input.path ?? ""), {
      cwd: input.cwd ?? ctx?.cwd ?? process.cwd(),
      limit: input.limit,
      signal,
    });
  });
  bridge.set("graph.bridge", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = Array.isArray(args)
      ? { from: args[0], to: args[1] }
      : args && typeof args === "object"
        ? args
        : {};
    return graphBridge(String(input.from ?? ""), String(input.to ?? ""), {
      cwd: input.cwd ?? ctx?.cwd ?? process.cwd(),
      maxPaths: input.maxPaths,
      maxDepth: input.maxDepth,
      signal,
    });
  });
  bridge.set("graph.coupled", async (args: any, ctx: any, signal?: AbortSignal) => {
    const input = typeof args === "string"
      ? { path: args }
      : args && typeof args === "object" && !Array.isArray(args)
        ? args
        : {};
    return graphCoupled(String(input.path ?? input.target ?? ""), {
      cwd: input.cwd ?? ctx?.cwd ?? process.cwd(),
      kind: input.kind,
      limit: input.limit,
      signal,
    });
  });
  const setupSuppressed = (event: any, ctx: any): boolean => {
    if (navigationSetupSuppressedByHost(event, ctx)) return true;
    try { return readCandidateMetadata(detectProjectRoot(ctx?.cwd ?? process.cwd()).root, ".pi-navigation.json")?.automation?.allowAutoPrepare === false; }
    catch { return true; }
  };
  // Recompute existing consent, rather than capture permission from launch time.
  const deferredSetupAllowed = (root: string, ctx: any): boolean =>
    autoSetupAllowed(root) && !navigationSetupSuppressedByHost({}, ctx)
      && !setupSuppressed({}, { cwd: root });
  if (typeof (pi as any).registerCommand === "function") (pi as any).registerCommand("navigation-setup", {
    description: "Show codeweave-pi runtime status plus repair and QMD model verification commands",
    handler: (_args: string, ctx: any) => {
      const command = `cd ${JSON.stringify(EXTENSION_ROOT)} && npm run nav:provision -- --verify-only`;
      const qmdVerification = `cd ${JSON.stringify(EXTENSION_ROOT)} && npm run qmd:model-provision -- --verify-only`;
      let assetsPresent = false;
      try {
        const native = piNavArtifactPaths(EXTENSION_ROOT, resolvePiNavTarget());
        assetsPresent = Object.values(native).every(existsSync);
      } catch { /* Report absent pi-nav assets; never install or select another writer. */ }
      const message = `${assetsPresent ? "Core pi-nav runtime assets are present (not yet verified by this status check)." : "Required Core pi-nav assets are missing; use a complete prepared codeweave-pi package."} Verify Core without downloads: ${command}. QMD-only verification: ${qmdVerification}. Missing models require separate explicit machine setup with pinned-asset and terms approval; project preparation never downloads them. Graphify and legacy native/analysis are retired; existing stores are not migrated or removed. See docs/setup.md.`;
      notifyNavigation(ctx, message, assetsPresent ? "info" : "warning");
      return { status: assetsPresent ? "assets-present" : "runtime-unavailable", command, qmdVerification, documentation: "docs/setup.md" };
    },
  });
  const docsCadenceCounts = new Map<string, number>();
  const codemodeAuthorityByRoot = new Map<string, Array<{ toolName: string; isError: boolean; details: Record<string, unknown> }>>();
  const codemodeMutatedRoots = new Set<string>();
  const codemodeRootByJobId = new Map<string, string>();
  const clearCodemodeAuthorityTracking = () => {
    codemodeRoots.clear();
    codemodeAuthorityByRoot.clear();
    codemodeMutatedRoots.clear();
    codemodeRootByJobId.clear();
  };
  const releaseCodemodeRoot = (rootId: string) => {
    codemodeAuthorityByRoot.delete(rootId);
    codemodeMutatedRoots.delete(rootId);
    for (const [id, root] of codemodeRoots) if (root === rootId) codemodeRoots.delete(id);
    for (const [jobId, root] of codemodeRootByJobId) if (root === rootId) codemodeRootByJobId.delete(jobId);
  };

  on("tool_call", (event: any, ctx: any) => {
    const toolCallId = typeof event?.toolCallId === "string" ? event.toolCallId : "";
    if (!toolCallId) return;
    const parentId = typeof event?.parentToolCallId === "string" ? event.parentToolCallId : undefined;
    const inherited = parentId ? codemodeRoots.get(parentId) : undefined;
    const root = inherited ?? (event?.toolName === "codemode" || event?.toolName === "codemode-deferred" ? toolCallId : undefined);
    if (root) codemodeRoots.set(toolCallId, root);
    else codemodeRoots.delete(toolCallId);
    if (inherited && (event?.toolName === "edit" || event?.toolName === "write")) {
      codemodeMutatedRoots.add(inherited);
    }
  });

  // Edit permission follows the conversation: replay re-earns it from the active branch.
  on("session_tree", (_event: any, ctx: any) => {
    snapshots.forgetAuthority();
    clearCodemodeAuthorityTracking();
    clearSessionSeenLedger();
    resetUnreadDependentsTelemetry();
    frozenProjectMapManager.resetSession(resolveSeenSessionId(ctx));
    resetShapeSessionTracking(resolveSeenSessionId(ctx));
    shadowStore.clearSession(resolveSeenSessionId(ctx));
  });
  on("session_compact", (_event: any, ctx: any) => {
    clearSessionSeenLedger();
    resetUnreadDependentsTelemetry();
    frozenProjectMapManager.resetSession(resolveSeenSessionId(ctx));
  });
  on("session_start", async (event: any, ctx: any) => {
    snapshots.forgetAuthority();
    clearCodemodeAuthorityTracking();
    clearSessionSeenLedger();
    resetUnreadDependentsTelemetry();
    frozenProjectMapManager.resetSession(resolveSeenSessionId(ctx));
    resetShapeSessionTracking(resolveSeenSessionId(ctx));
    shadowStore.clearSession(resolveSeenSessionId(ctx));
    if (ctx?.hasUI && ctx?.mode === "tui" && typeof ctx.ui?.setWorkingIndicator === "function") {
      ctx.ui.setWorkingIndicator({ frames: ["●"] });
    }
    const active = pi.getActiveTools();
    const tooltapOwnsTools = active.includes("tools")
      || (typeof (pi as any).getAllTools === "function" && (pi as any).getAllTools().some((t: any) => t?.name === "tools"))
      || Boolean((globalThis as any)[Symbol.for("pi.agent.tooltap.effectiveDescription.v1")]);
    if (!tooltapOwnsTools) {
      const next = [...active];
      const effectiveTools = splitRefsEnabled ? [...PUBLIC_TOOLS, "refs"] : PUBLIC_TOOLS;
      for (const name of effectiveTools) {
        if (!next.includes(name)) next.push(name);
      }
      pi.setActiveTools(next);
    }
    const cwd = ctx?.cwd ?? process.cwd();
    const root = detectProjectRoot(cwd).root;
    // Check the actual loaded addon even when project setup is disabled. This
    // reads metadata only, and must not install, scan or disable unrelated tools.
    try { await assertPiNavGrepAvailable(); grepRuntimeProblem = undefined; }
    catch (error) {
      grepRuntimeProblem = error instanceof Error ? error.message : String(error);
      notifyNavigation(ctx, grepRuntimeProblem, "warning");
    }
    // Non-blocking background graph warmup on code workspaces (>20 files, skipping home/`/`/dangerous roots)
    // so Turn-1 `find`/`grep` `[Graph]` hub cues & `refs` hit warm `graph.sqlite` on cold repos.
    if (!setupSuppressed(event, ctx) && isSafeGraphSyncRoot(root) && process.env.PI_NAV_DISABLE_AUTO_GRAPH !== "1") {
      let count = 0;
      const skip = new Set([".git", "node_modules", "target", "dist", "build", ".next", ".venv", ".cache", ".pi", "vendor"]);
      const countQuick = (dir: string, depth: number) => {
        if (count > 20 || depth > 4) return;
        let ents;
        try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          if (count > 20) return;
          if (e.isDirectory()) {
            if (!skip.has(e.name) && !e.name.startsWith(".")) countQuick(join(dir, e.name), depth + 1);
          } else if (e.isFile()) {
            count++;
          }
        }
      };
      countQuick(root, 0);
      if (count > 20) scheduleBackgroundGraphWarmup(root);
    }
    if (setupSuppressed(event, ctx)) {
      const message = setupSuppressedSummary(root);
      notifyNavigation(ctx, message, "info");
      return { status: "suppressed", root, reason: "host/session requested read-only or no setup" };
    }
    const loaded = loadNavigationAutomationConfig();
    const setting = loaded.config.automation.autoPrepareOnSessionStart;
    // Automatic code preparation is Core-owned: no legacy runtime readiness
    // probe, no host configuration seeding and no retained-owner branch.
    if (loaded.loadFailed || loaded.config.automation.mode !== "aggressive" || setting !== true) return { status: "suppressed", root, reason: "automatic preparation permission unavailable" };
    if (!autoSetupAllowed(root)) {
      return { status: "suppressed", root, reason: "zero-disk tier active (live in-RAM navigation; use nav:init or nav:prepare to opt in)" };
    }
    const local = readCandidateMetadata(root, ".pi-navigation.json");
    const docs = loaded.config.backends.docs;
    if (docs === false || docs?.enabled === false || docs?.autoPrepare === false
      || local?.docs === false || local?.docs?.enabled === false || local?.docs?.autoPrepare === false) {
      return { status: "inactive", root, reason: "pi-nav graph.sqlite owns incremental code graph sync", docs: "disabled" };
    }
    const admitted = await resolvePreparationRoot(root);
    if (!admitted.allowed || admitted.root !== root) return { status: "suppressed", root, reason: admitted.reason };
    if (sessionStartPrepared.has(root)) return undefined;
    sessionStartPrepared.add(root);
    try {
      // Docs preparation runs detached and is bounded by the configured
      // 20-minute stale-process ceiling, not a short UI budget. Code preparation
      // belongs to the indexed lifecycle above, never to this CLI.
      const result = launchBackgroundPrepare(root, loaded, { trigger: "session_start", startupSafe: true, fullStack: false, backends: ["qmd"] }, () => deferredSetupAllowed(root, ctx), ctx);
      const notice = setupNotification(result);
      notifyNavigation(ctx, notice.message, notice.type);
      return result;
    } catch (error) {
      const errorMessage = `navigation session-start prepare failed: ${error instanceof Error ? error.message : String(error)}`;
      notifyNavigation(ctx, errorMessage, "warning");
      return { status: "warning", error: errorMessage };
    }
  });



  on("tool_result", async (_event: any, ctx: any) => {
    recordToolCall(String(_event?.toolName ?? ""));
    const root = detectProjectRoot(ctx?.cwd ?? process.cwd()).root;
    const maintenanceAllowed = autoSetupAllowed(root) && !setupSuppressed(_event, ctx);

    // Nudge: owned by codeweave-pi so policy travels with navigation harness.
    // - `cat`/`head`/`tail`/`nl`/`bat` at root, and a non-mutating `sed`, on project text → hint to use `read`
    // - `cat >` / `cat >>` at root, and `sed -i`/`--in-place`, → hint to use `write`/`edit`
    // Detection respects command boundaries (`;`, `&&`, `||`, `&`, newline) and
    // ignores `cat`/`sed` after a pipe (`|`) — e.g., `echo hi | cat` is ignored,
    // but `echo hi; cat file` triggers as a new root command.
    let catResult: any | undefined;
    if (_event?.toolName === "bash") {
      const input: any = _event?.input ?? {};
      const actions: string[] = Array.isArray(input.action) ? input.action : [];
      const isIntrospectionOnly =
        actions.includes("list") ||
        (actions.includes("show") && !actions.includes("run")) ||
        (actions.includes("clone") && !actions.includes("run"));
      if (!isIntrospectionOnly) {
        invalidateCorpusCache(root);
        const cmd = typeof input.command === "string" ? input.command : "";
        const content: any[] = Array.isArray(_event?.content) ? _event.content : [];
        const hints: string[] = [];
        const seenRecords: any[] = [];
        const cwd = ctx?.cwd ?? process.cwd();
        if (cmd) {
          const isRawMode = input.mode === "raw" || input.raw === true;
          const sed = sedUsage(cmd);
          const hasRead = !isRawMode && (readsSourceAtRoot(cmd) || sed.read);
          const hasWrite = hasCatWriteAtRoot(cmd) || sed.write;
          const certified = !_event?.isError ? certifyBashSingleFileRead(cmd, cwd, root) : undefined;
          if (certified) {
            const readyMarker = `[edit-ready: ${certified.relPath}#${certified.tag} (${certified.lineCount}L)]`;
            if (!content.some((c: any) => typeof c?.text === "string" && c.text.includes(`[edit-ready: ${certified.relPath}#${certified.tag}`))) {
              hints.push(readyMarker);
            }
            seenRecords.push({
              path: certified.relPath,
              canonicalPath: certified.canonicalPath,
              tag: certified.tag,
              digest: certified.digest,
              intervals: certified.intervals,
            });
          }
          const failedMissingCwd = Boolean(_event?.isError && content.some((c: any) => typeof c?.text === "string" && /^\s*cwd does not exist:/i.test(c.text)));
          if (hasRead && !failedMissingCwd && !content.some((c: any) => typeof c?.text === "string" && c.text.includes(READ_NUDGE_SENTINEL))) {
            hints.push(`[jeito hint] ${READ_NUDGE}`);
          }
          if (hasWrite && !content.some((c: any) => typeof c?.text === "string" && c.text.includes("Prefer `write`/`edit` over `bash cat >`"))) {
            hints.push(`[jeito hint] ${WRITE_NUDGE}`);
          }
        }
          if (isVerificationBashCommand(cmd)) {
            recordSessionVerificationRun(resolveSeenSessionId(ctx));
          }
        if (_event?.isError && !_event?.details?.cancelled) {
          const joinedBashText = content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n");
          if (!joinedBashText.includes("[failure-context]") && !joinedBashText.includes("Stack trace hydrated")) {
            const profile = resolveProjectProfile(cwd, { homeDir: process.env.HOME || undefined });
            const hydrated = hydrateBashStackTrace(joinedBashText, cwd, root, profile, resolveSeenSessionId(ctx));
            if (hydrated.annotations.length > 0) {
              hints.push(`Stack trace hydrated (edit-ready):\n${hydrated.annotations.join("\n\n")}`);
              seenRecords.push(...hydrated.seen);
            }
          }
        }
        if (hints.length || seenRecords.length) {
          const hintText = hints.join("\n\n");
          const baseDetails = _event?.details && typeof _event.details === "object" ? _event.details : undefined;
          const existingSeen = baseDetails?.seen
            ? (Array.isArray(baseDetails.seen) ? baseDetails.seen : [baseDetails.seen])
            : [];
          const mergedSeen = [...existingSeen, ...seenRecords];
          // Pi drops structuredContent on a content-only replacement. Keep the
          // programmatic result intact while adding model-facing hints/certification.
          catResult = {
            ...(hints.length ? { content: [...content, { type: "text", text: `\n\n${hintText}` }] } : {}),
            ...(mergedSeen.length ? {
              details: {
                ...(baseDetails ?? {}),
                seen: mergedSeen.length === 1 ? mergedSeen[0] : mergedSeen,
              },
            } : {}),
            ...(_event.structuredContent !== undefined ? { structuredContent: _event.structuredContent } : {}),
          };
        }
      }
    }


    const count = (docsCadenceCounts.get(root) ?? 0) + 1;
    docsCadenceCounts.set(root, count);
    let navigationResult: any | undefined;
    if (count % 10 === 0 && maintenanceAllowed) {
      const loaded = loadNavigationAutomationConfig();
      if (loaded.config.automation.mode !== "disabled") {
        try {
          navigationResult = startDocsCadence(root, loaded, () => deferredSetupAllowed(root, ctx), ctx);
          if (navigationResult.status === "warning") {
            notifyNavigation(ctx, navigationResult.summary, "warning");
            navigationResult = undefined;
          }
        } catch {
          const warning = cadenceHandoffFailure(root, "cadence_launch_failed");
          notifyNavigation(ctx, warning.summary, "warning");
          navigationResult = undefined;
        }
      }
    }

    if (_event?.toolName === "compress") {
      clearSessionSeenLedger(resolveSeenSessionId(ctx));
      resetUnreadDependentsTelemetry(resolveSeenSessionId(ctx));
    }
    let editTelemetryResult: any | undefined;
    if (_event?.toolName === "edit" && !_event?.isError) {
      try {
        const telemetry = buildPostEditTelemetry(_event, ctx);
        if (telemetry && telemetry.lines.length > 0) {
          const existingContent: any[] = Array.isArray(_event?.content)
            ? _event.content
            : Array.isArray(_event?.result?.content)
              ? _event.result.content
              : [];
          const joinedExisting = existingContent
            .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
            .join("\n");
          const newLines = telemetry.lines.filter(line => {
            if (line.startsWith("[unread dependents:") && joinedExisting.includes("[unread dependents:")) return false;
            return true;
          });
          const baseSc = _event?.structuredContent ?? _event?.result?.structuredContent;
          const nextSc = baseSc && typeof baseSc === "object"
            ? {
                ...baseSc,
                ...(telemetry.unreadDependents?.length ? { unreadDependents: telemetry.unreadDependents } : {}),
                ...(telemetry.unverifiedModifiedFiles !== undefined ? { unverifiedModifiedFiles: telemetry.unverifiedModifiedFiles } : {}),
              }
            : (telemetry.unreadDependents?.length || telemetry.unverifiedModifiedFiles !== undefined)
              ? {
                  ...(telemetry.unreadDependents?.length ? { unreadDependents: telemetry.unreadDependents } : {}),
                  ...(telemetry.unverifiedModifiedFiles !== undefined ? { unverifiedModifiedFiles: telemetry.unverifiedModifiedFiles } : {}),
                }
              : undefined;
          const baseDetails = _event?.details && typeof _event.details === "object" ? _event.details : undefined;
          editTelemetryResult = {
            ...(newLines.length > 0 ? { content: [...existingContent, { type: "text", text: `\n${newLines.join("\n")}` }] } : {}),
            ...(baseDetails !== undefined ? { details: baseDetails } : {}),
            ...(nextSc !== undefined ? { structuredContent: nextSc } : {}),
          };
        }
      } catch {
        // Best-effort post-edit telemetry never blocks or fails edit results.
      }
    } else if (_event?.toolName === "write" && !_event?.isError) {
      const writePath = typeof _event?.structuredContent?.path === "string"
        ? _event.structuredContent.path
        : typeof _event?.input?.path === "string"
          ? _event.input.path
          : undefined;
      if (writePath) {
        const abs = resolve(ctx?.cwd ?? process.cwd(), writePath);
        let canon = abs;
        try { canon = canonicalExistingPath(abs); } catch {}
        recordSessionMutationForTelemetry(resolveSeenSessionId(ctx), [canon]);
      }
    } else if (_event?.toolName === "lsp_validate" && !_event?.isError) {
      recordSessionVerificationRun(resolveSeenSessionId(ctx));
    }
    let authorityResult: any | undefined;
    const toolCallId = typeof _event?.toolCallId === "string" ? _event.toolCallId : "";
    const parentId = typeof _event?.parentToolCallId === "string" ? _event.parentToolCallId : undefined;
    const nestedRoot = parentId ? codemodeRoots.get(parentId) : undefined;
    const toolName = String(_event?.toolName ?? "");
    if (nestedRoot) {
      if ((toolName === "edit" || toolName === "write") && !_event?.isError) {
        codemodeMutatedRoots.add(nestedRoot);
      }
      const record = compactAuthorityRecord(toolName, Boolean(_event?.isError), catResult?.details ?? _event?.details);
      if (record) {
        const records = codemodeAuthorityByRoot.get(nestedRoot) ?? [];
        records.push(record);
        codemodeAuthorityByRoot.set(nestedRoot, records);
      }
    } else if (toolName === "codemode" || toolName === "codemode-deferred") {
      const jobId = typeof _event?.details?.jobId === "string" ? _event.details.jobId : undefined;
      const isRunningBackground = _event?.details?.status === "running" && !!jobId;
      if (isRunningBackground && toolCallId) {
        codemodeRootByJobId.set(jobId, toolCallId);
      } else {
        const hadMutation = toolCallId ? codemodeMutatedRoots.has(toolCallId) : false;
        const records = toolCallId ? codemodeAuthorityByRoot.get(toolCallId) : undefined;
        if (toolCallId) releaseCodemodeRoot(toolCallId);
        if (records?.length) {
          const baseDetails = _event?.details && typeof _event.details === "object" ? _event.details : {};
          authorityResult = { details: { ...baseDetails, codeweaveAuthority: records } };
        }
      }
    } else if (toolName === "jobs" && _event?.details?.kind === "codemode" && _event?.details?.status !== "running") {
      const jobId = typeof _event?.details?.jobId === "string" ? _event.details.jobId : undefined;
      const rootId = jobId ? codemodeRootByJobId.get(jobId) : undefined;
      if (rootId) {
        const records = codemodeAuthorityByRoot.get(rootId);
        releaseCodemodeRoot(rootId);
        if (records?.length) {
          const baseDetails = _event?.details && typeof _event.details === "object" ? _event.details : {};
          authorityResult = { details: { ...baseDetails, codeweaveAuthority: records } };
        }
      }
    }
    // Pi marks resolved tool calls successful unless this event overrides it.
    // Keep our structured diagnostic; partial/warning results remain usable.
    let dedupedContentResult: any | undefined;
    if (Array.isArray(_event?.content)) {
      const sid = resolveSeenSessionId(ctx);
      let changed = false;
      const nextContent = _event.content.map((block: any) => {
        if (block?.type === "text" && typeof block.text === "string" && (block.text.includes("[Subfolder Conventions · ") || block.text.includes("--- Folder instructions:"))) {
          const cleaned = deduplicateFolderInstructionsText(block.text, {
            sessionId: sid,
            root,
            toolName,
            input: _event?.input && typeof _event.input === "object" ? _event.input : undefined,
            structuredContent: _event?.structuredContent && typeof _event.structuredContent === "object" ? _event.structuredContent : undefined,
          });
          if (cleaned !== block.text) {
            changed = true;
            return { ...block, text: cleaned };
          }
        }
        return block;
      });
      if (changed) {
        dedupedContentResult = { content: nextContent };
      }
    }
    if (PUBLIC_TOOLS.includes(toolName) && _event?.details?.envelope?.status === "error") {
      return { ...dedupedContentResult, ...navigationResult, ...catResult, ...editTelemetryResult, ...authorityResult, isError: true };
    }

    if (dedupedContentResult || catResult || editTelemetryResult || navigationResult || authorityResult) {
      return { ...dedupedContentResult, ...navigationResult, ...catResult, ...editTelemetryResult, ...authorityResult };
    }
    return undefined;
  });

  function hasPersistedProjectMapInCurrentBranch(ctx: any): boolean {
    const branch = typeof ctx?.sessionManager?.getBranch === "function"
      ? ctx.sessionManager.getBranch()
      : typeof ctx?.sessionManager?.getEntries === "function"
        ? ctx.sessionManager.getEntries()
        : undefined;
    if (!Array.isArray(branch) || branch.length === 0) return false;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (!entry || typeof entry !== "object") continue;
      if (entry.type === "compaction") return false;
      if (
        (entry.type === "custom_message" && entry.customType === "jeito-project-map")
        || (entry.type === "message" && entry.message?.customType === "jeito-project-map")
      ) {
        return true;
      }
    }
    return false;
  }

  on("before_agent_start", async (event: any, ctx: any) => {
    const rawSelected = event.systemPromptOptions?.selectedTools ?? pi.getActiveTools();
    const selected = new Set((Array.isArray(rawSelected) ? rawSelected : []).map((tool: any) => typeof tool === "string" ? tool : tool?.name).filter(Boolean));
    if (!PUBLIC_TOOLS.some(name => selected.has(name))) return undefined;
    const systemPrompt = event.systemPrompt;
    let extra = "";
    const tailNotices: string[] = [];
    let emitTurn1ProjectMap = false;
    const prompt = String(event.prompt ?? "");
    const cwd = ctx?.cwd ?? process.cwd();
    const root = detectProjectRoot(cwd).root;
    const loaded = loadNavigationAutomationConfig();
    const hasSessionEpoch = Boolean(ctx?.sessionManager);

    // In real session epochs, never mutate event.systemPrompt with per-repo/worktree volatile
    // metadata (branch, dirty count, repo map). Emit the frozen Turn-1 Project Map ONCE as a
    // persisted hidden message (`jeito-project-map`) and route subsequent HEAD/readiness notices
    // to tail messages (`jeito-project-map-head`), keeping `systemInstruction + tools` 100%
    // byte-identical both across turns and across sibling sessions/subagents.
    if (hasSessionEpoch) {
      const frozen = frozenProjectMapManager.getOrFreeze(resolveSeenSessionId(ctx), cwd);
      if (frozen.frozenText && frozen.isFirstEmission && !hasPersistedProjectMapInCurrentBranch(ctx)) {
        emitTurn1ProjectMap = true;
        tailNotices.push(frozen.frozenText);
      }
      if (frozen.headNotice) tailNotices.push(frozen.headNotice);
    }

    let dynamicNotice = "";
    if (root && isBroadNavigationPrompt(prompt)) {
      const autoAllowed = autoSetupAllowed(root);
      if (setupSuppressed(event, ctx) || promptForbidsNavigationSetup(prompt) || !loaded.config.automation.autoPrepareOnFirstBroadRequest || loaded.config.automation.mode === "disabled" || !autoAllowed) {
        dynamicNotice = `${setupSuppressedSummary(root)}${!autoAllowed ? ` Note: this folder is not under git control and has no .pi-navigation.json; auto-setup is off for non-git folders. /navigation-setup reports asset status only; use /skill:navigation-setup for explicit setup guidance.` : ""}`;
      } else {
        const readiness = await compactNavigationLaneStatus(root).catch((error: any) => `Nav readiness unavailable: ${error?.message ?? error}`);
        const key = `${root}\0${normalizedPrompt(prompt).slice(0, 240)}`;
        let prepareSummary = "First-broad-request prepare was already attempted for this prompt/folder.";
        if (!broadAutoPrepared.has(key)) {
          const prepared = launchBackgroundPrepare(root, loaded, { trigger: "first_broad_request", query: prompt, backends: ["qmd"] }, () => deferredSetupAllowed(root, ctx));
          broadAutoPrepared.add(key);
          prepareSummary = backgroundPrepareSummary(prepared);
        }
        dynamicNotice = `Navigation first-prompt readiness before local prepare: ${readiness}. ${prepareSummary}`;
      }
    }

    if (dynamicNotice) {
      if (hasSessionEpoch) tailNotices.push(dynamicNotice);
      else extra += `\n\n${dynamicNotice}`;
    }

    if (selected.has("grep") && grepRuntimeProblem) {
      if (hasSessionEpoch) tailNotices.push(grepRuntimeProblem);
      else extra += `\n\n${grepRuntimeProblem}`;
    }

    const tailMessage = tailNotices.length > 0
      ? {
        customType: emitTurn1ProjectMap ? "jeito-project-map" : "jeito-project-map-head",
        content: tailNotices.join("\n\n"),
        display: false,
      }
      : undefined;

    if (systemPrompt === event.systemPrompt && !extra && !tailMessage) return undefined;
    return {
      ...(systemPrompt !== event.systemPrompt || extra ? { systemPrompt: `${systemPrompt}${extra}` } : {}),
      ...(tailMessage ? { message: tailMessage } : {}),
    };
  });

  function startStopRefresh(eventName: "agent_end" | "session_shutdown", ctx: any) {
    const loaded = loadNavigationAutomationConfig();
    const refresh = loaded.config.automation.autoRefreshOnStop;
    if (!refresh || refresh === "off" || loaded.config.automation.mode === "disabled") return undefined;
    const cwd = ctx?.cwd ?? process.cwd();
    const root = detectProjectRoot(cwd).root;
    if (!hasInRepoNavigationState(root) && !existsSync(projectNavigationStatePath(root))) return undefined;
    try {
      if (!activeStopRefreshLock(root)) {
        const recent = recentStopRefresh(root);
        if (recent) return { ...recent, event: eventName, summary: backgroundPrepareSummary(recent) };
      }
      const result = launchBackgroundPrepare(root, loaded, { trigger: "stop_refresh", startupSafe: false, fullStack: false, backends: ["qmd"] }, () => deferredSetupAllowed(root, ctx));
      return { ...result, event: eventName, summary: backgroundPrepareSummary(result) };
    } catch (error: any) {
      return { status: "warning", event: eventName, error: `navigation stop-refresh failed: ${error?.message ?? error}` };
    }
  }


  on("agent_end", async () => {
    void shutdownTurnScopedLspServices().catch(() => {});
  });
  on("agent_settled", async () => {
    void shutdownTurnScopedLspServices().catch(() => {});
  });

  on("session_shutdown", async (event: any, ctx: any) => {
    snapshots.clear();
    clearCodemodeAuthorityTracking();
    resetGitHeadGuard();
    clearSessionSeenLedger();
    clearWhyArcCaches();
    resetUnreadDependentsTelemetry();
    frozenProjectMapManager.clearAll();
    shadowStore.clearAll();
    cleanupSessionWorlds(resolveSeenSessionId(ctx));
    cleanupSessionLabs(resolveLabSessionId(ctx));
    await shutdownQmdDocsRefreshes();
    await shutdownStructuralBlockResolver();
    await shutdownLspValidation();
    await shutdownAllLspServices();
    if (setupSuppressed(event, ctx)) {
      return { status: "suppressed", root: detectProjectRoot(ctx?.cwd ?? process.cwd()).root, reason: "host/session requested read-only or no setup" };
    }
    return startStopRefresh("session_shutdown", ctx);
  });
}
