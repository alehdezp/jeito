import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderError } from "./failures.ts";
import { runOwnedProcess, type ProcessResult } from "./owned-process.ts";
import { assertAllowedDestination, type DestinationPolicy } from "./destination-policy.ts";

const MAX_CLONE_BYTES = 2 * 1024 ** 3;
const CLONE_TIMEOUT_MS = 120_000;
interface Identity { dev: number; ino: number }
interface RetainedClone { root: string; rootIdentity: Identity; path: string; identity: Identity; bytes: number }
export interface RepositoryDownload { path: string; title: string; bytes: number; reused: boolean }

function targetFor(raw: string): { key: string; remote: string } | undefined {
  const match = /^https:\/\/(?:www\.)?(github\.com|gitlab\.com)\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(raw);
  if (!match) return undefined;
  const repo = match[3]!.replace(/\.git$/, "");
  if (!repo || [".", ".."].includes(repo) || [".", ".."].includes(match[2]!)) return undefined;
  const key = `${match[1]}/${match[2]}/${repo}`;
  return { key, remote: `https://${key}.git` };
}
async function directoryIdentity(path: string): Promise<Identity | undefined> {
  try { const stat = await lstat(path); return stat.isDirectory() && !stat.isSymbolicLink() ? { dev: stat.dev, ino: stat.ino } : undefined; }
  catch (error: any) { if (error?.code === "ENOENT") return undefined; throw error; }
}
async function stillOwned(path: string, expected: Identity): Promise<boolean> {
  const current = await directoryIdentity(path);
  return current?.dev === expected.dev && current.ino === expected.ino;
}
function processFailure(result: ProcessResult, operation: string): ProviderError {
  const code = result.code;
  const failureClass = code === "ABORT_ERR" ? "aborted" : code === "ETIMEDOUT" ? "timeout" : code === "ENOENT" || code === "UNSUPPORTED_PLATFORM" ? "unavailable" : "network";
  // Git may echo credential-helper output. Report operation and termination cause without raw stderr.
  const reason = code === "ENOENT" ? "required executable was not found" : code === "UNSUPPORTED_PLATFORM" ? "this subprocess operation requires a POSIX host" : code === "ABORT_ERR" ? "cancelled" : code === "ETIMEDOUT" ? "timed out" : `exited ${String(code)}`;
  return new ProviderError(failureClass, `${operation} ${reason}`);
}
function checkAbort(signal?: AbortSignal): void { if (signal?.aborted) throw new ProviderError("aborted", "Repository download cancelled"); }

