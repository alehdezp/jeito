/**
 * Zone-Specialist Roster + Uncommitted Working-Tree Delta + Rot Valve (`team.*`).
 * Extracted from `codemode-council.ts` for clean single-responsibility module cohesion.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export const SPECIALIST_ROSTER_STORE_KEY = "__jeito_specialist_roster_v1__";

export interface RosterKvStore {
  get(key: string): unknown;
  set(key: string, value: unknown): unknown;
}

export interface SpecialistRosterEntry {
  name: string;
  zone: string;
  role: string;
  sessionFile?: string;
  persistent?: boolean;
  frameHandle?: string;
  snapshot: Record<string, string>;
  resumeCount: number;
  failStreak: number;
  inFlight: boolean;
  updatedAt: number;
}

const SKIP_WALK_DIRS = new Set([".git", "node_modules", ".runtime", "dist", "target", ".next", "__pycache__", ".venv"]);

export function computeFileTag8(absPath: string): string | undefined {
  try {
    if (!existsSync(absPath)) return undefined;
    const st = statSync(absPath);
    if (!st.isFile() || st.size > 512_000) return undefined;
    const norm = readFileSync(absPath, "utf8").replace(/\r\n?/g, "\n");
    return createHash("sha256").update(norm).digest("hex").slice(0, 8).toUpperCase();
  } catch {
    return undefined;
  }
}

export function captureWorkspaceDigestSnapshot(cwd?: string): Record<string, string> {
  const root = cwd || process.cwd();
  const snap: Record<string, string> = {};
  try {
    const statusOut = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: root,
      encoding: "utf8",
      timeout: 2_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = statusOut.split(/\r?\n/).filter(Boolean);
    for (const line of lines.slice(0, 200)) {
      const rawPath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
      const arrowIdx = rawPath.indexOf(" -> ");
      const relPath = arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath;
      if (!relPath) continue;
      const tag = computeFileTag8(resolve(root, relPath));
      snap[relPath] = tag ?? "DELETED";
    }
    try {
      const headDiff = execFileSync("git", ["diff", "--name-only", "HEAD~1..HEAD"], {
        cwd: root,
        encoding: "utf8",
        timeout: 1_500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const relPath of headDiff.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 80)) {
        if (!(relPath in snap)) {
          const tag = computeFileTag8(resolve(root, relPath));
          if (tag) snap[relPath] = tag;
        }
      }
    } catch {}
    return snap;
  } catch {
    let count = 0;
    const walk = (dir: string) => {
      if (count >= 200) return;
      let entries: any[] = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        if (count >= 200) break;
        if (SKIP_WALK_DIRS.has(ent.name)) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) {
          const tag = computeFileTag8(full);
          if (tag) {
            snap[relative(root, full).replace(/\\/g, "/")] = tag;
            count += 1;
          }
        }
      }
    };
    walk(root);
    return snap;
  }
}

export function diffWorkspaceSnapshots(
  before: Record<string, string> | undefined,
  after: Record<string, string>,
): { changed: boolean; created: string[]; modified: Array<{ path: string; oldHash: string; newHash: string }>; deleted: string[]; text: string } {
  const prev = before ?? {};
  const created: string[] = [];
  const modified: Array<{ path: string; oldHash: string; newHash: string }> = [];
  const deleted: string[] = [];
  const allKeys = new Set([...Object.keys(prev), ...Object.keys(after)]);
  for (const k of [...allKeys].sort()) {
    const a = prev[k];
    const b = after[k];
    if (b === "DELETED" || (a && a !== "DELETED" && !b)) {
      if (a !== "DELETED") deleted.push(k);
    } else if (!a && b) {
      created.push(`${k}#${b}`);
    } else if (a && b && a !== b) {
      modified.push({ path: k, oldHash: a, newHash: b });
    }
  }
  const changed = created.length > 0 || modified.length > 0 || deleted.length > 0;
  if (!changed) {
    return { changed: false, created, modified, deleted, text: "" };
  }
  const lines = ["[External Workspace Delta Since Your Last Turn — re-read modified ranges before editing stale hashes:]"];
  if (modified.length > 0) lines.push(`- Modified: ${modified.slice(0, 16).map((m) => `${m.path} (#${m.oldHash} -> #${m.newHash})`).join(", ")}`);
  if (created.length > 0) lines.push(`- Created/Dirty: ${created.slice(0, 16).join(", ")}`);
  if (deleted.length > 0) lines.push(`- Deleted: ${deleted.slice(0, 12).join(", ")}`);
  return { changed: true, created, modified, deleted, text: lines.join("\n") };
}

function getRosterMap(store: RosterKvStore): Record<string, SpecialistRosterEntry> {
  const raw = store.get(SPECIALIST_ROSTER_STORE_KEY);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, SpecialistRosterEntry>) };
  }
  return {};
}

export function recordSpecialistCompletion(
  params: {
    name: string;
    zone?: string;
    role?: string;
    sessionFile?: string;
    persistent?: boolean;
    frameHandle?: string;
    isError?: boolean;
    cwd?: string;
  },
  store: RosterKvStore,
): SpecialistRosterEntry | undefined {
  const cleanName = String(params.name ?? "").trim();
  if (!cleanName || /\b(?:blind|goldfish|cold|breaker)\b/i.test(cleanName)) return undefined;
  const roster = getRosterMap(store);
  const zoneKey = String(params.zone ?? "").trim() || cleanName;
  const prev = roster[zoneKey] ?? Object.values(roster).find((e) => e.name === cleanName);
  const key = prev?.zone || zoneKey;
  const entry: SpecialistRosterEntry = {
    name: cleanName,
    zone: key,
    role: params.role ?? prev?.role ?? "specialist",
    sessionFile: params.sessionFile ?? prev?.sessionFile,
    persistent: params.persistent ?? prev?.persistent ?? false,
    frameHandle: params.frameHandle ?? prev?.frameHandle,
    snapshot: captureWorkspaceDigestSnapshot(params.cwd),
    resumeCount: prev?.resumeCount ?? 0,
    failStreak: params.isError ? (prev?.failStreak ?? 0) + 1 : (prev?.failStreak ?? 0),
    inFlight: false,
    updatedAt: Date.now(),
  };
  roster[key] = entry;
  store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
  return entry;
}

export function buildResumeDeltaForSession(
  lookup: { name?: string; sessionPath?: string; cwd?: string },
  store: RosterKvStore,
): string {
  const roster = getRosterMap(store);
  const entry = Object.values(roster).find(
    (e) => (lookup.sessionPath && e.sessionFile === lookup.sessionPath) || (lookup.name && (e.name === lookup.name || e.zone === lookup.name)),
  );
  if (!entry) return "";
  const curSnap = captureWorkspaceDigestSnapshot(lookup.cwd);
  const delta = diffWorkspaceSnapshots(entry.snapshot, curSnap);
  entry.snapshot = curSnap;
  entry.resumeCount += 1;
  entry.updatedAt = Date.now();
  roster[entry.zone] = entry;
  store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
  return delta.text;
}

export function executeTeamRoster(_rawArgs: unknown, store: RosterKvStore): Record<string, unknown> {
  const roster = getRosterMap(store);
  return { ok: true, specialists: Object.values(roster) };
}

export function executeTeamMarkFailure(rawArgs: unknown, store: RosterKvStore): Record<string, unknown> {
  const obj = typeof rawArgs === "string" ? { target: rawArgs } : (rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : {});
  const target = String(obj.zone ?? obj.name ?? obj.target ?? "").trim();
  const roster = getRosterMap(store);
  const entry = roster[target] ?? Object.values(roster).find((e) => e.name === target);
  if (!entry) return { ok: false, error: `No specialist '${target}' in roster` };
  entry.failStreak += 1;
  entry.updatedAt = Date.now();
  roster[entry.zone] = entry;
  store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
  return { ok: true, specialist: entry, rotValveTripped: entry.failStreak >= 2 };
}

export function executeTeamEvict(rawArgs: unknown, store: RosterKvStore): Record<string, unknown> {
  const obj = typeof rawArgs === "string" ? { target: rawArgs } : (rawArgs && typeof rawArgs === "object" ? (rawArgs as Record<string, unknown>) : {});
  const target = String(obj.zone ?? obj.name ?? obj.target ?? "").trim();
  const roster = getRosterMap(store);
  const entry = roster[target] ?? Object.values(roster).find((e) => e.name === target);
  if (!entry) return { ok: false, error: `No specialist '${target}' in roster` };
  delete roster[entry.zone];
  store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
  return { ok: true, evicted: entry.zone };
}

export function executeTeamPrepareAssignment(rawArgs: unknown, ctx: any, store: RosterKvStore): Record<string, unknown> {
  const obj = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  const zone = String(obj.zone ?? obj.name ?? "").trim();
  const task = String(obj.task ?? obj.message ?? "").trim();
  if (!zone || !task) {
    return { ok: false, error: "team.assign({ zone, name?, task, attach?, pivot?, fresh? }) requires non-empty `zone` and `task`" };
  }
  const name = String(obj.name ?? `${zone}-specialist`).trim();
  const roster = getRosterMap(store);
  const existing = roster[zone] ?? Object.values(roster).find((e) => e.name === name);
  const maxResumes = typeof obj.maxResumes === "number" ? obj.maxResumes : 3;
  const pivot = obj.pivot === true;
  const fresh = obj.fresh === true;

  if (existing && (existing.sessionFile || existing.persistent) && !existing.inFlight) {
    const rotReasons: string[] = [];
    if (pivot) rotReasons.push("architectural pivot");
    if (fresh) rotReasons.push("explicit fresh reset");
    if (existing.failStreak >= 2) rotReasons.push(`failStreak=${existing.failStreak} (>=2 failed verifications)`);
    if (existing.resumeCount >= maxResumes) rotReasons.push(`resumeCount=${existing.resumeCount} (>=${maxResumes} turn cap)`);

    if (rotReasons.length > 0) {
      const reason = rotReasons.join(", ");
      delete roster[existing.zone];
      roster[zone] = {
        name,
        zone,
        role: existing.role,
        snapshot: captureWorkspaceDigestSnapshot(ctx?.cwd),
        resumeCount: 0,
        failStreak: 0,
        inFlight: true,
        updatedAt: Date.now(),
      };
      store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
      const resetPrefix = `[Rot-Valve Clean Reset — Prior '${existing.name}' session evicted (${reason}). Inspect live workspace bytes directly without defending prior design assumptions.]`;
      return {
        ok: true,
        mode: "spawn_fresh",
        evicted: true,
        evictedReason: reason,
        name,
        zone,
        task: `${resetPrefix}\n\n${task}`,
      };
    }

    const curSnap = captureWorkspaceDigestSnapshot(ctx?.cwd);
    const delta = diffWorkspaceSnapshots(existing.snapshot, curSnap);
    existing.snapshot = curSnap;
    existing.resumeCount += 1;
    existing.inFlight = true;
    existing.updatedAt = Date.now();
    roster[existing.zone] = existing;
    store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
    const enrichedMessage = delta.text ? `${delta.text}\n\n${task}` : task;
    return {
      ok: true,
      mode: existing.persistent ? "send_persistent" : "resume_session",
      evicted: false,
      name: existing.name,
      zone: existing.zone,
      sessionPath: existing.sessionFile,
      resumeCount: existing.resumeCount,
      deltaInjected: delta.changed,
      message: enrichedMessage,
    };
  }

  const spawnName = existing?.inFlight ? `${name}-parallel-${Date.now().toString(36).slice(-3)}` : name;
  if (!existing) {
    roster[zone] = {
      name: spawnName,
      zone,
      role: String(obj.role ?? "specialist"),
      snapshot: captureWorkspaceDigestSnapshot(ctx?.cwd),
      resumeCount: 0,
      failStreak: 0,
      inFlight: true,
      updatedAt: Date.now(),
    };
    store.set(SPECIALIST_ROSTER_STORE_KEY, roster);
  }
  return {
    ok: true,
    mode: "spawn_fresh",
    evicted: false,
    name: spawnName,
    zone,
    task,
  };
}
