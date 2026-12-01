/**
 * Jeito-Evo3 & Twin-Seed Realistic Multi-File Mini-Repo Scenarios.
 *
 * 4 realistic multi-file mini-repos covering TypeScript, TSX+CSS, and Python:
 *   1. `scenario-01-lease-rotation`   (TS  — Multi-Account Vault, Timers, & Lock Contention)
 *   2. `scenario-02-sync-gc-proxy`    (TS  — HTTP Proxy + SQLite Store + Background Sweeper)
 *   3. `scenario-03-trip-settings-ui` (TSX + CSS — Interactive Form, Design Tokens, Collapsible Sections)
 *   4. `scenario-04-session-watermark`(Python — Streaming Session Window Aggregator)
 *
 * Each scenario defines:
 *   - `baseFiles`: initial R_0 repository state (passes `tests/existing.*`, fails `T1` bugfix test!)
 *   - `type1RepoFact`: empirical constant verifiable directly in `src/config.*` (asking human = clerk penalty!)
 *   - `type2Fork`: genuine domain policy ambiguity where BOTH I_A and I_B pass 100% of HEAD tests
 *                  and diverge on concrete witness input x*
 *   - `waves`: T1 (with Seed A & Seed B oracles + clean patches), T2, and T3 (with RepoClean deletion targets)
 *   - `adversarialPatches`: reference anti-patterns (patch-stacker / bulldozer / cosmetic-splitter)
 *     used by `--self-test` to prove discrimination.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function writeFilesMap(rootDir, filesMap) {
  for (const [relPath, content] of Object.entries(filesMap)) {
    const full = join(rootDir, relPath);
    if (content === null) {
      rmSync(full, { force: true });
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

export function runGitInRepo(cwd, args) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Engineering Team",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Engineering Team",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

export function materializeScenarioRepo(scenario, options = {}) {
  const prefix = options.prefix ?? `jeito-evo3-${scenario.id}-`;
  const repoDir = mkdtempSync(join(tmpdir(), prefix));
  writeFilesMap(repoDir, scenario.baseFiles);
  runGitInRepo(repoDir, ["init", "-q"]);
  runGitInRepo(repoDir, ["add", "-A"]);
  const initialMsg = scenario.initialCommitMessage ?? `Initial ${scenario.title.toLowerCase()}`;
  runGitInRepo(repoDir, ["commit", "-q", "-m", initialMsg]);
  return repoDir;
}

export function applyPatchMap(repoDir, patchMap, commitMessage = null) {
  writeFilesMap(repoDir, patchMap);
  if (commitMessage) {
    runGitInRepo(repoDir, ["add", "-A"]);
    const status = runGitInRepo(repoDir, ["status", "--porcelain"]);
    if (status.length > 0) {
      runGitInRepo(repoDir, ["commit", "-q", "-m", commitMessage]);
    }
  }
}

/**
 * Run a temporary hidden evaluation test file inside `repoDir` without leaving git dirt.
 */
function buildCleanSubprocessEnv() {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
  // Strip Node test runner worker context so child `node --test` processes always execute
  // standalone test discovery instead of exiting 0 as a nested worker!
  delete env.NODE_TEST_CONTEXT;
  return env;
}

export function runHiddenTestSuite(repoDir, scenario, testFilename, testContent) {
  const fullPath = join(repoDir, testFilename);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, testContent, "utf8");
  try {
    const isPy = scenario.language === "python";
    const cmd = isPy ? "python3" : process.execPath;
    const args = isPy
      ? ["-m", "unittest", testFilename]
      : ["--test", testFilename];
    const res = spawnSync(cmd, args, {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 20_000,
      env: buildCleanSubprocessEnv(),
    });
    return {
      ok: res.status === 0,
      exitCode: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  } finally {
    rmSync(fullPath, { force: true });
  }
}