/** Retention belongs to this registered source handle. Successful research paths are never auto-deleted. */
export function createRepositoryDownloader(pi: Pick<ExtensionAPI, "on">) {
  const shutdown = new AbortController();
  pi.on("session_shutdown", () => shutdown.abort());
  const retained = new Map<string, RetainedClone>();
  return async (raw: string, policy: DestinationPolicy, signal?: AbortSignal): Promise<RepositoryDownload | undefined> => {
    signal = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
    const target = targetFor(raw);
    if (!target) return undefined;
    checkAbort(signal);
    const previous = retained.get(target.key);
    if (previous) {
      if (await stillOwned(previous.root, previous.rootIdentity) && await stillOwned(previous.path, previous.identity)) {
        const valid = await runOwnedProcess("git", ["-C", previous.path, "rev-parse", "--is-inside-work-tree"], { signal, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: { GIT_TERMINAL_PROMPT: "0" } });
        checkAbort(signal);
        if (valid.cleanupComplete !== true) throw processFailure(valid, "Retained clone validation");
        if (valid.ok && valid.stdout.trim() === "true") {
          const origin = await runOwnedProcess("git", ["-C", previous.path, "config", "--local", "--get", "remote.origin.url"], { signal, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: { GIT_TERMINAL_PROMPT: "0" } });
          checkAbort(signal);
          if (origin.cleanupComplete !== true) throw processFailure(origin, "Retained clone source validation");
          if (origin.code === "ENOENT" || origin.code === "UNSUPPORTED_PLATFORM" || origin.code === "ETIMEDOUT") throw processFailure(origin, "Retained clone source validation");
          if (origin.ok && origin.stdout.trim() === target.remote && await stillOwned(previous.root, previous.rootIdentity) && await stillOwned(previous.path, previous.identity)) {
            checkAbort(signal);
            return { path: previous.path, bytes: previous.bytes, title: target.key, reused: true };
          }
        }
        if (valid.code === "ENOENT" || valid.code === "UNSUPPORTED_PLATFORM" || valid.code === "ETIMEDOUT") throw processFailure(valid, "Retained clone validation");
      }
      retained.delete(target.key); // Never delete a retained path: research may have changed it.
    }
    await assertAllowedDestination(target.remote, policy);
    checkAbort(signal);
    const root = await mkdtemp(join(tmpdir(), "jeito-repository-"));
    const rootIdentity = (await directoryIdentity(root))!;
    const path = join(root, "checkout");
    let cleanupComplete = true;
    let identity: Identity | undefined;
    const started = Date.now();
    const run = async (command: string, args: string[]) => {
      checkAbort(signal);
      const remaining = CLONE_TIMEOUT_MS - (Date.now() - started);
      if (remaining <= 0) throw new ProviderError("timeout", "Repository download timed out");
      const result = await runOwnedProcess(command, args, { signal, timeoutMs: remaining, maxOutputBytes: 1024 * 1024, env: { GIT_TERMINAL_PROMPT: "0" } });
      cleanupComplete &&= result.cleanupComplete === true;
      return result;
    };
    try {
      const cloned = await run("git", ["clone", "--filter=blob:none", "--depth", "50", "--origin", "origin", "--", target.remote, path]);
      if (!cloned.ok) throw processFailure(cloned, "Repository clone");
      identity = await directoryIdentity(path);
      if (!identity) throw new ProviderError("unavailable", "Repository clone did not produce an owned checkout directory");
      const valid = await run("git", ["-C", path, "rev-parse", "--is-inside-work-tree"]);
      if (!valid.ok) throw processFailure(valid, "Repository clone validation");
      if (valid.stdout.trim() !== "true") throw new ProviderError("unavailable", "Repository clone did not produce a valid working tree");
      const origin = await run("git", ["-C", path, "config", "--local", "--get", "remote.origin.url"]);
      if (!origin.ok) throw processFailure(origin, "Repository clone source validation");
      if (origin.stdout.trim() !== target.remote) throw new ProviderError("unavailable", "Repository clone source identity could not be confirmed");
      const size = await run("du", ["-sk", path]);
      if (!size.ok) throw processFailure(size, "Repository size check");
      const match = /^(\d+)\s+/.exec(size.stdout);
      const bytes = match ? Number(match[1]) * 1024 : NaN;
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new ProviderError("unavailable", "Repository size check returned no valid size");
      if (bytes > MAX_CLONE_BYTES) throw new ProviderError("unavailable", `Cloned size ${(bytes / 1024 ** 3).toFixed(2)} GiB exceeds the 2 GiB post-download acceptance limit`);
      checkAbort(signal);
      if (!await stillOwned(root, rootIdentity) || !await stillOwned(path, identity)) throw new ProviderError("unavailable", "Repository checkout ownership changed before retention");
      checkAbort(signal);
      retained.set(target.key, { root, rootIdentity, path, identity, bytes });
      return { path, title: target.key, bytes, reused: false };
    } catch (error) {
      const failure = error instanceof ProviderError ? error : new ProviderError("unavailable", "Repository download could not be finalized");
      let cleanup: string;
      try {
        if (!cleanupComplete) cleanup = `Cleanup could not be confirmed; partial files remain at ${root}`;
        else if (!await stillOwned(root, rootIdentity) || identity && !await stillOwned(path, identity)) cleanup = `Scratch ownership changed; left ${root} untouched`;
        else { await rm(root, { recursive: true, force: false }); cleanup = "Owned partial copy removed"; }
      } catch { cleanup = `Cleanup failed; partial files remain at ${root}`; }
      throw new ProviderError(failure.failureClass, `${failure.message}. ${cleanup}.`, undefined, failure.advice);
    }
  };
}
