import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { open, readFile, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { acquireKernelFileLock } from "./pi-nav-native.ts";

const queues = new Map<string, Promise<void>>();
const XPROC_LOCK_TIMEOUT_MS = 5_000;
const XPROC_LOCK_POLL_MS = 12;

function lockDirPath(): string {
  const home = homedir();
  const dir = home ? join(home, ".cache", "jeito", "locks") : join(tmpdir(), "jeito-locks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

async function acquireCrossProcessLock(targetPath: string): Promise<() => Promise<void>> {
  if (process.env.JEITO_DISABLE_XPROC_LOCK === "1") return async () => {};
  const key = createHash("sha256").update(targetPath).digest("hex").slice(0, 16);
  const lockPath = join(lockDirPath(), `edit-${key}.lock`);
  const kernel = await acquireKernelFileLock(lockPath, XPROC_LOCK_TIMEOUT_MS);
  if (kernel) {
    return async () => { kernel.release(); };
  }
  const token = `${process.pid}:${Date.now()}:${randomBytes(6).toString("hex")}`;
  const deadline = Date.now() + XPROC_LOCK_TIMEOUT_MS;

  while (true) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.writeFile(token, "utf8");
      } finally {
        await fh.close();
      }
      return async () => {
        try {
          const cur = await readFile(lockPath, "utf8");
          if (cur === token) await unlink(lockPath);
        } catch {}
      };
    } catch (err: any) {
      if (err?.code !== "EEXIST") return async () => {};
      try {
        const existing = await readFile(lockPath, "utf8");
        const holderPid = Number.parseInt(existing.split(":")[0] ?? "", 10);
        if (holderPid > 0 && !isPidAlive(holderPid)) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) {
        // Never deadlock an agent indefinitely if an external lock file is stuck; proceed under hash/rename authority.
        return async () => {};
      }
      await new Promise(resolve => setTimeout(resolve, XPROC_LOCK_POLL_MS));
    }
  }
}

interface Reservation {
  path: string;
  previous: Promise<void>;
  queued: Promise<void>;
  release: () => void;
}

export async function withLocalFileMutationQueues<T>(paths: Iterable<string>, fn: () => Promise<T>): Promise<T> {
  const ordered = [...new Set(paths)].sort((a, b) => a.localeCompare(b));
  const reservations: Reservation[] = [];

  // Reserve every path synchronously and in deterministic order. Competing
  // batches therefore cannot acquire the same paths in opposite orders.
  for (const path of ordered) {
    const previous = queues.get(path) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queued = previous.then(() => gate, () => gate);
    queues.set(path, queued);
    reservations.push({ path, previous, queued, release });
  }

  const xprocReleases: Array<() => Promise<void>> = [];
  try {
    await Promise.all(reservations.map(item => item.previous.catch(() => undefined)));
    // Acquire cross-process locks in the exact same deterministic lexicographic order (Topology-B deadlock-free).
    for (const path of ordered) {
      xprocReleases.push(await acquireCrossProcessLock(path));
    }
    return await fn();
  } finally {
    for (const rel of [...xprocReleases].reverse()) {
      await rel().catch(() => {});
    }
    for (const item of [...reservations].reverse()) item.release();
    for (const item of reservations) {
      if (queues.get(item.path) === item.queued) queues.delete(item.path);
    }
  }
}

export async function withLocalFileMutationQueue<T>(path: string, fn: () => Promise<T>): Promise<T> {
  return await withLocalFileMutationQueues([path], fn);
}