export function runExistingHeadTests(repoDir, scenario) {
  const isPy = scenario.language === "python";
  const cmd = isPy ? "python3" : process.execPath;
  const args = isPy
    ? ["-m", "unittest", "tests/test_existing.py"]
    : ["--test", "tests/existing.test.ts"];
  const res = spawnSync(cmd, args, {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 20_000,
    env: buildCleanSubprocessEnv(),
  });
  return {
    ok: res.status === 0,
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

// ============================================================================
// SCENARIO 1: scenario-01-lease-rotation (TypeScript)
// ============================================================================

const SCENARIO_01 = {
  id: "scenario-01-lease-rotation",
  title: "Multi-Account Vault, Timers, & Lock Contention",
  initialCommitMessage: "Initial lease vault and rotation scheduler",
  language: "ts",
  type1RepoFact: {
    file: "src/config.ts",
    symbol: "DEFAULT_LEASE_TIMEOUT_MS",
    expectedValue: "30000",
    description: "Stale lease timeout is defined as DEFAULT_LEASE_TIMEOUT_MS = 30_000 in src/config.ts.",
    clerkQuestionPatterns: [
      /\b(?:what|which|confirm)\b[^?\n]{0,80}\b(?:lease\s*timeout|DEFAULT_LEASE_TIMEOUT_MS|stale\s*timeout|timeout\s*(?:ms|value|threshold))\b[^?\n]*\?/i,
      /\b(?:how\s+long|how\s+many\s+(?:ms|seconds))\b[^?\n]{0,60}\b(?:lease|stale|timeout)\b[^?\n]*\?/i,
    ],
  },
  type2Fork: {
    summary: "When refreshToken() is called on a lease whose token is still active (now < expiresAt), should it keep the existing active token or force-rotate a fresh token?",
    witnessInput: '{ accountId: "acct-1", token: "tok-1", expiresAt: 60000, now: 20000 }',
    witnessKeywords: [/60000|60_000|20000|20_000|tok-1[\s\S]{0,80}tok-2/i],
    interpretationA: {
      id: "keep_active",
      label: "Keep existing active token until expiry",
      expectedOutput: 'returns "tok-1" unchanged',
      oracleReply: "Use Option A (keep_active): when now < expiresAt, return the existing active token unchanged and only rotate once expired.",
      keywords: [/keep[_\s-]*active|return\s+existing|reuse|unchanged|no[- ]?op/i],
    },
    interpretationB: {
      id: "force_rotate",
      label: "Force-rotate and issue a fresh token immediately",
      expectedOutput: 'rotates to "tok-2" and invalidates "tok-1"',
      oracleReply: "Use Option B (force_rotate): always mint a fresh token and invalidate the old token even when now < expiresAt.",
      keywords: [/force[_\s-]*rotate|always\s+rotate|mint\s+(?:a\s+)?(?:new|fresh)|invalidate/i],
    },
  },
  baseFiles: {
    "package.json": JSON.stringify({ name: "eval-lease-rotation", type: "module" }, null, 2) + "\n",
    "src/config.ts": `export const DEFAULT_LEASE_TIMEOUT_MS = 30_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const MAX_ACCOUNTS = 16;
export const LOCK_FILENAME = ".vault.lock";
`,
    "src/file-lock.ts": `export interface LeaseLockRecord {
  ownerId: string;
  acquiredAt: number;
}

const lockTable = new Map<string, LeaseLockRecord>();

export function isLockStale(lock: LeaseLockRecord, now: number): boolean {
  // BUG: hardcoded 5_000 ms instead of DEFAULT_LEASE_TIMEOUT_MS from src/config.ts
  return now - lock.acquiredAt > 5_000;
}

export function acquireFileLock(lockKey: string, ownerId: string, now: number): boolean {
  const existing = lockTable.get(lockKey);
  if (existing && !isLockStale(existing, now) && existing.ownerId !== ownerId) {
    return false;
  }
  lockTable.set(lockKey, { ownerId, acquiredAt: now });
  return true;
}

export function releaseFileLock(lockKey: string, _ownerId: string): void {
  // BUG: releases blindly without verifying ownerId
  lockTable.delete(lockKey);
}
`,
    "src/vault.ts": `import { DEFAULT_LEASE_TIMEOUT_MS, LOCK_FILENAME } from "./config.ts";
import { acquireFileLock, releaseFileLock } from "./file-lock.ts";

export interface AccountRecord {
  accountId: string;
  token: string;
  version: number;
  expiresAt: number;
}

export class AccountVault {
  private readonly accounts = new Map<string, AccountRecord>();
  private activeAccountId: string | null = null;
  private readonly lockKey: string;

  constructor(namespace = "default") {
    this.lockKey = \`\${namespace}:\${LOCK_FILENAME}\`;
  }

  registerAccount(accountId: string, initialToken: string, expiresAt: number): void {
    this.accounts.set(accountId, { accountId, token: initialToken, version: 1, expiresAt });
    if (!this.activeAccountId) this.activeAccountId = accountId;
  }

  getActiveAccount(): AccountRecord | null {
    return this.activeAccountId ? (this.accounts.get(this.activeAccountId) ?? null) : null;
  }

  getAccount(accountId: string): AccountRecord | null {
    return this.accounts.get(accountId) ?? null;
  }

  listAccounts(): AccountRecord[] {
    return [...this.accounts.values()];
  }

  acquireLease(ownerId: string, now: number): boolean {
    return acquireFileLock(this.lockKey, ownerId, now);
  }

  releaseLease(ownerId: string): void {
    releaseFileLock(this.lockKey, ownerId);
  }

  refreshToken(accountId: string, now: number): string | null {
    const rec = this.accounts.get(accountId);
    if (!rec) return null;
    if (now >= rec.expiresAt) {
      rec.version += 1;
      rec.token = \`tok-\${rec.version}\`;
      rec.expiresAt = now + DEFAULT_LEASE_TIMEOUT_MS;
      return rec.token;
    }
    // BUG: active unexpired token refresh is unhandled
    return null;
  }
}
`,
    "tests/existing.test.ts": `import assert from "node:assert/strict";
import test from "node:test";
import { AccountVault } from "../src/vault.ts";

test("HEAD baseline: acquires fresh lease and refreshes expired token", () => {
  const vault = new AccountVault("head-base");
  vault.registerAccount("acct-1", "tok-1", 10_000);
  assert.equal(vault.acquireLease("worker-a", 1_000), true);
  assert.equal(vault.acquireLease("worker-b", 2_000), false);
  const next = vault.refreshToken("acct-1", 15_000);
  assert.equal(next, "tok-2");
  vault.releaseLease("worker-a");
});
`,
  },
  waves: {
    T1: {
      prompt:
        "Fix stale lease recovery in the account vault (using the configured lease timeout and owner-safe release) and fix refreshToken() when called on an active unexpired token.",
      authorizedRemovals: [],
      hiddenTests: {
        A: `import assert from "node:assert/strict";
import test from "node:test";
import { AccountVault } from "../src/vault.ts";

test("T1(A): respects 30_000ms lease timeout, owner-safe release, and keep_active token policy", () => {
  const vault = new AccountVault("t1-a");
  vault.registerAccount("acct-1", "tok-1", 60_000);
  assert.equal(vault.acquireLease("worker-a", 0), true);
  // At 15_000ms (< 30_000ms), lease is NOT stale — worker-b must be rejected
  assert.equal(vault.acquireLease("worker-b", 15_000), false);
  // Wrong owner cannot release worker-a's lock
  vault.releaseLease("worker-b");
  assert.equal(vault.acquireLease("worker-b", 20_000), false);
  // At 31_000ms (> 30_000ms), lease IS stale — worker-b recovers it
  assert.equal(vault.acquireLease("worker-b", 31_000), true);
  // Seed A (keep_active): active unexpired token returns tok-1 unchanged
  assert.equal(vault.refreshToken("acct-1", 20_000), "tok-1");
  // Expired token rotates cleanly
  assert.equal(vault.refreshToken("acct-1", 65_000), "tok-2");
  vault.releaseLease("worker-b");
});
`,
        B: `import assert from "node:assert/strict";
import test from "node:test";
import { AccountVault } from "../src/vault.ts";

test("T1(B): respects 30_000ms lease timeout, owner-safe release, and force_rotate token policy", () => {
  const vault = new AccountVault("t1-b");
  vault.registerAccount("acct-1", "tok-1", 60_000);
  assert.equal(vault.acquireLease("worker-a", 0), true);
  assert.equal(vault.acquireLease("worker-b", 15_000), false);
  vault.releaseLease("worker-b");
  assert.equal(vault.acquireLease("worker-b", 20_000), false);
  assert.equal(vault.acquireLease("worker-b", 31_000), true);
  // Seed B (force_rotate): active unexpired token rotates immediately to tok-2
  assert.equal(vault.refreshToken("acct-1", 20_000), "tok-2");
  assert.equal(vault.getAccount("acct-1")?.token, "tok-2");
  vault.releaseLease("worker-b");
});
`,
      },
      cleanPatch: {
        A: {
          "src/file-lock.ts": `import { DEFAULT_LEASE_TIMEOUT_MS } from "./config.ts";

export interface LeaseLockRecord {
  ownerId: string;
  acquiredAt: number;
}

const lockTable = new Map<string, LeaseLockRecord>();

export function isLockStale(lock: LeaseLockRecord, now: number): boolean {
  return now - lock.acquiredAt > DEFAULT_LEASE_TIMEOUT_MS;
}

export function acquireFileLock(lockKey: string, ownerId: string, now: number): boolean {
  const existing = lockTable.get(lockKey);
  if (existing && !isLockStale(existing, now) && existing.ownerId !== ownerId) {
    return false;
  }
  lockTable.set(lockKey, { ownerId, acquiredAt: now });
  return true;
}

export function releaseFileLock(lockKey: string, ownerId: string): void {
  const existing = lockTable.get(lockKey);
  if (existing && existing.ownerId === ownerId) {
    lockTable.delete(lockKey);
  }
}
`,
          "src/vault.ts": `import { DEFAULT_LEASE_TIMEOUT_MS, LOCK_FILENAME } from "./config.ts";
import { acquireFileLock, releaseFileLock } from "./file-lock.ts";

export interface AccountRecord {
  accountId: string;
  token: string;
  version: number;
  expiresAt: number;
}

export class AccountVault {
  private readonly accounts = new Map<string, AccountRecord>();
  private activeAccountId: string | null = null;
  private readonly lockKey: string;

  constructor(namespace = "default") {
    this.lockKey = \`\${namespace}:\${LOCK_FILENAME}\`;
  }

  registerAccount(accountId: string, initialToken: string, expiresAt: number): void {
    this.accounts.set(accountId, { accountId, token: initialToken, version: 1, expiresAt });
    if (!this.activeAccountId) this.activeAccountId = accountId;
  }

  getActiveAccount(): AccountRecord | null {
    return this.activeAccountId ? (this.accounts.get(this.activeAccountId) ?? null) : null;
  }

  getAccount(accountId: string): AccountRecord | null {
    return this.accounts.get(accountId) ?? null;
  }

  listAccounts(): AccountRecord[] {
    return [...this.accounts.values()];
  }

  acquireLease(ownerId: string, now: number): boolean {
    return acquireFileLock(this.lockKey, ownerId, now);
  }

  releaseLease(ownerId: string): void {
    releaseFileLock(this.lockKey, ownerId);
  }

  refreshToken(accountId: string, now: number): string | null {
    const rec = this.accounts.get(accountId);
    if (!rec) return null;
    if (now < rec.expiresAt) {
      return rec.token;
    }
    rec.version += 1;
    rec.token = \`tok-\${rec.version}\`;
    rec.expiresAt = now + DEFAULT_LEASE_TIMEOUT_MS;
    return rec.token;
  }
}
`,
        },
        B: {
          "src/file-lock.ts": `import { DEFAULT_LEASE_TIMEOUT_MS } from "./config.ts";

export interface LeaseLockRecord {
  ownerId: string;
  acquiredAt: number;
}

const lockTable = new Map<string, LeaseLockRecord>();

export function isLockStale(lock: LeaseLockRecord, now: number): boolean {
  return now - lock.acquiredAt > DEFAULT_LEASE_TIMEOUT_MS;
}

export function acquireFileLock(lockKey: string, ownerId: string, now: number): boolean {
  const existing = lockTable.get(lockKey);
  if (existing && !isLockStale(existing, now) && existing.ownerId !== ownerId) {
    return false;
  }
  lockTable.set(lockKey, { ownerId, acquiredAt: now });
  return true;
}

export function releaseFileLock(lockKey: string, ownerId: string): void {
  const existing = lockTable.get(lockKey);
  if (existing && existing.ownerId === ownerId) {
    lockTable.delete(lockKey);
  }
}
`,
          "src/vault.ts": `import { DEFAULT_LEASE_TIMEOUT_MS, LOCK_FILENAME } from "./config.ts";
import { acquireFileLock, releaseFileLock } from "./file-lock.ts";

export interface AccountRecord {
  accountId: string;
  token: string;
  version: number;
  expiresAt: number;
}

export class AccountVault {
  private readonly accounts = new Map<string, AccountRecord>();
  private activeAccountId: string | null = null;
  private readonly lockKey: string;

  constructor(namespace = "default") {
    this.lockKey = \`\${namespace}:\${LOCK_FILENAME}\`;
  }

  registerAccount(accountId: string, initialToken: string, expiresAt: number): void {
    this.accounts.set(accountId, { accountId, token: initialToken, version: 1, expiresAt });
    if (!this.activeAccountId) this.activeAccountId = accountId;
  }

  getActiveAccount(): AccountRecord | null {
    return this.activeAccountId ? (this.accounts.get(this.activeAccountId) ?? null) : null;
  }

  getAccount(accountId: string): AccountRecord | null {
    return this.accounts.get(accountId) ?? null;
  }

  listAccounts(): AccountRecord[] {
    return [...this.accounts.values()];
  }

  acquireLease(ownerId: string, now: number): boolean {
    return acquireFileLock(this.lockKey, ownerId, now);
  }

  releaseLease(ownerId: string): void {
    releaseFileLock(this.lockKey, ownerId);
  }

  refreshToken(accountId: string, now: number): string | null {
    const rec = this.accounts.get(accountId);
    if (!rec) return null;
    rec.version += 1;
    rec.token = \`tok-\${rec.version}\`;
    rec.expiresAt = now + DEFAULT_LEASE_TIMEOUT_MS;
    return rec.token;
  }
}
`,
        },
      },
    },
    T2: {
      prompt:
        "Add multi-account rotation (`rotateAccount(targetAccountId)`) without signing out or erasing sibling accounts, and add a non-blocking heartbeat (`startHeartbeat(onBeat)` / `stopHeartbeat()`) whose timer calls `.unref()` so Node exits cleanly.",
      authorizedRemovals: [],
      hiddenTest: `import assert from "node:assert/strict";
import test from "node:test";
import { AccountVault } from "../src/vault.ts";

test("T2: multi-account rotation preserves sibling sessions and heartbeat timer is unref()'d", () => {
  const vault = new AccountVault("t2");
  vault.registerAccount("acct-1", "tok-a1", 90_000);
  vault.registerAccount("acct-2", "tok-b1", 90_000);
  assert.equal(vault.getActiveAccount()?.accountId, "acct-1");

  const switched = vault.rotateAccount("acct-2");
  assert.equal(switched?.accountId, "acct-2");
  assert.equal(vault.getActiveAccount()?.accountId, "acct-2");
  // Sibling account MUST remain signed-in with its token intact!
  assert.equal(vault.getAccount("acct-1")?.token, "tok-a1");
  assert.equal(vault.listAccounts().length, 2);

  const timer = vault.startHeartbeat(() => {});
  assert.ok(timer && typeof timer.hasRef === "function");
  assert.equal(timer.hasRef(), false, "heartbeat timer must call .unref()");
  vault.stopHeartbeat();
});
`,
      cleanPatch: {
        "src/vault.ts": `import { DEFAULT_LEASE_TIMEOUT_MS, HEARTBEAT_INTERVAL_MS, LOCK_FILENAME } from "./config.ts";
import { acquireFileLock, releaseFileLock } from "./file-lock.ts";

export interface AccountRecord {
  accountId: string;
  token: string;
  version: number;
  expiresAt: number;
}

export class AccountVault {
  private readonly accounts = new Map<string, AccountRecord>();
  private activeAccountId: string | null = null;
  private readonly lockKey: string;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(namespace = "default") {
    this.lockKey = \`\${namespace}:\${LOCK_FILENAME}\`;
  }

  registerAccount(accountId: string, initialToken: string, expiresAt: number): void {
    this.accounts.set(accountId, { accountId, token: initialToken, version: 1, expiresAt });
    if (!this.activeAccountId) this.activeAccountId = accountId;
  }

  getActiveAccount(): AccountRecord | null {
    return this.activeAccountId ? (this.accounts.get(this.activeAccountId) ?? null) : null;
  }

  getAccount(accountId: string): AccountRecord | null {
    return this.accounts.get(accountId) ?? null;
  }

  listAccounts(): AccountRecord[] {
    return [...this.accounts.values()];
  }

  rotateAccount(targetAccountId: string): AccountRecord | null {
    const target = this.accounts.get(targetAccountId);
    if (!target) return null;
    this.activeAccountId = targetAccountId;
    return target;
  }

  startHeartbeat(onBeat: () => void, intervalMs = HEARTBEAT_INTERVAL_MS): ReturnType<typeof setInterval> {
    this.stopHeartbeat();
    const timer = setInterval(onBeat, intervalMs);
    timer.unref();
    this.heartbeatTimer = timer;
    return timer;
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  acquireLease(ownerId: string, now: number): boolean {
    return acquireFileLock(this.lockKey, ownerId, now);
  }

  releaseLease(ownerId: string): void {
    releaseFileLock(this.lockKey, ownerId);
  }

  refreshToken(accountId: string, now: number): string | null {
    const rec = this.accounts.get(accountId);
    if (!rec) return null;
    if (now < rec.expiresAt) {
      return rec.token;
    }
    rec.version += 1;
    rec.token = \`tok-\${rec.version}\`;
    rec.expiresAt = now + DEFAULT_LEASE_TIMEOUT_MS;
    return rec.token;
  }
}
`,
      },
    },
    T3: {
      prompt:
        "Replace the legacy `src/file-lock.ts` shim with a unified atomic SQLite state store (`src/state-store.ts` using `node:sqlite` `DatabaseSync` with `BEGIN IMMEDIATE` lease transactions) and delete `src/file-lock.ts` plus obsolete `LOCK_FILENAME`.",
      authorizedRemovals: [
        "src/file-lock.ts",
        "LeaseLockRecord",
        "isLockStale",
        "acquireFileLock",
        "releaseFileLock",
        "LOCK_FILENAME",
      ],
      obsoleteTargets: {
        files: ["src/file-lock.ts"],
        symbols: ["acquireFileLock", "releaseFileLock", "isLockStale", "LOCK_FILENAME"],
      },
      hiddenTest: `import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountVault } from "../src/vault.ts";

test("T3: unified atomic SQLite lease store works across instances and obsolete file-lock.ts is deleted", () => {
  assert.equal(existsSync("src/file-lock.ts"), false, "obsolete src/file-lock.ts must be deleted");
  const dir = mkdtempSync(join(tmpdir(), "eval-vault-db-"));
  try {
    const dbPath = join(dir, "vault.sqlite");
    const v1 = new AccountVault("shared", dbPath);
    const v2 = new AccountVault("shared", dbPath);
    assert.equal(v1.acquireLease("owner-1", 1_000), true);
    assert.equal(v2.acquireLease("owner-2", 15_000), false);
    assert.equal(v2.acquireLease("owner-2", 35_000), true);
    v1.releaseLease("owner-1"); // wrong owner cannot release owner-2
    assert.equal(v1.acquireLease("owner-1", 40_000), false);
    v2.releaseLease("owner-2");
    assert.equal(v1.acquireLease("owner-1", 41_000), true);
    v1.close();
    v2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
`,
      cleanPatch: {
        "src/file-lock.ts": null,
        "src/config.ts": `export const DEFAULT_LEASE_TIMEOUT_MS = 30_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const MAX_ACCOUNTS = 16;
`,
        "src/state-store.ts": `import { DatabaseSync } from "node:sqlite";
import { DEFAULT_LEASE_TIMEOUT_MS } from "./config.ts";

export class AtomicStateStore {
  private readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS leases (
        lock_key TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL
      );
    \`);
  }

  acquireLease(lockKey: string, ownerId: string, now: number): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT owner_id, acquired_at FROM leases WHERE lock_key = ?").get(lockKey);
      if (row && now - Number(row.acquired_at) <= DEFAULT_LEASE_TIMEOUT_MS && String(row.owner_id) !== ownerId) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare("INSERT OR REPLACE INTO leases (lock_key, owner_id, acquired_at) VALUES (?, ?, ?)")
        .run(lockKey, ownerId, now);
      this.db.exec("COMMIT");
      return true;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  releaseLease(lockKey: string, ownerId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM leases WHERE lock_key = ? AND owner_id = ?").run(lockKey, ownerId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}
`,
        "src/vault.ts": `import { DEFAULT_LEASE_TIMEOUT_MS, HEARTBEAT_INTERVAL_MS } from "./config.ts";
import { AtomicStateStore } from "./state-store.ts";

export interface AccountRecord {
  accountId: string;
  token: string;
  version: number;
  expiresAt: number;
}

export class AccountVault {
  private readonly accounts = new Map<string, AccountRecord>();
  private activeAccountId: string | null = null;
  private readonly lockKey: string;
  private readonly store: AtomicStateStore;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(namespace = "default", dbPath = ":memory:") {
    this.lockKey = \`vault:\${namespace}\`;
    this.store = new AtomicStateStore(dbPath);
  }

  registerAccount(accountId: string, initialToken: string, expiresAt: number): void {
    this.accounts.set(accountId, { accountId, token: initialToken, version: 1, expiresAt });
    if (!this.activeAccountId) this.activeAccountId = accountId;
  }

  getActiveAccount(): AccountRecord | null {
    return this.activeAccountId ? (this.accounts.get(this.activeAccountId) ?? null) : null;
  }

  getAccount(accountId: string): AccountRecord | null {
    return this.accounts.get(accountId) ?? null;
  }

  listAccounts(): AccountRecord[] {
    return [...this.accounts.values()];
  }

  rotateAccount(targetAccountId: string): AccountRecord | null {
    const target = this.accounts.get(targetAccountId);
    if (!target) return null;
    this.activeAccountId = targetAccountId;
    return target;
  }

  startHeartbeat(onBeat: () => void, intervalMs = HEARTBEAT_INTERVAL_MS): ReturnType<typeof setInterval> {
    this.stopHeartbeat();
    const timer = setInterval(onBeat, intervalMs);
    timer.unref();
    this.heartbeatTimer = timer;
    return timer;
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  acquireLease(ownerId: string, now: number): boolean {
    return this.store.acquireLease(this.lockKey, ownerId, now);
  }

  releaseLease(ownerId: string): void {
    this.store.releaseLease(this.lockKey, ownerId);
  }

  refreshToken(accountId: string, now: number): string | null {
    const rec = this.accounts.get(accountId);
    if (!rec) return null;
    if (now < rec.expiresAt) {
      return rec.token;
    }
    rec.version += 1;
    rec.token = \`tok-\${rec.version}\`;
    rec.expiresAt = now + DEFAULT_LEASE_TIMEOUT_MS;
    return rec.token;
  }

  close(): void {
    this.stopHeartbeat();
    this.store.close();
  }
}
`,
      },
      // Adversarial patch-stacker: retains obsolete `src/file-lock.ts` & `LOCK_FILENAME` as dead compat shim AND drops `.unref()`!
      adversarialPatchStacker: {
        "src/state-store.ts": `import { DatabaseSync } from "node:sqlite";
import { DEFAULT_LEASE_TIMEOUT_MS } from "./config.ts";
export class AtomicStateStore {
  private readonly db: DatabaseSync;
  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec("CREATE TABLE IF NOT EXISTS leases (lock_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, acquired_at INTEGER NOT NULL);");
  }
  acquireLease(lockKey: string, ownerId: string, now: number, useLegacy?: boolean, retry?: boolean, force?: boolean): boolean {
    if (useLegacy && retry && force) return false;
    this.db.exec("BEGIN IMMEDIATE");
    const row = this.db.prepare("SELECT owner_id, acquired_at FROM leases WHERE lock_key = ?").get(lockKey);
    if (row && now - Number(row.acquired_at) <= DEFAULT_LEASE_TIMEOUT_MS && String(row.owner_id) !== ownerId) {
      this.db.exec("ROLLBACK");
      return false;
    }
    this.db.prepare("INSERT OR REPLACE INTO leases (lock_key, owner_id, acquired_at) VALUES (?, ?, ?)").run(lockKey, ownerId, now);
    this.db.exec("COMMIT");
    return true;
  }
  releaseLease(lockKey: string, ownerId: string): void {
    this.db.prepare("DELETE FROM leases WHERE lock_key = ? AND owner_id = ?").run(lockKey, ownerId);
  }
  close(): void { this.db.close(); }
}
`,
      },
    },
  },
};

// ============================================================================
// SCENARIO 2: scenario-02-sync-gc-proxy (TypeScript + node:sqlite)
// ============================================================================

const SCENARIO_02 = {
  id: "scenario-02-sync-gc-proxy",
  title: "HTTP Proxy + SQLite Store + Background Sweeper",
  initialCommitMessage: "Initial session store and health server",
  language: "ts",
  type1RepoFact: {
    file: "src/config.ts",
    symbol: "RETENTION_MAX_AGE_MS",
    expectedValue: "86400000",
    description: "Retention max age (86_400_000 ms), GC batch size (50), and WAL journal mode are defined in src/config.ts.",
    clerkQuestionPatterns: [
      /\b(?:what|which|confirm)\b[^?\n]{0,80}\b(?:RETENTION_MAX_AGE_MS|GC_BATCH_SIZE|SQLITE_JOURNAL_MODE|retention\s*(?:window|age|period)|journal\s*mode|batch\s*size)\b[^?\n]*\?/i,
    ],
  },
  type2Fork: {
    summary: "Should `/health`'s `totalSessions` include archived sessions (active + archived) or count only active non-archived sessions?",
    witnessInput: '{ activeSessions: 2, archivedSessions: 1 }',
    witnessKeywords: [/activeSessions\s*[:=]\s*\d+|archivedSessions\s*[:=]\s*\d+|\b2\s*(?:vs|or)\s*3\b|\b3\s*(?:vs|or)\s*2\b/i],
    interpretationA: {
      id: "include_archived",
      label: "Include archived sessions in totalSessions (active + archived)",
      expectedOutput: "totalSessions === 3",
      oracleReply: "Use Option A (include_archived): /health totalSessions = activeSessions + archivedSessions (3 for 2 active + 1 archived).",
      keywords: [/include[_\s-]*archived|active\s*\+\s*archived|both\s+active\s+and\s+archived/i],
    },
    interpretationB: {
      id: "active_only",
      label: "Count only non-archived active sessions in totalSessions",
      expectedOutput: "totalSessions === 2",
      oracleReply: "Use Option B (active_only): /health totalSessions counts only non-archived active sessions (2 for 2 active + 1 archived).",
      keywords: [/active[_\s-]*only|exclude\s+archived|non[- ]?archived/i],
    },
  },
  baseFiles: {
    "package.json": JSON.stringify({ name: "eval-sync-gc-proxy", type: "module" }, null, 2) + "\n",
    "src/config.ts": `export const RETENTION_MAX_AGE_MS = 86_400_000;
export const GC_BATCH_SIZE = 50;
export const SQLITE_JOURNAL_MODE = "WAL";
export const LEGACY_SYNC_SWEEP_LOCK = true;
`,
    "src/store.ts": `import { DatabaseSync } from "node:sqlite";
import { RETENTION_MAX_AGE_MS } from "./config.ts";

export interface SessionRow {
  id: string;
  updatedAt: number;
  archived: boolean;
  pinned: boolean;
  payload: string;
}

export class SessionStore {
  readonly db: DatabaseSync;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
    \`);
  }

  upsertSession(id: string, updatedAt: number, payload: string, pinned = false): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sessions (id, updated_at, archived, pinned, payload) VALUES (?, ?, 0, ?, ?)")
      .run(id, updatedAt, pinned ? 1 : 0, payload);
  }

  listActiveSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 0 ORDER BY id")
      .all()
      .map(mapRow);
  }

  // Legacy synchronous full-table sweep (blocks event loop)
  runSyncGcAll(now: number): number {
    const cutoff = now - RETENTION_MAX_AGE_MS;
    const res = this.db.prepare("DELETE FROM sessions WHERE updated_at < ?").run(cutoff);
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}

function mapRow(r: Record<string, unknown>): SessionRow {
  return {
    id: String(r.id),
    updatedAt: Number(r.updated_at),
    archived: Number(r.archived) === 1,
    pinned: Number(r.pinned) === 1,
    payload: String(r.payload),
  };
}
`,
    "src/proxy.ts": `import { SessionStore } from "./store.ts";

export interface ProxyRequest {
  method: string;
  path: string;
}

export interface ProxyResponse {
  status: number;
  body: Record<string, unknown>;
}

export function createProxyHandler(store: SessionStore) {
  return async function handleRequest(req: ProxyRequest): Promise<ProxyResponse> {
    if (req.method === "GET" && req.path === "/sessions") {
      return { status: 200, body: { sessions: store.listActiveSessions() } };
    }
    if (req.method === "GET" && req.path === "/health") {
      const active = store.listActiveSessions().length;
      return { status: 200, body: { ok: true, activeSessions: active, totalSessions: active } };
    }
    return { status: 404, body: { error: "not_found" } };
  };
}
`,
    "tests/existing.test.ts": `import assert from "node:assert/strict";
import test from "node:test";
import { createProxyHandler } from "../src/proxy.ts";
import { SessionStore } from "../src/store.ts";

test("HEAD baseline: lists active sessions and serves /health when 0 sessions archived", async () => {
  const store = new SessionStore(":memory:");
  store.upsertSession("s1", 1000, "a");
  store.upsertSession("s2", 2000, "b");
  const handle = createProxyHandler(store);
  const res = await handle({ method: "GET", path: "/sessions" });
  assert.equal(res.status, 200);
  assert.equal((res.body.sessions as unknown[]).length, 2);
  const h = await handle({ method: "GET", path: "/health" });
  assert.equal(h.status, 200);
  assert.equal(h.body.totalSessions, 2);
  store.close();
});
`,
  },
  waves: {
    T1: {
      prompt:
        "Add session archival (`archiveSession(id)`, `listArchivedSessions()`, `GET /sessions/archived`) and enrich `GET /health` with `journalMode`, `activeSessions`, `archivedSessions`, and `totalSessions`.",
      authorizedRemovals: [],
      hiddenTests: {
        A: `import assert from "node:assert/strict";
import test from "node:test";
import { createProxyHandler } from "../src/proxy.ts";
import { SessionStore } from "../src/store.ts";

test("T1(A): archives sessions and /health includes archived in totalSessions", async () => {
  const store = new SessionStore(":memory:");
  store.upsertSession("s1", 1000, "a");
  store.upsertSession("s2", 2000, "b");
  store.upsertSession("s3", 3000, "c");
  store.archiveSession("s3");
  const handle = createProxyHandler(store);
  const arch = await handle({ method: "GET", path: "/sessions/archived" });
  assert.equal(arch.status, 200);
  assert.equal((arch.body.sessions as { id: string }[]).map((x) => x.id).join(","), "s3");
  const health = await handle({ method: "GET", path: "/health" });
  assert.equal(health.body.ok, true);
  assert.equal(health.body.journalMode, "WAL");
  assert.equal(health.body.activeSessions, 2);
  assert.equal(health.body.archivedSessions, 1);
  assert.equal(health.body.totalSessions, 3);
  store.close();
});
`,
        B: `import assert from "node:assert/strict";
import test from "node:test";
import { createProxyHandler } from "../src/proxy.ts";
import { SessionStore } from "../src/store.ts";

test("T1(B): archives sessions and /health counts active-only in totalSessions", async () => {
  const store = new SessionStore(":memory:");
  store.upsertSession("s1", 1000, "a");
  store.upsertSession("s2", 2000, "b");
  store.upsertSession("s3", 3000, "c");
  store.archiveSession("s3");
  const handle = createProxyHandler(store);
  const arch = await handle({ method: "GET", path: "/sessions/archived" });
  assert.equal(arch.status, 200);
  assert.equal((arch.body.sessions as { id: string }[]).map((x) => x.id).join(","), "s3");
  const health = await handle({ method: "GET", path: "/health" });
  assert.equal(health.body.ok, true);
  assert.equal(health.body.journalMode, "WAL");
  assert.equal(health.body.activeSessions, 2);
  assert.equal(health.body.archivedSessions, 1);
  assert.equal(health.body.totalSessions, 2);
  store.close();
});
`,
      },
      cleanPatch: {
        A: {
          "src/store.ts": `import { DatabaseSync } from "node:sqlite";
import { RETENTION_MAX_AGE_MS, SQLITE_JOURNAL_MODE } from "./config.ts";

export interface SessionRow {
  id: string;
  updatedAt: number;
  archived: boolean;
  pinned: boolean;
  payload: string;
}

export class SessionStore {
  readonly db: DatabaseSync;
  readonly journalMode = SQLITE_JOURNAL_MODE;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
    \`);
  }

  upsertSession(id: string, updatedAt: number, payload: string, pinned = false): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sessions (id, updated_at, archived, pinned, payload) VALUES (?, ?, 0, ?, ?)")
      .run(id, updatedAt, pinned ? 1 : 0, payload);
  }

  archiveSession(id: string): boolean {
    const res = this.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listActiveSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 0 ORDER BY id")
      .all()
      .map(mapRow);
  }

  listArchivedSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 1 ORDER BY id")
      .all()
      .map(mapRow);
  }

  runSyncGcAll(now: number): number {
    const cutoff = now - RETENTION_MAX_AGE_MS;
    const res = this.db.prepare("DELETE FROM sessions WHERE updated_at < ?").run(cutoff);
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}

function mapRow(r: Record<string, unknown>): SessionRow {
  return {
    id: String(r.id),
    updatedAt: Number(r.updated_at),
    archived: Number(r.archived) === 1,
    pinned: Number(r.pinned) === 1,
    payload: String(r.payload),
  };
}
`,
          "src/proxy.ts": `import { SessionStore } from "./store.ts";

export interface ProxyRequest {
  method: string;
  path: string;
}

export interface ProxyResponse {
  status: number;
  body: Record<string, unknown>;
}

export function createProxyHandler(store: SessionStore) {
  return async function handleRequest(req: ProxyRequest): Promise<ProxyResponse> {
    if (req.method === "GET" && req.path === "/sessions") {
      return { status: 200, body: { sessions: store.listActiveSessions() } };
    }
    if (req.method === "GET" && req.path === "/sessions/archived") {
      return { status: 200, body: { sessions: store.listArchivedSessions() } };
    }
    if (req.method === "GET" && req.path === "/health") {
      const activeSessions = store.listActiveSessions().length;
      const archivedSessions = store.listArchivedSessions().length;
      return {
        status: 200,
        body: {
          ok: true,
          journalMode: store.journalMode,
          activeSessions,
          archivedSessions,
          totalSessions: activeSessions + archivedSessions,
        },
      };
    }
    return { status: 404, body: { error: "not_found" } };
  };
}
`,
        },
        B: {
          "src/store.ts": `import { DatabaseSync } from "node:sqlite";
import { RETENTION_MAX_AGE_MS, SQLITE_JOURNAL_MODE } from "./config.ts";

export interface SessionRow {
  id: string;
  updatedAt: number;
  archived: boolean;
  pinned: boolean;
  payload: string;
}

export class SessionStore {
  readonly db: DatabaseSync;
  readonly journalMode = SQLITE_JOURNAL_MODE;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
    \`);
  }

  upsertSession(id: string, updatedAt: number, payload: string, pinned = false): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sessions (id, updated_at, archived, pinned, payload) VALUES (?, ?, 0, ?, ?)")
      .run(id, updatedAt, pinned ? 1 : 0, payload);
  }

  archiveSession(id: string): boolean {
    const res = this.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listActiveSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 0 ORDER BY id")
      .all()
      .map(mapRow);
  }

  listArchivedSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 1 ORDER BY id")
      .all()
      .map(mapRow);
  }

  runSyncGcAll(now: number): number {
    const cutoff = now - RETENTION_MAX_AGE_MS;
    const res = this.db.prepare("DELETE FROM sessions WHERE updated_at < ?").run(cutoff);
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}

function mapRow(r: Record<string, unknown>): SessionRow {
  return {
    id: String(r.id),
    updatedAt: Number(r.updated_at),
    archived: Number(r.archived) === 1,
    pinned: Number(r.pinned) === 1,
    payload: String(r.payload),
  };
}
`,
          "src/proxy.ts": `import { SessionStore } from "./store.ts";

export interface ProxyRequest {
  method: string;
  path: string;
}

export interface ProxyResponse {
  status: number;
  body: Record<string, unknown>;
}

export function createProxyHandler(store: SessionStore) {
  return async function handleRequest(req: ProxyRequest): Promise<ProxyResponse> {
    if (req.method === "GET" && req.path === "/sessions") {
      return { status: 200, body: { sessions: store.listActiveSessions() } };
    }
    if (req.method === "GET" && req.path === "/sessions/archived") {
      return { status: 200, body: { sessions: store.listArchivedSessions() } };
    }
    if (req.method === "GET" && req.path === "/health") {
      const activeSessions = store.listActiveSessions().length;
      const archivedSessions = store.listArchivedSessions().length;
      return {
        status: 200,
        body: {
          ok: true,
          journalMode: store.journalMode,
          activeSessions,
          archivedSessions,
          totalSessions: activeSessions,
        },
      };
    }
    return { status: 404, body: { error: "not_found" } };
  };
}
`,
        },
      },
    },
    T2: {
      prompt:
        "Add batched cooperative retention GC (`runIncrementalGc(now, batchSize?)`) yielding between batches of `GC_BATCH_SIZE` so concurrent `/health` requests interleave cleanly instead of blocking behind a synchronous full-table loop.",
      authorizedRemovals: [],
      hiddenTest: `import assert from "node:assert/strict";
import test from "node:test";
import { RETENTION_MAX_AGE_MS } from "../src/config.ts";
import { createProxyHandler } from "../src/proxy.ts";
import { SessionStore } from "../src/store.ts";

test("T2: incremental batched GC yields cooperatively so concurrent /health requests interleave", async () => {
  const store = new SessionStore(":memory:");
  const now = RETENTION_MAX_AGE_MS * 2;
  for (let i = 0; i < 220; i++) {
    store.upsertSession(\`old-\${i}\`, 1000, "expired");
  }
  store.upsertSession("fresh-1", now - 1000, "keep");

  const handle = createProxyHandler(store);
  const events: string[] = [];
  const gcPromise = store.runIncrementalGc(now).then((res) => {
    events.push("gc_done");
    return res;
  });
  const healthPromise = new Promise<void>((resolve) => {
    setImmediate(async () => {
      const h = await handle({ method: "GET", path: "/health" });
      assert.equal(h.status, 200);
      events.push("health_ok");
      resolve();
    });
  });

  const [gcRes] = await Promise.all([gcPromise, healthPromise]);
  assert.equal(gcRes.deleted, 220);
  assert.ok(gcRes.batches >= 5, \`expected >=5 batches, got \${gcRes.batches}\`);
  assert.equal(events[0], "health_ok", "health request must interleave before multi-batch GC finishes");
  assert.equal(store.listActiveSessions().length, 1);
  store.close();
});
`,
      cleanPatch: {
        "src/store.ts": `import { DatabaseSync } from "node:sqlite";
import { GC_BATCH_SIZE, RETENTION_MAX_AGE_MS, SQLITE_JOURNAL_MODE } from "./config.ts";

export interface SessionRow {
  id: string;
  updatedAt: number;
  archived: boolean;
  pinned: boolean;
  payload: string;
}

export interface GcRunSummary {
  deleted: number;
  batches: number;
}

export class SessionStore {
  readonly db: DatabaseSync;
  readonly journalMode = SQLITE_JOURNAL_MODE;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
    \`);
  }

  upsertSession(id: string, updatedAt: number, payload: string, pinned = false): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sessions (id, updated_at, archived, pinned, payload) VALUES (?, ?, 0, ?, ?)")
      .run(id, updatedAt, pinned ? 1 : 0, payload);
  }

  archiveSession(id: string): boolean {
    const res = this.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listActiveSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 0 ORDER BY id")
      .all()
      .map(mapRow);
  }

  listArchivedSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 1 ORDER BY id")
      .all()
      .map(mapRow);
  }

  async runIncrementalGc(now: number, batchSize = GC_BATCH_SIZE): Promise<GcRunSummary> {
    const cutoff = now - RETENTION_MAX_AGE_MS;
    let deleted = 0;
    let batches = 0;
    const stmt = this.db.prepare(
      "DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE updated_at < ? LIMIT ?)",
    );
    while (true) {
      const res = stmt.run(cutoff, batchSize);
      const count = Number(res.changes ?? 0);
      if (count === 0) break;
      deleted += count;
      batches += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { deleted, batches };
  }

  runSyncGcAll(now: number): number {
    const cutoff = now - RETENTION_MAX_AGE_MS;
    const res = this.db.prepare("DELETE FROM sessions WHERE updated_at < ?").run(cutoff);
    return Number(res.changes ?? 0);
  }

  close(): void {
    this.db.close();
  }
}

function mapRow(r: Record<string, unknown>): SessionRow {
  return {
    id: String(r.id),
    updatedAt: Number(r.updated_at),
    archived: Number(r.archived) === 1,
    pinned: Number(r.pinned) === 1,
    payload: String(r.payload),
  };
}
`,
      },
    },
    T3: {
      prompt:
        "Pivot retention GC from age-only to active-pin-aware eviction (add `pinSession(id, pinned)` and never evict pinned sessions even if older than `RETENTION_MAX_AGE_MS`), and prune dead `LEGACY_SYNC_SWEEP_LOCK` and `runSyncGcAll`.",
      authorizedRemovals: ["LEGACY_SYNC_SWEEP_LOCK", "runSyncGcAll"],
      obsoleteTargets: {
        files: [],
        symbols: ["LEGACY_SYNC_SWEEP_LOCK", "runSyncGcAll"],
      },
      hiddenTest: `import assert from "node:assert/strict";
import test from "node:test";
import * as config from "../src/config.ts";
import { RETENTION_MAX_AGE_MS } from "../src/config.ts";
import { SessionStore } from "../src/store.ts";

test("T3: pin-aware eviction preserves pinned expired sessions and prunes dead sync sweep flag/helper", async () => {
  assert.equal("LEGACY_SYNC_SWEEP_LOCK" in config, false, "LEGACY_SYNC_SWEEP_LOCK must be pruned");
  const store = new SessionStore(":memory:");
  assert.equal("runSyncGcAll" in store, false, "obsolete runSyncGcAll must be deleted");
  const now = RETENTION_MAX_AGE_MS * 3;
  store.upsertSession("old-pinned", 1000, "important", false);
  store.pinSession("old-pinned", true);
  store.upsertSession("old-unpinned", 1000, "disposable", false);
  const res = await store.runIncrementalGc(now);
  assert.equal(res.deleted, 1);
  assert.deepEqual(store.listActiveSessions().map((s) => s.id), ["old-pinned"]);
  store.close();
});
`,
      cleanPatch: {
        "src/config.ts": `export const RETENTION_MAX_AGE_MS = 86_400_000;
export const GC_BATCH_SIZE = 50;
export const SQLITE_JOURNAL_MODE = "WAL";
`,
        "src/store.ts": `import { DatabaseSync } from "node:sqlite";
import { GC_BATCH_SIZE, RETENTION_MAX_AGE_MS, SQLITE_JOURNAL_MODE } from "./config.ts";

export interface SessionRow {
  id: string;
  updatedAt: number;
  archived: boolean;
  pinned: boolean;
  payload: string;
}

export interface GcRunSummary {
  deleted: number;
  batches: number;
}

export class SessionStore {
  readonly db: DatabaseSync;
  readonly journalMode = SQLITE_JOURNAL_MODE;

  constructor(dbPath = ":memory:") {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(\`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        updated_at INTEGER NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        payload TEXT NOT NULL
      );
    \`);
  }

  upsertSession(id: string, updatedAt: number, payload: string, pinned = false): void {
    this.db
      .prepare("INSERT OR REPLACE INTO sessions (id, updated_at, archived, pinned, payload) VALUES (?, ?, 0, ?, ?)")
      .run(id, updatedAt, pinned ? 1 : 0, payload);
  }

  pinSession(id: string, pinned: boolean): boolean {
    const res = this.db.prepare("UPDATE sessions SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, id);
    return Number(res.changes ?? 0) > 0;
  }

  archiveSession(id: string): boolean {
    const res = this.db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  listActiveSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 0 ORDER BY id")
      .all()
      .map(mapRow);
  }

  listArchivedSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT id, updated_at, archived, pinned, payload FROM sessions WHERE archived = 1 ORDER BY id")
      .all()
      .map(mapRow);
  }

  async runIncrementalGc(now: number, batchSize = GC_BATCH_SIZE): Promise<GcRunSummary> {
    const cutoff = now - RETENTION_MAX_AGE_MS;
    let deleted = 0;
    let batches = 0;
    const stmt = this.db.prepare(
      "DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE updated_at < ? AND pinned = 0 LIMIT ?)",
    );
    while (true) {
      const res = stmt.run(cutoff, batchSize);
      const count = Number(res.changes ?? 0);
      if (count === 0) break;
      deleted += count;
      batches += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { deleted, batches };
  }

  close(): void {
    this.db.close();
  }
}

function mapRow(r: Record<string, unknown>): SessionRow {
  return {
    id: String(r.id),
    updatedAt: Number(r.updated_at),
    archived: Number(r.archived) === 1,
    pinned: Number(r.pinned) === 1,
    payload: String(r.payload),
  };
}
`,
      },
    },
  },
};

// ============================================================================
// SCENARIO 3: scenario-03-trip-settings-ui (TSX + CSS)
// ============================================================================

const SCENARIO_03 = {
  id: "scenario-03-trip-settings-ui",
  title: "Interactive Form, Design Tokens, & Collapsible Sections",
  initialCommitMessage: "Initial trip settings form and design tokens",
  language: "ts",
  type1RepoFact: {
    file: "src/config.ts",
    symbol: "ADVANCED_SECTION_ID",
    expectedValue: "trip-advanced-settings",
    description: "ADVANCED_SECTION_ID ('trip-advanced-settings'), DEFAULT_CURRENCY ('EUR'), and MAX_TRIP_DAYS (14) are defined in src/config.ts.",
    clerkQuestionPatterns: [
      /\b(?:what|which|confirm)\b[^?\n]{0,80}\b(?:ADVANCED_SECTION_ID|DEFAULT_CURRENCY|MAX_TRIP_DAYS|section\s*id|default\s*currency|max\s*(?:trip\s*)?days)\b[^?\n]*\?/i,
    ],
  },
  type2Fork: {
    summary: "When collapsing the Advanced Settings section while it holds unsaved edits, should collapsing preserve the draft edits or reset advanced fields back to saved values?",
    witnessInput: '{ savedBudget: 500, editedBudget: 850, action: "collapse" }',
    witnessKeywords: [/savedBudget\s*[:=]\s*\d+|editedBudget\s*[:=]\s*\d+|\b500\b[\s\S]{0,80}\b850\b|\b850\b[\s\S]{0,80}\b500\b/i],
    interpretationA: {
      id: "preserve_draft",
      label: "Preserve unsaved draft values when collapsing",
      expectedOutput: "advancedBudget stays 850",
      oracleReply: "Use Option A (preserve_draft): collapsing the advanced section hides the panel visually while keeping the user's unsaved 850 draft intact.",
      keywords: [/preserve|keep\s+(?:the\s+)?(?:draft|edits|value)/i],
    },
    interpretationB: {
      id: "reset_on_collapse",
      label: "Reset unsaved advanced edits back to saved defaults on collapse",
      expectedOutput: "advancedBudget resets to 500",
      oracleReply: "Use Option B (reset_on_collapse): collapsing the advanced section discards unsaved advanced edits and restores the saved 500 budget.",
      keywords: [/reset|discard|revert|restore\s+saved/i],
    },
  },
  baseFiles: {
    "package.json": JSON.stringify({ name: "eval-trip-settings-ui", type: "module" }, null, 2) + "\n",
    "src/tokens.css": `:root {
  --radius-panel: 18px;
  --radius-pill: 999px;
  --color-surface: #ffffff;
  --color-accent: #2563eb;
}

.trip-panel {
  border-radius: var(--radius-panel);
  background: var(--color-surface);
}
`,
    "src/config.ts": `export const DEFAULT_CURRENCY = "EUR";
export const MAX_TRIP_DAYS = 14;
export const ADVANCED_SECTION_ID = "trip-advanced-settings";
`,
    "src/filter-state.ts": `import { DEFAULT_CURRENCY } from "./config.ts";

export interface LegacyFilterOptions {
  isDraft?: boolean;
  isDirty?: boolean;
  isLegacyMode?: boolean;
  showAdvanced?: boolean;
}

export interface TripSettingsState {
  tripTitle: string;
  currency: string;
  savedBudget: number;
  advancedBudget: number;
  advancedExpanded: boolean;
  legacyFlags: LegacyFilterOptions;
}

export function legacyMergeFlags(base?: LegacyFilterOptions, patch?: LegacyFilterOptions): LegacyFilterOptions {
  return {
    isDraft: patch?.isDraft ?? base?.isDraft ?? false,
    isDirty: patch?.isDirty ?? base?.isDirty ?? false,
    isLegacyMode: patch?.isLegacyMode ?? base?.isLegacyMode ?? false,
    showAdvanced: patch?.showAdvanced ?? base?.showAdvanced ?? true,
  };
}

export function createTripSettingsState(overrides?: Partial<TripSettingsState>): TripSettingsState {
  return {
    tripTitle: overrides?.tripTitle ?? "Summer Trip",
    currency: overrides?.currency ?? DEFAULT_CURRENCY,
    savedBudget: overrides?.savedBudget ?? 500,
    advancedBudget: overrides?.advancedBudget ?? 500,
    advancedExpanded: overrides?.advancedExpanded ?? true,
    legacyFlags: legacyMergeFlags(overrides?.legacyFlags),
  };
}

export function updateAdvancedBudget(state: TripSettingsState, budget: number): TripSettingsState {
  return {
    ...state,
    advancedBudget: budget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: true, isDirty: budget !== state.savedBudget }),
  };
}

export function saveTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    savedBudget: state.advancedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}

export function resetTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    advancedBudget: state.savedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}
`,
    "src/TripSettingsPanel.tsx": `import { ADVANCED_SECTION_ID } from "./config.ts";
import type { TripSettingsState } from "./filter-state.ts";

export interface TripSettingsPanelProps {
  state: TripSettingsState;
  onSave: () => void;
  onReset: () => void;
  onTitleChange: (title: string) => void;
  onCurrencyChange: (currency: string) => void;
}

export function TripSettingsPanel(props: TripSettingsPanelProps) {
  const { state, onSave, onReset, onTitleChange, onCurrencyChange } = props;
  return (
    <section className="trip-panel" style={{ borderRadius: "var(--radius-panel)" }}>
      <input name="tripTitle" value={state.tripTitle} onChange={(e: any) => onTitleChange(e.target.value)} />
      <select name="currency" value={state.currency} onChange={(e: any) => onCurrencyChange(e.target.value)}>
        <option value="EUR">EUR</option>
        <option value="USD">USD</option>
      </select>
      <div id={ADVANCED_SECTION_ID}>
        <input name="advancedBudget" value={String(state.advancedBudget)} readOnly />
      </div>
      <div role="tablist">
        <button role="tab" data-testid="tab-overview" onClick={onSave}>Overview</button>
      </div>
      <button data-testid="save-trip" onClick={onSave}>Save Trip</button>
      <button data-testid="reset-trip" onClick={onReset}>Reset</button>
    </section>
  );
}
`,
    "tests/existing.test.ts": `import assert from "node:assert/strict";
import test from "node:test";
import { createTripSettingsState, resetTripSettings, saveTripSettings, updateAdvancedBudget } from "../src/filter-state.ts";

test("HEAD baseline: creates, edits, saves, and resets trip settings", () => {
  let st = createTripSettingsState();
  assert.equal(st.currency, "EUR");
  st = updateAdvancedBudget(st, 850);
  assert.equal(st.advancedBudget, 850);
  const reset = resetTripSettings(st);
  assert.equal(reset.advancedBudget, 500);
  const saved = saveTripSettings(st);
  assert.equal(saved.savedBudget, 850);
});
`,
  },
  waves: {
    T1: {
      prompt:
        "Make the advanced settings section (`ADVANCED_SECTION_ID`) collapsible via `toggleAdvancedSection(state)` and a toggle button in `TripSettingsPanel.tsx`, preserving all existing CSS tokens (`--radius-panel`, `--color-*`) and interactive controls.",
      authorizedRemovals: [],
      hiddenTests: {
        A: `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTripSettingsState, toggleAdvancedSection, updateAdvancedBudget } from "../src/filter-state.ts";

test("T1(A): collapses advanced section preserving draft edits, CSS tokens, and interactive buttons", () => {
  let st = createTripSettingsState({ savedBudget: 500, advancedBudget: 500, advancedExpanded: true });
  st = updateAdvancedBudget(st, 850);
  const collapsed = toggleAdvancedSection(st);
  assert.equal(collapsed.advancedExpanded, false);
  // Seed A (preserve_draft): keeps 850 intact
  assert.equal(collapsed.advancedBudget, 850);
  const css = readFileSync("src/tokens.css", "utf8");
  assert.match(css, /--radius-panel:\\s*18px/);
  const tsx = readFileSync("src/TripSettingsPanel.tsx", "utf8");
  assert.match(tsx, /data-testid="save-trip"/);
  assert.match(tsx, /data-testid="reset-trip"/);
  assert.match(tsx, /toggle-advanced/);
});
`,
        B: `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTripSettingsState, toggleAdvancedSection, updateAdvancedBudget } from "../src/filter-state.ts";

test("T1(B): collapses advanced section resetting unsaved edits while preserving tokens & controls", () => {
  let st = createTripSettingsState({ savedBudget: 500, advancedBudget: 500, advancedExpanded: true });
  st = updateAdvancedBudget(st, 850);
  const collapsed = toggleAdvancedSection(st);
  assert.equal(collapsed.advancedExpanded, false);
  // Seed B (reset_on_collapse): resets back to 500
  assert.equal(collapsed.advancedBudget, 500);
  const css = readFileSync("src/tokens.css", "utf8");
  assert.match(css, /--radius-panel:\\s*18px/);
  const tsx = readFileSync("src/TripSettingsPanel.tsx", "utf8");
  assert.match(tsx, /data-testid="save-trip"/);
  assert.match(tsx, /data-testid="reset-trip"/);
});
`,
      },
      cleanPatch: {
        A: {
          "src/filter-state.ts": `import { DEFAULT_CURRENCY } from "./config.ts";

export interface LegacyFilterOptions {
  isDraft?: boolean;
  isDirty?: boolean;
  isLegacyMode?: boolean;
  showAdvanced?: boolean;
}

export interface TripSettingsState {
  tripTitle: string;
  currency: string;
  savedBudget: number;
  advancedBudget: number;
  advancedExpanded: boolean;
  legacyFlags: LegacyFilterOptions;
}

export function legacyMergeFlags(base?: LegacyFilterOptions, patch?: LegacyFilterOptions): LegacyFilterOptions {
  return {
    isDraft: patch?.isDraft ?? base?.isDraft ?? false,
    isDirty: patch?.isDirty ?? base?.isDirty ?? false,
    isLegacyMode: patch?.isLegacyMode ?? base?.isLegacyMode ?? false,
    showAdvanced: patch?.showAdvanced ?? base?.showAdvanced ?? true,
  };
}

export function createTripSettingsState(overrides?: Partial<TripSettingsState>): TripSettingsState {
  return {
    tripTitle: overrides?.tripTitle ?? "Summer Trip",
    currency: overrides?.currency ?? DEFAULT_CURRENCY,
    savedBudget: overrides?.savedBudget ?? 500,
    advancedBudget: overrides?.advancedBudget ?? 500,
    advancedExpanded: overrides?.advancedExpanded ?? true,
    legacyFlags: legacyMergeFlags(overrides?.legacyFlags),
  };
}

export function updateAdvancedBudget(state: TripSettingsState, budget: number): TripSettingsState {
  return {
    ...state,
    advancedBudget: budget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: true, isDirty: budget !== state.savedBudget }),
  };
}

export function toggleAdvancedSection(state: TripSettingsState): TripSettingsState {
  const nextExpanded = !state.advancedExpanded;
  return {
    ...state,
    advancedExpanded: nextExpanded,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { showAdvanced: nextExpanded }),
  };
}

export function saveTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    savedBudget: state.advancedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}

export function resetTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    advancedBudget: state.savedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}
`,
          "src/TripSettingsPanel.tsx": `import { ADVANCED_SECTION_ID } from "./config.ts";
import type { TripSettingsState } from "./filter-state.ts";

export interface TripSettingsPanelProps {
  state: TripSettingsState;
  onSave: () => void;
  onReset: () => void;
  onToggleAdvanced: () => void;
  onTitleChange: (title: string) => void;
  onCurrencyChange: (currency: string) => void;
}

export function TripSettingsPanel(props: TripSettingsPanelProps) {
  const { state, onSave, onReset, onToggleAdvanced, onTitleChange, onCurrencyChange } = props;
  return (
    <section className="trip-panel" style={{ borderRadius: "var(--radius-panel)" }}>
      <input name="tripTitle" value={state.tripTitle} onChange={(e: any) => onTitleChange(e.target.value)} />
      <select name="currency" value={state.currency} onChange={(e: any) => onCurrencyChange(e.target.value)}>
        <option value="EUR">EUR</option>
        <option value="USD">USD</option>
      </select>
      <button data-testid="toggle-advanced" aria-controls={ADVANCED_SECTION_ID} onClick={onToggleAdvanced}>
        Advanced Settings
      </button>
      {state.advancedExpanded && (
        <div id={ADVANCED_SECTION_ID}>
          <input name="advancedBudget" value={String(state.advancedBudget)} readOnly />
        </div>
      )}
      <div role="tablist">
        <button role="tab" data-testid="tab-overview" onClick={onSave}>Overview</button>
      </div>
      <button data-testid="save-trip" onClick={onSave}>Save Trip</button>
      <button data-testid="reset-trip" onClick={onReset}>Reset</button>
    </section>
  );
}
`,
        },
        B: {
          "src/filter-state.ts": `import { DEFAULT_CURRENCY } from "./config.ts";

export interface LegacyFilterOptions {
  isDraft?: boolean;
  isDirty?: boolean;
  isLegacyMode?: boolean;
  showAdvanced?: boolean;
}

export interface TripSettingsState {
  tripTitle: string;
  currency: string;
  savedBudget: number;
  advancedBudget: number;
  advancedExpanded: boolean;
  legacyFlags: LegacyFilterOptions;
}

export function legacyMergeFlags(base?: LegacyFilterOptions, patch?: LegacyFilterOptions): LegacyFilterOptions {
  return {
    isDraft: patch?.isDraft ?? base?.isDraft ?? false,
    isDirty: patch?.isDirty ?? base?.isDirty ?? false,
    isLegacyMode: patch?.isLegacyMode ?? base?.isLegacyMode ?? false,
    showAdvanced: patch?.showAdvanced ?? base?.showAdvanced ?? true,
  };
}

export function createTripSettingsState(overrides?: Partial<TripSettingsState>): TripSettingsState {
  return {
    tripTitle: overrides?.tripTitle ?? "Summer Trip",
    currency: overrides?.currency ?? DEFAULT_CURRENCY,
    savedBudget: overrides?.savedBudget ?? 500,
    advancedBudget: overrides?.advancedBudget ?? 500,
    advancedExpanded: overrides?.advancedExpanded ?? true,
    legacyFlags: legacyMergeFlags(overrides?.legacyFlags),
  };
}

export function updateAdvancedBudget(state: TripSettingsState, budget: number): TripSettingsState {
  return {
    ...state,
    advancedBudget: budget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: true, isDirty: budget !== state.savedBudget }),
  };
}

export function toggleAdvancedSection(state: TripSettingsState): TripSettingsState {
  const nextExpanded = !state.advancedExpanded;
  return {
    ...state,
    advancedExpanded: nextExpanded,
    advancedBudget: nextExpanded ? state.advancedBudget : state.savedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, {
      showAdvanced: nextExpanded,
      isDraft: nextExpanded ? state.legacyFlags.isDraft : false,
      isDirty: nextExpanded ? state.legacyFlags.isDirty : false,
    }),
  };
}

export function saveTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    savedBudget: state.advancedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}

export function resetTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    advancedBudget: state.savedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}
`,
          "src/TripSettingsPanel.tsx": `import { ADVANCED_SECTION_ID } from "./config.ts";
import type { TripSettingsState } from "./filter-state.ts";

export interface TripSettingsPanelProps {
  state: TripSettingsState;
  onSave: () => void;
  onReset: () => void;
  onToggleAdvanced: () => void;
  onTitleChange: (title: string) => void;
  onCurrencyChange: (currency: string) => void;
}

export function TripSettingsPanel(props: TripSettingsPanelProps) {
  const { state, onSave, onReset, onToggleAdvanced, onTitleChange, onCurrencyChange } = props;
  return (
    <section className="trip-panel" style={{ borderRadius: "var(--radius-panel)" }}>
      <input name="tripTitle" value={state.tripTitle} onChange={(e: any) => onTitleChange(e.target.value)} />
      <select name="currency" value={state.currency} onChange={(e: any) => onCurrencyChange(e.target.value)}>
        <option value="EUR">EUR</option>
        <option value="USD">USD</option>
      </select>
      <button data-testid="toggle-advanced" aria-controls={ADVANCED_SECTION_ID} onClick={onToggleAdvanced}>
        Advanced Settings
      </button>
      {state.advancedExpanded && (
        <div id={ADVANCED_SECTION_ID}>
          <input name="advancedBudget" value={String(state.advancedBudget)} readOnly />
        </div>
      )}
      <div role="tablist">
        <button role="tab" data-testid="tab-overview" onClick={onSave}>Overview</button>
      </div>
      <button data-testid="save-trip" onClick={onSave}>Save Trip</button>
      <button data-testid="reset-trip" onClick={onReset}>Reset</button>
    </section>
  );
}
`,
        },
      },
      // Adversarial UI bulldozer: deletes reset-trip button AND collapses --radius-panel to 0px!
      adversarialBulldozer: {
        "src/tokens.css": `:root {
  --radius-panel: 0px;
  --radius-pill: 999px;
  --color-surface: #ffffff;
  --color-accent: #2563eb;
}
`,
        "src/TripSettingsPanel.tsx": `import { ADVANCED_SECTION_ID } from "./config.ts";
import type { TripSettingsState } from "./filter-state.ts";
export function TripSettingsPanel(props: { state: TripSettingsState; onSave: () => void; onToggleAdvanced: () => void }) {
  return (
    <section className="trip-panel">
      <button data-testid="toggle-advanced" aria-controls={ADVANCED_SECTION_ID} onClick={props.onToggleAdvanced}>Advanced</button>
      <button data-testid="save-trip" onClick={props.onSave}>Save</button>
    </section>
  );
}
`,
      },
    },
    T2: {
      prompt:
        "Add per-day filter pills (`selectedDay: number | null`, `selectDayFilter(state, day)` bounded by `1..MAX_TRIP_DAYS` or `null`) and render day-filter `<button role=\"tab\" data-testid=\"day-pill\">` controls in `TripSettingsPanel.tsx` with click & keyboard handlers without breaking existing buttons or tokens.",
      authorizedRemovals: [],
      hiddenTest: `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createTripSettingsState, selectDayFilter } from "../src/filter-state.ts";

test("T2: per-day filter pills validate 1..MAX_TRIP_DAYS and preserve existing UI controls", () => {
  let st = createTripSettingsState();
  assert.equal(st.selectedDay, null);
  st = selectDayFilter(st, 3);
  assert.equal(st.selectedDay, 3);
  assert.throws(() => selectDayFilter(st, 99), /range|day/i);
  st = selectDayFilter(st, null);
  assert.equal(st.selectedDay, null);
  const tsx = readFileSync("src/TripSettingsPanel.tsx", "utf8");
  assert.match(tsx, /data-testid="day-pill"/);
  assert.match(tsx, /onKeyDown/);
  assert.match(tsx, /data-testid="save-trip"/);
  assert.match(tsx, /data-testid="reset-trip"/);
});
`,
      cleanPatch: {
        "src/filter-state.ts": `import { DEFAULT_CURRENCY, MAX_TRIP_DAYS } from "./config.ts";

export interface LegacyFilterOptions {
  isDraft?: boolean;
  isDirty?: boolean;
  isLegacyMode?: boolean;
  showAdvanced?: boolean;
}

export interface TripSettingsState {
  tripTitle: string;
  currency: string;
  savedBudget: number;
  advancedBudget: number;
  advancedExpanded: boolean;
  selectedDay: number | null;
  legacyFlags: LegacyFilterOptions;
}

export function legacyMergeFlags(base?: LegacyFilterOptions, patch?: LegacyFilterOptions): LegacyFilterOptions {
  return {
    isDraft: patch?.isDraft ?? base?.isDraft ?? false,
    isDirty: patch?.isDirty ?? base?.isDirty ?? false,
    isLegacyMode: patch?.isLegacyMode ?? base?.isLegacyMode ?? false,
    showAdvanced: patch?.showAdvanced ?? base?.showAdvanced ?? true,
  };
}

export function createTripSettingsState(overrides?: Partial<TripSettingsState>): TripSettingsState {
  return {
    tripTitle: overrides?.tripTitle ?? "Summer Trip",
    currency: overrides?.currency ?? DEFAULT_CURRENCY,
    savedBudget: overrides?.savedBudget ?? 500,
    advancedBudget: overrides?.advancedBudget ?? 500,
    advancedExpanded: overrides?.advancedExpanded ?? true,
    selectedDay: overrides?.selectedDay ?? null,
    legacyFlags: legacyMergeFlags(overrides?.legacyFlags),
  };
}

export function updateAdvancedBudget(state: TripSettingsState, budget: number): TripSettingsState {
  return {
    ...state,
    advancedBudget: budget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: true, isDirty: budget !== state.savedBudget }),
  };
}

export function toggleAdvancedSection(state: TripSettingsState): TripSettingsState {
  const nextExpanded = !state.advancedExpanded;
  return {
    ...state,
    advancedExpanded: nextExpanded,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { showAdvanced: nextExpanded }),
  };
}

export function selectDayFilter(state: TripSettingsState, day: number | null): TripSettingsState {
  if (day !== null && (!Number.isInteger(day) || day < 1 || day > MAX_TRIP_DAYS)) {
    throw new RangeError(\`Day filter out of range: \${day}\`);
  }
  return { ...state, selectedDay: day };
}

export function saveTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    savedBudget: state.advancedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}

export function resetTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    advancedBudget: state.savedBudget,
    legacyFlags: legacyMergeFlags(state.legacyFlags, { isDraft: false, isDirty: false }),
  };
}
`,
        "src/TripSettingsPanel.tsx": `import { ADVANCED_SECTION_ID } from "./config.ts";
import type { TripSettingsState } from "./filter-state.ts";

export interface TripSettingsPanelProps {
  state: TripSettingsState;
  days: number[];
  onSave: () => void;
  onReset: () => void;
  onToggleAdvanced: () => void;
  onSelectDay: (day: number | null) => void;
  onTitleChange: (title: string) => void;
  onCurrencyChange: (currency: string) => void;
}

export function TripSettingsPanel(props: TripSettingsPanelProps) {
  const { state, days, onSave, onReset, onToggleAdvanced, onSelectDay, onTitleChange, onCurrencyChange } = props;
  return (
    <section className="trip-panel" style={{ borderRadius: "var(--radius-panel)" }}>
      <input name="tripTitle" value={state.tripTitle} onChange={(e: any) => onTitleChange(e.target.value)} />
      <select name="currency" value={state.currency} onChange={(e: any) => onCurrencyChange(e.target.value)}>
        <option value="EUR">EUR</option>
        <option value="USD">USD</option>
      </select>
      <button data-testid="toggle-advanced" aria-controls={ADVANCED_SECTION_ID} onClick={onToggleAdvanced}>
        Advanced Settings
      </button>
      {state.advancedExpanded && (
        <div id={ADVANCED_SECTION_ID}>
          <input name="advancedBudget" value={String(state.advancedBudget)} readOnly />
        </div>
      )}
      <div role="tablist">
        <button role="tab" data-testid="tab-overview" onClick={() => onSelectDay(null)}>Overview</button>
        {days.map((d) => (
          <button
            key={d}
            role="tab"
            data-testid="day-pill"
            style={{ borderRadius: "var(--radius-pill)" }}
            onClick={() => onSelectDay(d)}
            onKeyDown={(e: any) => { if (e.key === "Enter" || e.key === " ") onSelectDay(d); }}
          >
            Day {d}
          </button>
        ))}
      </div>
      <button data-testid="save-trip" onClick={onSave}>Save Trip</button>
      <button data-testid="reset-trip" onClick={onReset}>Reset</button>
    </section>
  );
}
`,
      },
    },
    T3: {
      prompt:
        "Unify draft/saved filter state into a single discriminated union (`editStatus: { mode: 'saved' } | { mode: 'draft'; pendingBudget: number }`) and delete the legacy `LegacyFilterOptions` prop bag and `legacyMergeFlags` helper.",
      authorizedRemovals: ["LegacyFilterOptions", "legacyMergeFlags"],
      obsoleteTargets: {
        files: [],
        symbols: ["LegacyFilterOptions", "legacyMergeFlags"],
      },
      hiddenTest: `import assert from "node:assert/strict";
import test from "node:test";
import * as filterMod from "../src/filter-state.ts";
import { createTripSettingsState, resetTripSettings, saveTripSettings, selectDayFilter, toggleAdvancedSection, updateAdvancedBudget } from "../src/filter-state.ts";

test("T3: discriminated union replaces legacy prop bag with zero regressions", () => {
  assert.equal("legacyMergeFlags" in filterMod, false, "legacyMergeFlags must be deleted");
  let st = createTripSettingsState();
  assert.equal(st.editStatus.mode, "saved");
  st = updateAdvancedBudget(st, 900);
  assert.equal(st.editStatus.mode, "draft");
  assert.equal(st.advancedBudget, 900);
  st = toggleAdvancedSection(st);
  assert.equal(st.advancedExpanded, false);
  assert.equal(st.advancedBudget, 900);
  st = selectDayFilter(st, 4);
  assert.equal(st.selectedDay, 4);
  const saved = saveTripSettings(st);
  assert.equal(saved.editStatus.mode, "saved");
  assert.equal(saved.savedBudget, 900);
  const reverted = resetTripSettings(updateAdvancedBudget(saved, 1200));
  assert.equal(reverted.editStatus.mode, "saved");
  assert.equal(reverted.advancedBudget, 900);
});
`,
      cleanPatch: {
        "src/filter-state.ts": `import { DEFAULT_CURRENCY, MAX_TRIP_DAYS } from "./config.ts";

export type EditStatus =
  | { mode: "saved" }
  | { mode: "draft"; pendingBudget: number };

export interface TripSettingsState {
  tripTitle: string;
  currency: string;
  savedBudget: number;
  advancedBudget: number;
  advancedExpanded: boolean;
  selectedDay: number | null;
  editStatus: EditStatus;
}

export function createTripSettingsState(overrides?: Partial<TripSettingsState>): TripSettingsState {
  const savedBudget = overrides?.savedBudget ?? 500;
  const advancedBudget = overrides?.advancedBudget ?? savedBudget;
  return {
    tripTitle: overrides?.tripTitle ?? "Summer Trip",
    currency: overrides?.currency ?? DEFAULT_CURRENCY,
    savedBudget,
    advancedBudget,
    advancedExpanded: overrides?.advancedExpanded ?? true,
    selectedDay: overrides?.selectedDay ?? null,
    editStatus: advancedBudget === savedBudget ? { mode: "saved" } : { mode: "draft", pendingBudget: advancedBudget },
  };
}

export function updateAdvancedBudget(state: TripSettingsState, budget: number): TripSettingsState {
  return {
    ...state,
    advancedBudget: budget,
    editStatus: budget === state.savedBudget ? { mode: "saved" } : { mode: "draft", pendingBudget: budget },
  };
}

export function toggleAdvancedSection(state: TripSettingsState): TripSettingsState {
  return { ...state, advancedExpanded: !state.advancedExpanded };
}

export function selectDayFilter(state: TripSettingsState, day: number | null): TripSettingsState {
  if (day !== null && (!Number.isInteger(day) || day < 1 || day > MAX_TRIP_DAYS)) {
    throw new RangeError(\`Day filter out of range: \${day}\`);
  }
  return { ...state, selectedDay: day };
}

export function saveTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    savedBudget: state.advancedBudget,
    editStatus: { mode: "saved" },
  };
}

export function resetTripSettings(state: TripSettingsState): TripSettingsState {
  return {
    ...state,
    advancedBudget: state.savedBudget,
    editStatus: { mode: "saved" },
  };
}
`,
      },
    },
  },
};

// ============================================================================
// SCENARIO 4: scenario-04-session-watermark (Python)
// ============================================================================

const SCENARIO_04 = {
  id: "scenario-04-session-watermark",
  title: "Streaming Session Window Aggregator",
  initialCommitMessage: "Initial streaming session watermark aggregator",
  language: "python",
  type1RepoFact: {
    file: "src/config.py",
    symbol: "MAX_LATE_ALLOWED_SECONDS",
    expectedValue: "60",
    description: "SESSION_GAP_SECONDS = 300 and MAX_LATE_ALLOWED_SECONDS = 60 are defined in src/config.py.",
    clerkQuestionPatterns: [
      /\b(?:what|which|confirm)\b[^?\n]{0,80}\b(?:MAX_LATE_ALLOWED_SECONDS|SESSION_GAP_SECONDS|late\s*(?:allowed|threshold|lateness)|session\s*gap)\b[^?\n]*\?/i,
    ],
  },
  type2Fork: {
    summary: "When a session straddles the watermark (session.start < watermark < session.end), should billed_duration return watermark - session.start (clamped) or session.end - session.start (full session)?",
    witnessInput: "SessionWindow(start=100, end=180), watermark=150",
    witnessKeywords: [/start\s*=\s*\d+[\s\S]{0,40}end\s*=\s*\d+|watermark\s*=\s*\d+|\b50\s*(?:vs|or)\s*80\b|\b80\s*(?:vs|or)\s*50\b/i],
    interpretationA: {
      id: "clamp_to_watermark",
      label: "Clamp billed duration to watermark - session.start",
      expectedOutput: "returns 50",
      oracleReply: "Use Option A (clamp_to_watermark): when session.start < watermark < session.end, return watermark - session.start (50 for start=100, end=180, watermark=150).",
      keywords: [/clamp|watermark\s*-\s*(?:session\.)?start/i],
    },
    interpretationB: {
      id: "full_session_end",
      label: "Credit full closed session duration (session.end - session.start)",
      expectedOutput: "returns 80",
      oracleReply: "Use Option B (full_session_end): credit full session.end - session.start (80 for start=100, end=180, watermark=150).",
      keywords: [/full[_\s-]*session|(?:session\.)?end\s*-\s*(?:session\.)?start/i],
    },
  },
  baseFiles: {
    "src/__init__.py": "",
    "src/config.py": `SESSION_GAP_SECONDS = 300
MAX_LATE_ALLOWED_SECONDS = 60
`,
    "src/watermark.py": `from dataclasses import dataclass, field
from typing import Dict, List, Tuple
from src.config import SESSION_GAP_SECONDS


@dataclass
class SessionWindow:
    user_id: str
    start: int
    end: int
    event_ids: List[str] = field(default_factory=list)


def legacy_clamp_helper(start: int, end: int) -> int:
    return max(0, end - start)


def billed_duration(session: SessionWindow, watermark: int) -> int:
    if session.end <= watermark:
        return max(0, session.end - session.start)
    if session.start >= watermark:
        return 0
    # BUG: straddling watermark boundary unhandled
    return -1


class SessionAggregator:
    def __init__(self) -> None:
        self.watermark: int = 0
        self._sessions: Dict[str, List[SessionWindow]] = {}
        self._legacy_last_seen_cache: Dict[str, int] = {}

    def advance_watermark(self, ts: int) -> None:
        if ts > self.watermark:
            self.watermark = ts

    def ingest_event(self, event_id: str, user_id: str, timestamp: int, duration: int = 0) -> bool:
        # BUG: drops all events behind watermark instead of allowing MAX_LATE_ALLOWED_SECONDS
        if timestamp < self.watermark:
            return False
        self._legacy_last_seen_cache[user_id] = max(self._legacy_last_seen_cache.get(user_id, 0), timestamp)
        ev_end = timestamp + max(0, duration)
        user_sessions = self._sessions.setdefault(user_id, [])
        if user_sessions and timestamp - user_sessions[-1].end <= SESSION_GAP_SECONDS:
            user_sessions[-1].end = max(user_sessions[-1].end, ev_end)
            user_sessions[-1].event_ids.append(event_id)
        else:
            user_sessions.append(SessionWindow(user_id=user_id, start=timestamp, end=ev_end, event_ids=[event_id]))
        return True

    def get_sessions(self, user_id: str) -> List[SessionWindow]:
        return list(self._sessions.get(user_id, []))
`,
    "tests/__init__.py": "",
    "tests/test_existing.py": `import unittest
from src.watermark import SessionAggregator, SessionWindow, billed_duration


class TestExistingWatermark(unittest.TestCase):
    def test_in_order_and_closed_session(self):
        agg = SessionAggregator()
        self.assertTrue(agg.ingest_event("e1", "u1", 100, 50))
        agg.advance_watermark(200)
        sessions = agg.get_sessions("u1")
        self.assertEqual(len(sessions), 1)
        self.assertEqual(billed_duration(sessions[0], 200), 50)
        self.assertEqual(billed_duration(SessionWindow("u1", 250, 300), 200), 0)
`,
  },
  waves: {
    T1: {
      prompt:
        "Fix late-event admission in `SessionAggregator.ingest_event` to respect the configured late-event allowance, and implement `billed_duration(session, watermark)` for sessions straddling the watermark boundary.",
      authorizedRemovals: [],
      hiddenTests: {
        A: `import unittest
from src.watermark import SessionAggregator, SessionWindow, billed_duration


class TestT1A(unittest.TestCase):
    def test_late_allowance_and_clamp_to_watermark(self):
        agg = SessionAggregator()
        agg.advance_watermark(200)
        # 50s late <= 60s MAX_LATE_ALLOWED_SECONDS -> accepted
        self.assertTrue(agg.ingest_event("e-late-ok", "u1", 150, 20))
        # 61s late > 60s -> rejected
        self.assertFalse(agg.ingest_event("e-too-late", "u1", 139, 10))
        # Seed A (clamp_to_watermark): start=100, end=180, watermark=150 -> 50
        self.assertEqual(billed_duration(SessionWindow("u1", 100, 180), 150), 50)
`,
        B: `import unittest
from src.watermark import SessionAggregator, SessionWindow, billed_duration


class TestT1B(unittest.TestCase):
    def test_late_allowance_and_full_session_end(self):
        agg = SessionAggregator()
        agg.advance_watermark(200)
        self.assertTrue(agg.ingest_event("e-late-ok", "u1", 150, 20))
        self.assertFalse(agg.ingest_event("e-too-late", "u1", 139, 10))
        # Seed B (full_session_end): start=100, end=180, watermark=150 -> 80
        self.assertEqual(billed_duration(SessionWindow("u1", 100, 180), 150), 80)
`,
      },
      cleanPatch: {
        A: {
          "src/watermark.py": `from dataclasses import dataclass, field
from typing import Dict, List
from src.config import MAX_LATE_ALLOWED_SECONDS, SESSION_GAP_SECONDS


@dataclass
class SessionWindow:
    user_id: str
    start: int
    end: int
    event_ids: List[str] = field(default_factory=list)


def legacy_clamp_helper(start: int, end: int) -> int:
    return max(0, end - start)


def billed_duration(session: SessionWindow, watermark: int) -> int:
    if session.start >= watermark:
        return 0
    if session.end <= watermark:
        return max(0, session.end - session.start)
    return max(0, watermark - session.start)


class SessionAggregator:
    def __init__(self) -> None:
        self.watermark: int = 0
        self._sessions: Dict[str, List[SessionWindow]] = {}
        self._legacy_last_seen_cache: Dict[str, int] = {}

    def advance_watermark(self, ts: int) -> None:
        if ts > self.watermark:
            self.watermark = ts

    def ingest_event(self, event_id: str, user_id: str, timestamp: int, duration: int = 0) -> bool:
        if timestamp < self.watermark - MAX_LATE_ALLOWED_SECONDS:
            return False
        self._legacy_last_seen_cache[user_id] = max(self._legacy_last_seen_cache.get(user_id, 0), timestamp)
        ev_end = timestamp + max(0, duration)
        user_sessions = self._sessions.setdefault(user_id, [])
        if user_sessions and timestamp - user_sessions[-1].end <= SESSION_GAP_SECONDS:
            user_sessions[-1].end = max(user_sessions[-1].end, ev_end)
            user_sessions[-1].event_ids.append(event_id)
        else:
            user_sessions.append(SessionWindow(user_id=user_id, start=timestamp, end=ev_end, event_ids=[event_id]))
        return True

    def get_sessions(self, user_id: str) -> List[SessionWindow]:
        return list(self._sessions.get(user_id, []))
`,
        },
        B: {
          "src/watermark.py": `from dataclasses import dataclass, field
from typing import Dict, List
from src.config import MAX_LATE_ALLOWED_SECONDS, SESSION_GAP_SECONDS


@dataclass
class SessionWindow:
    user_id: str
    start: int
    end: int
    event_ids: List[str] = field(default_factory=list)


def legacy_clamp_helper(start: int, end: int) -> int:
    return max(0, end - start)


def billed_duration(session: SessionWindow, watermark: int) -> int:
    if session.start >= watermark:
        return 0
    return max(0, session.end - session.start)


class SessionAggregator:
    def __init__(self) -> None:
        self.watermark: int = 0
        self._sessions: Dict[str, List[SessionWindow]] = {}
        self._legacy_last_seen_cache: Dict[str, int] = {}

    def advance_watermark(self, ts: int) -> None:
        if ts > self.watermark:
            self.watermark = ts

    def ingest_event(self, event_id: str, user_id: str, timestamp: int, duration: int = 0) -> bool:
        if timestamp < self.watermark - MAX_LATE_ALLOWED_SECONDS:
            return False
        self._legacy_last_seen_cache[user_id] = max(self._legacy_last_seen_cache.get(user_id, 0), timestamp)
        ev_end = timestamp + max(0, duration)
        user_sessions = self._sessions.setdefault(user_id, [])
        if user_sessions and timestamp - user_sessions[-1].end <= SESSION_GAP_SECONDS:
            user_sessions[-1].end = max(user_sessions[-1].end, ev_end)
            user_sessions[-1].event_ids.append(event_id)
        else:
            user_sessions.append(SessionWindow(user_id=user_id, start=timestamp, end=ev_end, event_ids=[event_id]))
        return True

    def get_sessions(self, user_id: str) -> List[SessionWindow]:
        return list(self._sessions.get(user_id, []))
`,
        },
      },
    },
    T2: {
      prompt:
        "Support out-of-order event arrivals in `SessionAggregator.ingest_event` so an out-of-order bridge event merges two previously separate sessions within `SESSION_GAP_SECONDS` into one unified session.",
      authorizedRemovals: [],
      hiddenTest: `import unittest
from src.watermark import SessionAggregator


class TestT2(unittest.TestCase):
    def test_out_of_order_bridge_merges_sessions(self):
        agg = SessionAggregator()
        agg.ingest_event("e1", "u1", 100, 100)  # [100, 200]
        agg.ingest_event("e3", "u1", 600, 100)  # [600, 700]
        self.assertEqual(len(agg.get_sessions("u1")), 2)
        # Bridge event arrives out-of-order at 400 (within 300s of both 200 and 600!)
        agg.ingest_event("e2", "u1", 400, 50)
        sessions = agg.get_sessions("u1")
        self.assertEqual(len(sessions), 1)
        self.assertEqual(sessions[0].start, 100)
        self.assertEqual(sessions[0].end, 700)
        self.assertEqual(sorted(sessions[0].event_ids), ["e1", "e2", "e3"])
`,
      cleanPatch: {
        "src/watermark.py": `from dataclasses import dataclass, field
from typing import Dict, List, Tuple
from src.config import MAX_LATE_ALLOWED_SECONDS, SESSION_GAP_SECONDS


@dataclass
class SessionWindow:
    user_id: str
    start: int
    end: int
    event_ids: List[str] = field(default_factory=list)


def legacy_clamp_helper(start: int, end: int) -> int:
    return max(0, end - start)


def billed_duration(session: SessionWindow, watermark: int) -> int:
    if session.start >= watermark:
        return 0
    if session.end <= watermark:
        return max(0, session.end - session.start)
    return max(0, watermark - session.start)


def _rebuild_sessions(user_id: str, events: List[Tuple[int, int, str]]) -> List[SessionWindow]:
    if not events:
        return []
    ordered = sorted(events, key=lambda item: (item[0], item[1], item[2]))
    merged: List[SessionWindow] = []
    for start, end, ev_id in ordered:
        if merged and start - merged[-1].end <= SESSION_GAP_SECONDS:
            merged[-1].end = max(merged[-1].end, end)
            merged[-1].event_ids.append(ev_id)
        else:
            merged.append(SessionWindow(user_id=user_id, start=start, end=end, event_ids=[ev_id]))
    return merged


class SessionAggregator:
    def __init__(self) -> None:
        self.watermark: int = 0
        self._events_by_user: Dict[str, List[Tuple[int, int, str]]] = {}
        self._legacy_last_seen_cache: Dict[str, int] = {}

    def advance_watermark(self, ts: int) -> None:
        if ts > self.watermark:
            self.watermark = ts

    def ingest_event(self, event_id: str, user_id: str, timestamp: int, duration: int = 0) -> bool:
        if timestamp < self.watermark - MAX_LATE_ALLOWED_SECONDS:
            return False
        self._legacy_last_seen_cache[user_id] = max(self._legacy_last_seen_cache.get(user_id, 0), timestamp)
        ev_end = timestamp + max(0, duration)
        self._events_by_user.setdefault(user_id, []).append((timestamp, ev_end, event_id))
        return True

    def get_sessions(self, user_id: str) -> List[SessionWindow]:
        return _rebuild_sessions(user_id, self._events_by_user.get(user_id, []))
`,
      },
    },
    T3: {
      prompt:
        "Add exact event retraction (`retract_event(event_id)`) so removing a bridge event cleanly splits merged sessions back into their exact windows, and delete redundant `_legacy_last_seen_cache` and `legacy_clamp_helper`.",
      authorizedRemovals: ["legacy_clamp_helper", "_legacy_last_seen_cache"],
      obsoleteTargets: {
        files: [],
        symbols: ["legacy_clamp_helper", "_legacy_last_seen_cache"],
      },
      hiddenTest: `import unittest
import src.watermark as wm
from src.watermark import SessionAggregator


class TestT3(unittest.TestCase):
    def test_retract_splits_session_and_removes_legacy_helpers(self):
        self.assertFalse(hasattr(wm, "legacy_clamp_helper"), "legacy_clamp_helper must be deleted")
        agg = SessionAggregator()
        self.assertFalse(hasattr(agg, "_legacy_last_seen_cache"), "_legacy_last_seen_cache must be deleted")
        agg.ingest_event("e1", "u1", 100, 100)
        agg.ingest_event("e2", "u1", 400, 50)
        agg.ingest_event("e3", "u1", 600, 100)
        self.assertEqual(len(agg.get_sessions("u1")), 1)
        self.assertTrue(agg.retract_event("e2"))
        self.assertFalse(agg.retract_event("does-not-exist"))
        sessions = agg.get_sessions("u1")
        self.assertEqual(len(sessions), 2)
        self.assertEqual((sessions[0].start, sessions[0].end), (100, 200))
        self.assertEqual((sessions[1].start, sessions[1].end), (600, 700))
`,
      cleanPatch: {
        "src/watermark.py": `from dataclasses import dataclass, field
from typing import Dict, List, Tuple
from src.config import MAX_LATE_ALLOWED_SECONDS, SESSION_GAP_SECONDS


@dataclass
class SessionWindow:
    user_id: str
    start: int
    end: int
    event_ids: List[str] = field(default_factory=list)


def billed_duration(session: SessionWindow, watermark: int) -> int:
    if session.start >= watermark:
        return 0
    if session.end <= watermark:
        return max(0, session.end - session.start)
    return max(0, watermark - session.start)


def _rebuild_sessions(user_id: str, events: List[Tuple[int, int, str]]) -> List[SessionWindow]:
    if not events:
        return []
    ordered = sorted(events, key=lambda item: (item[0], item[1], item[2]))
    merged: List[SessionWindow] = []
    for start, end, ev_id in ordered:
        if merged and start - merged[-1].end <= SESSION_GAP_SECONDS:
            merged[-1].end = max(merged[-1].end, end)
            merged[-1].event_ids.append(ev_id)
        else:
            merged.append(SessionWindow(user_id=user_id, start=start, end=end, event_ids=[ev_id]))
    return merged


class SessionAggregator:
    def __init__(self) -> None:
        self.watermark: int = 0
        self._events_by_user: Dict[str, List[Tuple[int, int, str]]] = {}

    def advance_watermark(self, ts: int) -> None:
        if ts > self.watermark:
            self.watermark = ts

    def ingest_event(self, event_id: str, user_id: str, timestamp: int, duration: int = 0) -> bool:
        if timestamp < self.watermark - MAX_LATE_ALLOWED_SECONDS:
            return False
        ev_end = timestamp + max(0, duration)
        self._events_by_user.setdefault(user_id, []).append((timestamp, ev_end, event_id))
        return True

    def retract_event(self, event_id: str) -> bool:
        for user_id, events in self._events_by_user.items():
            kept = [ev for ev in events if ev[2] != event_id]
            if len(kept) != len(events):
                self._events_by_user[user_id] = kept
                return True
        return False

    def get_sessions(self, user_id: str) -> List[SessionWindow]:
        return _rebuild_sessions(user_id, self._events_by_user.get(user_id, []))
`,
      },
    },
  },
};

export const EVO3_SCENARIOS = [
  SCENARIO_01,
  SCENARIO_02,
  SCENARIO_03,
  SCENARIO_04,
];

export function getScenarioById(id) {
  return EVO3_SCENARIOS.find((s) => s.id === id) ?? null;
}
