// Wave 3A Superpowers for `refs`:
// 1. Subsystem Architecture Topology (`refs("frontend/src/workbench")`)
// 2. Multi-Query Co-Connected Subgraph Fusion (`refs({ queries: ["OptionSwitcher", "useStudioChoice", "studioUrl"] })`)
// 3. Plain-English Concept -> Connected Cluster Pinning (`refs("how studio option choices sync into URL query params")`)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { callPiNav, graphQueryWithPiNav, graphSyncWithPiNav, isSafeGraphSyncRoot } from "./pi-nav-native.ts";
import { canonicalExistingPath, displayPath, expandTilde } from "./path-resolve.ts";
import { detectProjectRoot } from "./project-root.ts";
import { getSessionSeenLedger, type SessionSeenLedger } from "./session-seen-ledger.ts";
import { computeDigest, computeTag } from "./snapshot-store.ts";
import { normalizeToLF, splitLogicalLines, stripBom } from "./text-normalize.ts";
import { renderContiguousIslands, type TraceHit } from "./spine-trace.ts";
import type { SeenAuthorityRecord } from "./connected-slice.ts";

// ---------------------------------------------------------------------------
// Shared Helpers
// ---------------------------------------------------------------------------

function readBoundaryDocOneLineSummary(absPath: string): string {
  try {
    const raw = readFileSync(absPath, "utf8");
    const text = normalizeToLF(stripBom(raw).text);
    const lines = text.split("\n");
    let i = 0;
    if (lines[0]?.trim() === "---") {
      i = 1;
      let desc = "";
      let owns = "";
      let title = "";
      while (i < lines.length && lines[i]!.trim() !== "---") {
        const line = lines[i]!.trim();
        const dm = /^description:\s*["']?(.+?)["']?$/i.exec(line);
        if (dm?.[1]) desc = dm[1].trim();
        const om = /^owns:\s*["']?(.+?)["']?$/i.exec(line);
        if (om?.[1]) owns = om[1].trim();
        const tm = /^title:\s*["']?(.+?)["']?$/i.exec(line);
        if (tm?.[1]) title = tm[1].trim();
        i++;
      }
      const chosen = desc || owns || title;
      if (chosen) return chosen.slice(0, 140);
      i++;
    }
    for (; i < Math.min(lines.length, 40); i++) {
      const l = lines[i]!.trim();
      if (!l || l.startsWith("#") || l.startsWith("```") || l.startsWith("<!--") || l.startsWith("|")) continue;
      const clean = l.replace(/^[-*]\s+/, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim();
      if (clean.length >= 12) return clean.slice(0, 140);
    }
  } catch {}
  return "";
}

function discoverBoundaryDocsForDir(dirAbs: string, projectRoot: string, cwd: string): Array<{ path: string; summary: string }> {
  const candidates = ["AGENTS.md", "CLAUDE.md", "README.md", "TESTING.md", "ARCHITECTURE.md"];
  const found: Array<{ path: string; summary: string }> = [];
  const seen = new Set<string>();
  const probeDir = (d: string) => {
    for (const name of candidates) {
      const p = join(d, name);
      if (!existsSync(p)) continue;
      try {
        if (!statSync(p).isFile()) continue;
        const canon = canonicalExistingPath(p);
        if (seen.has(canon)) continue;
        seen.add(canon);
        const disp = displayPath(cwd, canon);
        found.push({ path: disp, summary: readBoundaryDocOneLineSummary(canon) });
      } catch {}
    }
  };
  probeDir(dirAbs);
  // Also include nearest parent AGENTS.md if dir itself has no AGENTS.md
  if (!found.some(f => basename(f.path).toLowerCase() === "agents.md")) {
    let cur = dirname(dirAbs);
    const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
    for (let depth = 0; depth < 3; depth++) {
      const rel = relative(canonRoot, cur);
      if (rel.startsWith("..") || isAbsolute(rel)) break;
      const agentsPath = join(cur, "AGENTS.md");
      if (existsSync(agentsPath)) {
        try {
          const canon = canonicalExistingPath(agentsPath);
          if (!seen.has(canon)) {
            seen.add(canon);
            found.push({ path: displayPath(cwd, canon), summary: readBoundaryDocOneLineSummary(canon) });
          }
        } catch {}
        break;
      }
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return found.slice(0, 4);
}

async function ensureGraphWarmForQuery(root: string, signal?: AbortSignal): Promise<boolean> {
  if (!isSafeGraphSyncRoot(root)) return false;
  try {
    const st = await graphSyncWithPiNav({ root, statusOnly: true, timeoutMs: 800, signal });
    if (st && "ready" in st && st.ready) return true;
    const synced = await graphSyncWithPiNav({ root, timeoutMs: 6_000, signal });
    return Boolean(synced && "ok" in synced && synced.ok);
  } catch {
    return false;
  }
}

function readNormalizedSmallFile(absPath: string): { canonicalPath: string; normalized: string; lines: string[]; digest: string; tag: string } | undefined {
  try {
    if (!existsSync(absPath)) return undefined;
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 1_500_000) return undefined;
    const canon = canonicalExistingPath(absPath);
    const raw = readFileSync(canon, "utf8");
    const normalized = normalizeToLF(stripBom(raw).text);
    return {
      canonicalPath: canon,
      normalized,
      lines: splitLogicalLines(normalized).lines,
      digest: computeDigest(normalized),
      tag: computeTag(normalized),
    };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 1. Subsystem Architecture Topology (`refs("frontend/src/workbench")`)
// ---------------------------------------------------------------------------

export interface DirTopologySymbol {
  name: string;
  kind: string;
  line: number;
}

export interface DirTopologyResult {
  ok: boolean;
  ready: boolean;
  dir: string;
  totalFiles: number;
  prodFiles: number;
  testFiles: number;
  externalTestCount: number;
  collapsed: boolean;
  boundaryDocs: Array<{ path: string; summary: string }>;
  entrypoints: Array<{ path: string; externalImporters: number; internalImporters: number; viaBarrel?: string; authority: number; symbols: DirTopologySymbol[] }>;
  hubs: Array<{ path: string; internalIn: number; externalIn: number; internalOut: number; authority: number; symbols: DirTopologySymbol[] }>;
  layers: Array<{ name: string; fileCount: number; sample: string[] }>;
  tests: string[];
  externalInTotal: number;
  externalIn: Array<{ path: string; edges: number }>;
  externalOutTotal: number;
  externalOut: Array<{ path: string; edges: number }>;
  cycles: string[][];
  text: string;
  complete: boolean;
  elapsedMs: number;
}

function formatSymList(syms: readonly DirTopologySymbol[] | undefined): string {
  if (!syms || syms.length === 0) return "";
  return syms.slice(0, 4).map(s => `${s.name}:${s.line}`).join(", ");
}

export async function buildDirTopologyReport(params: {
  target: string;
  cwd: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<DirTopologyResult> {
  const started = performance.now();
  const absDir = resolve(params.cwd, expandTilde(params.target));
  const canonDir = (() => { try { return canonicalExistingPath(absDir); } catch { return absDir; } })();
  const projectRoot = detectProjectRoot(canonDir).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const relDir = relative(canonRoot, canonDir).replace(/\\/g, "/") || ".";
  const displayDir = displayPath(params.cwd, canonDir) || params.target;
  const limit = Math.max(4, Math.min(30, params.limit ?? 15));

  const boundaryDocs = discoverBoundaryDocsForDir(canonDir, canonRoot, params.cwd);

  let native = await graphQueryWithPiNav<Record<string, any>>({
    root: canonRoot,
    op: "dir_topology",
    target: relDir,
    limit,
    timeoutMs: 3_000,
    signal: params.signal,
  }).catch(() => undefined);

  if (!native || native.ready === false) {
    const warmed = await ensureGraphWarmForQuery(canonRoot, params.signal);
    if (warmed) {
      native = await graphQueryWithPiNav<Record<string, any>>({
        root: canonRoot,
        op: "dir_topology",
        target: relDir,
        limit,
        timeoutMs: 3_000,
        signal: params.signal,
      }).catch(() => undefined);
    }
  }

  // Fallback to `pi_nav_map` when graph.sqlite is unavailable or dir has no indexed code files
  if (!native || native.ready === false || native.found === false) {
    const fallbackFiles: string[] = [];
    const fallbackDirs: Map<string, string[]> = new Map();
    try {
      const mapOut = await callPiNav({
        root: canonRoot,
        operation: "pi_nav_map",
        args: { path: canonDir, depth: 3 },
        timeoutMs: 3_000,
        signal: params.signal,
      });
      const entries = Array.isArray(mapOut?.structured?.data?.entries) ? mapOut.structured.data.entries : [];
      for (const e of entries) {
        if (e?.kind !== "file" || typeof e?.path !== "string") continue;
        const rel = String(e.path).replace(/\\/g, "/");
        fallbackFiles.push(rel);
        const stripped = relDir !== "." && rel.startsWith(`${relDir}/`) ? rel.slice(relDir.length + 1) : rel;
        const layer = stripped.includes("/") ? `${stripped.split("/")[0]}/` : "(root)";
        const list = fallbackDirs.get(layer) ?? [];
        list.push(stripped);
        fallbackDirs.set(layer, list);
      }
    } catch {
      try {
        for (const ent of readdirSync(canonDir, { withFileTypes: true })) {
          if (ent.name.startsWith(".")) continue;
          const layer = ent.isDirectory() ? `${ent.name}/` : "(root)";
          const list = fallbackDirs.get(layer) ?? [];
          list.push(ent.name);
          fallbackDirs.set(layer, list);
          if (ent.isFile()) fallbackFiles.push(ent.name);
        }
      } catch {}
    }
    const layers = [...fallbackDirs.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([name, list]) => ({ name, fileCount: list.length, sample: list.slice(0, 4) }));

    const lines: string[] = [
      `[refs: ${displayDir} | topology · ${fallbackFiles.length} file(s) (map fallback)]`,
    ];
    if (boundaryDocs.length > 0) {
      lines.push("Boundary Docs:");
      for (const d of boundaryDocs) lines.push(`  - ${d.path}${d.summary ? ` — ${d.summary}` : ""}`);
    }
    if (layers.length > 0) {
      lines.push(`Layers (${layers.length}):`);
      for (const l of layers) lines.push(`  - ${l.name} (${l.fileCount}): ${l.sample.join(", ")}`);
    } else {
      lines.push("No indexed source files in directory.");
    }
    return {
      ok: true,
      ready: false,
      dir: displayDir,
      totalFiles: fallbackFiles.length,
      prodFiles: fallbackFiles.length,
      testFiles: 0,
      externalTestCount: 0,
      collapsed: fallbackFiles.length > 80,
      boundaryDocs,
      entrypoints: [],
      hubs: [],
      layers,
      tests: [],
      externalInTotal: 0,
      externalIn: [],
      externalOutTotal: 0,
      externalOut: [],
      cycles: [],
      text: lines.join("\n"),
      complete: true,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  const toDisp = (repoRel: string): string => {
    const abs = resolve(canonRoot, repoRel);
    return displayPath(params.cwd, abs) || repoRel;
  };
  const shortInDir = (repoRel: string): string => {
    const prefix = relDir === "." ? "" : `${relDir}/`;
    return prefix && repoRel.startsWith(prefix) ? repoRel.slice(prefix.length) : toDisp(repoRel);
  };

  const totalFiles = Number(native.totalFiles ?? 0);
  const prodFiles = Number(native.prodFiles ?? 0);
  const testFiles = Number(native.testFiles ?? 0);
  const externalTestCount = Number(native.externalTestCount ?? 0);
  const collapsed = Boolean(native.collapsed);

  const entrypoints = (Array.isArray(native.entrypoints) ? native.entrypoints : []).map((e: any) => ({
    path: toDisp(String(e.path ?? "")),
    externalImporters: Number(e.externalImporters ?? 0),
    internalImporters: Number(e.internalImporters ?? 0),
    ...(e.viaBarrel ? { viaBarrel: shortInDir(String(e.viaBarrel)) } : {}),
    authority: Number(e.authority ?? 0),
    symbols: Array.isArray(e.symbols) ? e.symbols : [],
  }));

  const hubs = (Array.isArray(native.hubs) ? native.hubs : []).map((h: any) => ({
    path: toDisp(String(h.path ?? "")),
    internalIn: Number(h.internalIn ?? 0),
    externalIn: Number(h.externalIn ?? 0),
    internalOut: Number(h.internalOut ?? 0),
    authority: Number(h.authority ?? 0),
    symbols: Array.isArray(h.symbols) ? h.symbols : [],
  }));

  const layers = (Array.isArray(native.layers) ? native.layers : []).map((l: any) => ({
    name: String(l.name ?? "(root)"),
    fileCount: Number(l.fileCount ?? 0),
    sample: Array.isArray(l.sample) ? l.sample.map(String) : [],
  }));

  const tests = (Array.isArray(native.tests) ? native.tests : []).map((t: any) => toDisp(String(t)));
  const externalInTotal = Number(native.externalInTotal ?? 0);
  const externalIn = (Array.isArray(native.externalIn) ? native.externalIn : []).map((e: any) => ({
    path: toDisp(String(e.path ?? "")),
    edges: Number(e.edges ?? 0),
  }));
  const externalOutTotal = Number(native.externalOutTotal ?? 0);
  const externalOut = (Array.isArray(native.externalOut) ? native.externalOut : []).map((e: any) => ({
    path: toDisp(String(e.path ?? "")),
    edges: Number(e.edges ?? 0),
  }));
  const cycles: string[][] = (Array.isArray(native.cycles) ? native.cycles : []).map((c: any) =>
    Array.isArray(c) ? c.map((p: any) => shortInDir(String(p))) : [],
  ).filter((c: string[]) => c.length > 1);

  // Format crisp 1-screen Subsystem Architecture Map
  const lines: string[] = [
    `[refs: ${displayDir} | topology · ${totalFiles} files (${prodFiles} prod, ${testFiles} test)${collapsed ? " · collapsed >80" : ""}]`,
  ];

  if (boundaryDocs.length > 0) {
    lines.push("Boundary Docs:");
    for (const d of boundaryDocs) {
      lines.push(`  - ${d.path}${d.summary ? ` — ${d.summary}` : ""}`);
    }
  } else {
    lines.push("Boundary Docs: none");
  }

  if (entrypoints.length > 0) {
    lines.push(`Entrypoints (${entrypoints.length}):`);
    for (const ep of entrypoints.slice(0, 6)) {
      const via = ep.viaBarrel ? ` · via ${ep.viaBarrel}` : "";
      const syms = formatSymList(ep.symbols);
      lines.push(`  - ${ep.path} (ext=${ep.externalImporters}, in=${ep.internalImporters}${via})${syms ? ` — ${syms}` : ""}`);
    }
  } else {
    lines.push("Entrypoints: none detected");
  }

  if (hubs.length > 0) {
    lines.push(`Core Internal Hubs (${hubs.length}):`);
    for (const hub of hubs.slice(0, 6)) {
      const authTag = hub.authority > 0 ? `, auth=${hub.authority.toFixed(2)}` : "";
      const syms = formatSymList(hub.symbols);
      lines.push(`  - ${hub.path} (in=${hub.internalIn}, out=${hub.internalOut}${authTag})${syms ? ` — ${syms}` : ""}`);
    }
  }

  if (layers.length > 0) {
    lines.push(`Layers & Leaf Modules (${layers.length} group${layers.length === 1 ? "" : "s"}${collapsed ? " · collapsed" : ""}):`);
    for (const layer of layers.slice(0, 10)) {
      const extra = layer.fileCount > layer.sample.length ? `, +${layer.fileCount - layer.sample.length}` : "";
      lines.push(`  - ${layer.name} (${layer.fileCount} files): ${layer.sample.join(", ")}${extra}`);
    }
  }

  if (tests.length > 0 || testFiles > 0 || externalTestCount > 0) {
    const extNote = externalTestCount > 0 ? `, ${externalTestCount} external` : "";
    lines.push(`Tests (${testFiles} local${extNote}): ${tests.slice(0, 5).join(", ")}${tests.length > 5 ? ` (+${tests.length - 5} more)` : ""}`);
  } else {
    lines.push("Tests: none detected");
  }

  const extInSummary = externalIn.length > 0
    ? `${externalIn.slice(0, 4).map(e => `${e.path}(${e.edges})`).join(", ")}${externalInTotal > 4 ? ` (+${externalInTotal - 4} more)` : ""}`
    : "none";
  const extOutSummary = externalOut.length > 0
    ? `${externalOut.slice(0, 4).map(e => `${e.path}(${e.edges})`).join(", ")}${externalOutTotal > 4 ? ` (+${externalOutTotal - 4} more)` : ""}`
    : "none";
  const cycleSummary = cycles.length > 0
    ? cycles.slice(0, 3).map(c => c.join(" ↔ ")).join("; ")
    : "none";
  lines.push("External Boundary & Cycles:");
  lines.push(`  - External importers (${externalInTotal}): ${extInSummary}`);
  lines.push(`  - External deps (${externalOutTotal}): ${extOutSummary}`);
  lines.push(`  - Internal cycles: ${cycleSummary}`);

  return {
    ok: true,
    ready: true,
    dir: displayDir,
    totalFiles,
    prodFiles,
    testFiles,
    externalTestCount,
    collapsed,
    boundaryDocs,
    entrypoints,
    hubs,
    layers,
    tests,
    externalInTotal,
    externalIn,
    externalOutTotal,
    externalOut,
    cycles,
    text: lines.join("\n"),
    complete: true,
    elapsedMs: Math.round(performance.now() - started),
  };
}

// ---------------------------------------------------------------------------
// 2. Multi-Query Co-Connected Subgraph Fusion (`refs({ queries: [...] })`)
// ---------------------------------------------------------------------------

export interface FusionSeedResolved {
  id: string;
  query: string;
  resolved: boolean;
  path?: string;
  canonicalPath?: string;
  repoRelPath?: string;
  symbol?: string;
  line?: number;
  disjoint?: boolean;
  note?: string;
}

export interface FusionBridgeJunction {
  path: string;
  canonicalPath?: string;
  hash?: string;
  line: number;
  coverage: number;
  sumHops: number;
  inDegree: number;
  idfScore: number;
  wires: string[];
  details: Array<{ seed: string; seedLabel: string; hops: number; via: string; line?: number; kind?: string; symbol?: string }>;
}

export interface SubgraphFusionResult {
  ok: boolean;
  queries: string[];
  seeds: FusionSeedResolved[];
  directLinks: Array<Record<string, unknown>>;
  bridges: FusionBridgeJunction[];
  disjointSeeds: string[];
  seen: SeenAuthorityRecord[];
  text: string;
  complete: boolean;
  elapsedMs: number;
}

export async function buildMultiQuerySubgraphFusion(params: {
  queries: readonly string[];
  cwd: string;
  resolveSingleSeed: (rawQuery: string) => Promise<{
    path?: string;
    canonicalPath?: string;
    symbol?: string;
    line?: number;
    note?: string;
  }>;
  sessionId?: string;
  branchEntries?: readonly any[];
  signal?: AbortSignal;
}): Promise<SubgraphFusionResult> {
  const started = performance.now();
  const cleanQueries = params.queries.map(q => q.trim()).filter(Boolean).slice(0, 5);
  const projectRoot = detectProjectRoot(params.cwd).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const ledger: SessionSeenLedger = getSessionSeenLedger(params.sessionId);
  if (params.branchEntries) ledger.syncBranchCompressMarker(params.branchEntries);

  // Batch-resolve all 2..5 seeds in parallel
  const resolvedList = await Promise.all(
    cleanQueries.map(async (q, idx): Promise<FusionSeedResolved> => {
      const id = `S${idx + 1}`;
      try {
        const res = await params.resolveSingleSeed(q);
        if (res.canonicalPath) {
          const repoRel = relative(canonRoot, res.canonicalPath).replace(/\\/g, "/");
          return {
            id,
            query: q,
            resolved: true,
            path: res.path ?? displayPath(params.cwd, res.canonicalPath),
            canonicalPath: res.canonicalPath,
            repoRelPath: repoRel,
            ...(res.symbol ? { symbol: res.symbol } : {}),
            ...(res.line ? { line: res.line } : {}),
            ...(res.note ? { note: res.note } : {}),
          };
        }
      } catch {}
      return { id, query: q, resolved: false, disjoint: true };
    }),
  );

  const validSeeds = resolvedList.filter(s => s.resolved && s.repoRelPath && !s.repoRelPath.startsWith(".."));
  let native: Record<string, any> | undefined;
  if (validSeeds.length >= 2) {
    const payload = validSeeds.map(s => ({
      id: s.id,
      label: s.query,
      filePath: s.repoRelPath,
      ...(s.symbol ? { symbol: s.symbol } : {}),
      ...(s.line ? { startLine: s.line } : {}),
    }));
    native = await graphQueryWithPiNav<Record<string, any>>({
      root: canonRoot,
      op: "subgraph_fusion",
      seeds: payload,
      maxDepth: 3,
      timeoutMs: 3_000,
      signal: params.signal,
    }).catch(() => undefined);

    if (!native || native.ready === false) {
      const warmed = await ensureGraphWarmForQuery(canonRoot, params.signal);
      if (warmed) {
        native = await graphQueryWithPiNav<Record<string, any>>({
          root: canonRoot,
          op: "subgraph_fusion",
          seeds: payload,
          maxDepth: 3,
          timeoutMs: 3_000,
          signal: params.signal,
        }).catch(() => undefined);
      }
    }
  }

  const toDisp = (repoRel: string): string => {
    const abs = resolve(canonRoot, repoRel);
    return displayPath(params.cwd, abs) || repoRel;
  };

  const directLinks: Array<Record<string, unknown>> = Array.isArray(native?.directLinks) ? native.directLinks : [];
  const rawBridges: any[] = Array.isArray(native?.bridges) ? native.bridges : [];
  const disjointSet = new Set<string>(
    Array.isArray(native?.disjointSeeds)
      ? native.disjointSeeds.map(String)
      : resolvedList.filter(s => !s.resolved || validSeeds.length < 2).map(s => s.id),
  );
  for (const s of resolvedList) {
    if (!s.resolved || disjointSet.has(s.id)) s.disjoint = true;
  }

  const bridges: FusionBridgeJunction[] = rawBridges.slice(0, 5).map(b => {
    const repoRel = String(b.path ?? "");
    const abs = resolve(canonRoot, repoRel);
    const canon = (() => { try { return existsSync(abs) ? canonicalExistingPath(abs) : undefined; } catch { return undefined; } })();
    return {
      path: toDisp(repoRel),
      ...(canon ? { canonicalPath: canon } : {}),
      line: Math.max(1, Number(b.line ?? 1)),
      coverage: Number(b.coverage ?? 0),
      sumHops: Number(b.sumHops ?? 1),
      inDegree: Number(b.inDegree ?? 0),
      idfScore: Number(b.idfScore ?? 0),
      wires: Array.isArray(b.wires) ? b.wires.map(String) : [],
      details: Array.isArray(b.details) ? b.details : [],
    };
  });

  // Collect deduplicated edit-ready `#HASH` islands (seeds + top 3 bridge junctions)
  const hitsByFile = new Map<string, { display: string; hits: TraceHit[] }>();
  const addIslandHit = (canon: string, disp: string, line: number, tags: TraceHit["tags"], priority: number) => {
    let entry = hitsByFile.get(canon);
    if (!entry) {
      entry = { display: disp, hits: [] };
      hitsByFile.set(canon, entry);
    }
    entry.hits.push({ line, tags, contextBefore: 2, contextAfter: 3, priority });
  };

  for (const s of resolvedList) {
    if (s.canonicalPath && s.path) {
      addIslandHit(s.canonicalPath, s.path, s.line ?? 1, ["ENTRY"], 4);
    }
  }
  for (const b of bridges.slice(0, 3)) {
    if (b.canonicalPath) {
      addIslandHit(b.canonicalPath, b.path, b.line, ["CALLER"], 5);
      for (const d of b.details) {
        if (typeof d.line === "number" && d.line >= 1) {
          addIslandHit(b.canonicalPath, b.path, d.line, ["CALLER"], 4);
        }
      }
    }
  }

  const seen: SeenAuthorityRecord[] = [];
  const islandBlocks: string[] = [];
  const hashByCanon = new Map<string, string>();

  for (const [canon, info] of hitsByFile.entries()) {
    const fileMeta = readNormalizedSmallFile(canon);
    if (!fileMeta) continue;
    hashByCanon.set(canon, fileMeta.tag);
    const rendered = await renderContiguousIslands({
      canonicalPath: fileMeta.canonicalPath,
      display: info.display,
      normalized: fileMeta.normalized,
      lines: fileMeta.lines,
      digest: fileMeta.digest,
      tag: fileMeta.tag,
      hits: info.hits,
      ledger,
      seen,
      maxIslands: 4,
      maxTotalLines: 36,
      signal: params.signal,
    });
    if (rendered.text) islandBlocks.push(rendered.text);
  }

  for (const b of bridges) {
    if (b.canonicalPath) {
      const h = hashByCanon.get(b.canonicalPath);
      if (h) b.hash = h;
    }
  }

  const lines: string[] = [
    `[refs: fusion (${cleanQueries.length} queries: ${cleanQueries.join(" · ")})]`,
    "Seeds:",
  ];
  for (const s of resolvedList) {
    const dj = s.disjoint ? " [DISJOINT]" : "";
    if (s.resolved && s.path) {
      const loc = s.symbol ? `${s.path}::${s.symbol}` : `${s.path}:${s.line ?? 1}`;
      const h = s.canonicalPath && hashByCanon.get(s.canonicalPath) ? ` [#${hashByCanon.get(s.canonicalPath)}]` : "";
      lines.push(`  - ${s.id} "${s.query}" → ${loc}${h}${dj}`);
    } else {
      lines.push(`  - ${s.id} "${s.query}" → unresolved [DISJOINT]`);
    }
  }

  if (directLinks.length > 0) {
    lines.push(`Direct Seed Links (${directLinks.length}):`);
    for (const dl of directLinks.slice(0, 6)) {
      if (dl.sameFile) {
        lines.push(`  - ${dl.from} ↔ ${dl.to} (same file: ${toDisp(String(dl.path ?? ""))})`);
      } else {
        const symTag = dl.symbol ? ` (${dl.symbol})` : "";
        lines.push(`  - ${dl.from} ↔ ${dl.to} via ${toDisp(String(dl.sourceFile ?? ""))}:${dl.line ?? 1} → ${toDisp(String(dl.targetFile ?? ""))}${symTag}`);
      }
    }
  }

  if (bridges.length > 0) {
    lines.push(`Bridge / Intersection Junctions (${bridges.length}):`);
    for (const b of bridges) {
      const hashTag = b.hash ? ` [#${b.hash}]` : "";
      lines.push(`  ★ ${b.path}:${b.line}${hashTag} wires ${b.wires.join("↔")} (idf=${b.idfScore.toFixed(2)}, hops=${b.sumHops}, inDeg=${b.inDegree})`);
    }
  } else if (directLinks.length === 0) {
    lines.push("Bridge / Intersection Junctions: none within 3 hops (all seeds [DISJOINT])");
  }

  if (disjointSet.size > 0) {
    lines.push(`[DISJOINT] No static graph link within 3 hops for: ${[...disjointSet].join(", ")}`);
  }

  if (islandBlocks.length > 0) {
    lines.push("", "Edit-Ready Islands:", ...islandBlocks);
  }

  return {
    ok: validSeeds.length > 0,
    queries: cleanQueries,
    seeds: resolvedList,
    directLinks,
    bridges,
    disjointSeeds: [...disjointSet],
    seen,
    text: lines.join("\n"),
    complete: true,
    elapsedMs: Math.round(performance.now() - started),
  };
}

// ---------------------------------------------------------------------------
// 3. Plain-English Concept -> Connected Cluster Pinning
// ---------------------------------------------------------------------------

export interface ConceptClusterNode {
  nodeId: string;
  path: string;
  canonicalPath?: string;
  hash?: string;
  kind: string;
  name: string;
  qualifiedName: string;
  signature: string;
  startLine: number;
  endLine: number;
  pool: string;
  bm25: number;
  cosine?: number | null;
  score: number;
}

export interface ConceptClusterGroup {
  score: number;
  internalEdges: number;
  links: Array<{ from: string; to: string; edge: string }>;
  nodes: ConceptClusterNode[];
}

export interface ConceptClusterResult {
  ok: boolean;
  ready: boolean;
  query: string;
  usedSemantic: boolean;
  lowConfidence: boolean;
  margin: number;
  pinnedHighConfidence: boolean;
  maxCosine: number;
  candidateCount: number;
  clusters: ConceptClusterGroup[];
  seen: SeenAuthorityRecord[];
  text: string;
  complete: boolean;
  elapsedMs: number;
}

export async function buildConceptClusterReport(params: {
  query: string;
  cwd: string;
  scope?: string;
  limit?: number;
  sessionId?: string;
  branchEntries?: readonly any[];
  signal?: AbortSignal;
}): Promise<ConceptClusterResult> {
  const started = performance.now();
  const projectRoot = detectProjectRoot(params.cwd).root;
  const canonRoot = (() => { try { return canonicalExistingPath(projectRoot); } catch { return resolve(projectRoot); } })();
  const ledger = getSessionSeenLedger(params.sessionId);
  if (params.branchEntries) ledger.syncBranchCompressMarker(params.branchEntries);

  let native = await graphQueryWithPiNav<Record<string, any>>({
    root: canonRoot,
    op: "concept_cluster",
    query: params.query,
    ...(params.scope ? { scope: params.scope } : {}),
    limit: Math.max(2, Math.min(5, params.limit ?? 4)),
    timeoutMs: 4_000,
    signal: params.signal,
  }).catch(() => undefined);

  if (!native || native.ready === false) {
    const warmed = await ensureGraphWarmForQuery(canonRoot, params.signal);
    if (warmed) {
      native = await graphQueryWithPiNav<Record<string, any>>({
        root: canonRoot,
        op: "concept_cluster",
        query: params.query,
        ...(params.scope ? { scope: params.scope } : {}),
        limit: Math.max(2, Math.min(5, params.limit ?? 4)),
        timeoutMs: 4_000,
        signal: params.signal,
      }).catch(() => undefined);
    }
  }

  if (!native || native.ready === false) {
    return {
      ok: false,
      ready: false,
      query: params.query,
      usedSemantic: false,
      lowConfidence: true,
      margin: 0,
      pinnedHighConfidence: false,
      maxCosine: 0,
      candidateCount: 0,
      clusters: [],
      seen: [],
      text: `[refs: "${params.query}" | concept-cluster · graph cold]`,
      complete: false,
      elapsedMs: Math.round(performance.now() - started),
    };
  }

  const toDisp = (repoRel: string): string => {
    const abs = resolve(canonRoot, repoRel);
    return displayPath(params.cwd, abs) || repoRel;
  };

  const usedSemantic = Boolean(native.usedSemantic);
  const lowConfidence = Boolean(native.lowConfidence);
  const maxCosine = Number(native.maxCosine ?? 0);
  const candidateCount = Number(native.candidateCount ?? 0);
  const rawClusters: any[] = Array.isArray(native.clusters) ? native.clusters : [];
  const margin = typeof native.margin === "number" && Number.isFinite(native.margin)
    ? Number(native.margin)
    : (rawClusters.length === 1 ? 1.0 : 0.0);

  const clusters: ConceptClusterGroup[] = rawClusters.map(cl => ({
    score: Number(cl.score ?? 0),
    internalEdges: Number(cl.internalEdges ?? 0),
    links: Array.isArray(cl.links) ? cl.links : [],
    nodes: (Array.isArray(cl.nodes) ? cl.nodes : []).map((n: any) => {
      const repoRel = String(n.path ?? "");
      const abs = resolve(canonRoot, repoRel);
      const canon = (() => { try { return existsSync(abs) ? canonicalExistingPath(abs) : undefined; } catch { return undefined; } })();
      return {
        nodeId: String(n.nodeId ?? ""),
        path: toDisp(repoRel),
        ...(canon ? { canonicalPath: canon } : {}),
        kind: String(n.kind ?? "symbol"),
        name: String(n.name ?? ""),
        qualifiedName: String(n.qualifiedName ?? n.name ?? ""),
        signature: String(n.signature ?? ""),
        startLine: Math.max(1, Number(n.startLine ?? 1)),
        endLine: Math.max(1, Number(n.endLine ?? n.startLine ?? 1)),
        pool: String(n.pool ?? "A"),
        bm25: Number(n.bm25 ?? 0),
        cosine: typeof n.cosine === "number" ? n.cosine : null,
        score: Number(n.score ?? 0),
      };
    }),
  }));

  const pinnedHighConfidence = !lowConfidence
    && clusters.length === 1
    && margin >= 0.15
    && clusters[0]!.nodes.length > 0;

  // Render contiguous edit-ready `[path#HASH]` islands (seeded in SnapshotStore with exact seenLines):
  // When pinned with high confidence (`margin >= 0.15`), prioritize top 2-3 connected symbols with rich spans
  // so a single plain-English `refs(NL)` lands edit-ready in 1 call!
  const hitsByFile = new Map<string, { display: string; hits: TraceHit[] }>();
  if (pinnedHighConfidence) {
    const primary = clusters[0]!;
    const linkedNames = new Set<string>();
    for (const l of primary.links) {
      if (l.from) linkedNames.add(String(l.from));
      if (l.to) linkedNames.add(String(l.to));
    }
    const rankedNodes = [...primary.nodes].sort((a, b) => {
      const aLinked = (linkedNames.has(a.qualifiedName) || linkedNames.has(a.name)) ? 1 : 0;
      const bLinked = (linkedNames.has(b.qualifiedName) || linkedNames.has(b.name)) ? 1 : 0;
      return bLinked - aLinked || b.score - a.score;
    });
    const topNodes = rankedNodes.slice(0, 3);
    for (let idx = 0; idx < topNodes.length; idx++) {
      const node = topNodes[idx]!;
      if (!node.canonicalPath) continue;
      let entry = hitsByFile.get(node.canonicalPath);
      if (!entry) {
        entry = { display: node.path, hits: [] };
        hitsByFile.set(node.canonicalPath, entry);
      }
      const span = Math.max(0, node.endLine - node.startLine);
      entry.hits.push({
        line: node.startLine,
        tags: [idx === 0 ? "ENTRY" : "CALLER"],
        contextBefore: 1,
        contextAfter: Math.min(24, Math.max(6, span)),
        priority: idx === 0 ? 5 : 4,
      });
    }
  } else if (!lowConfidence) {
    for (let ci = 0; ci < clusters.length; ci++) {
      for (const node of clusters[ci]!.nodes.slice(0, 3)) {
        if (!node.canonicalPath) continue;
        let entry = hitsByFile.get(node.canonicalPath);
        if (!entry) {
          entry = { display: node.path, hits: [] };
          hitsByFile.set(node.canonicalPath, entry);
        }
        entry.hits.push({
          line: node.startLine,
          tags: [ci === 0 ? "ENTRY" : "CLUE"],
          contextBefore: 1,
          contextAfter: Math.min(10, Math.max(3, node.endLine - node.startLine)),
          priority: ci === 0 ? 5 : 3,
        });
      }
    }
  }

  const seen: SeenAuthorityRecord[] = [];
  const islandBlocks: string[] = [];
  const hashByCanon = new Map<string, string>();
  for (const [canon, info] of hitsByFile.entries()) {
    const fileMeta = readNormalizedSmallFile(canon);
    if (!fileMeta) continue;
    hashByCanon.set(canon, fileMeta.tag);
    const rendered = await renderContiguousIslands({
      canonicalPath: fileMeta.canonicalPath,
      display: info.display,
      normalized: fileMeta.normalized,
      lines: fileMeta.lines,
      digest: fileMeta.digest,
      tag: fileMeta.tag,
      hits: info.hits,
      ledger,
      seen,
      maxIslands: 4,
      maxTotalLines: pinnedHighConfidence ? 48 : 36,
      signal: params.signal,
    });
    if (rendered.text) islandBlocks.push(rendered.text);
  }
  for (const cl of clusters) {
    for (const n of cl.nodes) {
      if (n.canonicalPath && hashByCanon.has(n.canonicalPath)) {
        n.hash = hashByCanon.get(n.canonicalPath);
      }
    }
  }

  const modeLabel = usedSemantic ? "potion-code-16M-v2 + BM25F + graph" : "BM25F + graph";
  const confBadge = lowConfidence ? " [low-confidence]" : "";
  const lines: string[] = [
    `[refs: "${params.query}" | concept-cluster · ${modeLabel} · ${candidateCount} candidates${confBadge}]`,
  ];

  if (clusters.length === 0) {
    lines.push("No connected concept cluster matched this query.");
  } else {
    clusters.forEach((cl, idx) => {
      const title = clusters.length > 1
        ? (idx === 0 ? "Cluster 1 (primary" : "Cluster 2 (runner-up, margin <0.15")
        : "Pinned Cluster (";
      const header = clusters.length > 1
        ? `${title} · ${cl.nodes.length} nodes · ${cl.internalEdges} mutual edge${cl.internalEdges === 1 ? "" : "s"}):`
        : `${title}${cl.nodes.length} nodes · ${cl.internalEdges} mutual edge${cl.internalEdges === 1 ? "" : "s"}):`;
      lines.push(header);
      for (const n of cl.nodes) {
        const hashTag = n.hash ? ` [#${n.hash}]` : "";
        const cosTag = typeof n.cosine === "number" ? ` cos=${n.cosine.toFixed(2)}` : "";
        lines.push(`  - ${n.path}:${n.startLine}..${n.endLine}${hashTag} ${n.kind} ${n.qualifiedName} (pool=${n.pool}${cosTag})`);
      }
      if (cl.links.length > 0) {
        lines.push(`  Edges: ${cl.links.slice(0, 4).map(l => `${l.from} ↔ ${l.to} (${l.edge})`).join(" · ")}`);
      }
    });
  }

  if (islandBlocks.length > 0) {
    lines.push("", "Edit-Ready Islands:", ...islandBlocks);
  }

  return {
    ok: clusters.length > 0,
    ready: true,
    query: params.query,
    usedSemantic,
    lowConfidence,
    margin,
    pinnedHighConfidence,
    maxCosine,
    candidateCount,
    clusters,
    seen,
    text: lines.join("\n"),
    complete: true,
    elapsedMs: Math.round(performance.now() - started),
  };
}
