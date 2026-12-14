import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { detectPostAwaitUnguardedSinks } from "../src/core/contested-boundaries.ts";
import { registerDiffTool } from "../src/tools/diff.ts";
import { registerRefsTool } from "../src/tools/refs.ts";

function mountCodeweaveTools() {
  const tools = new Map();
  const pi = {
    registerTool(def) { tools.set(def.name, def); },
    registerCommand() {},
    registerShortcut() {},
    on() {},
    appendEntry() {},
  };
  registerRefsTool(pi);
  registerDiffTool(pi);
  return tools;
}

test("1. Zero-knowledge behavioral refs() queries on jeito itself resolve real causal owners (fixing all 3 Astra live failures) and return plain-JSON candidates with executable next read selectors", async () => {
  const tools = mountCodeweaveTools();
  const refsTool = tools.get("refs");
  const repoRoot = join(import.meta.dirname, "..", "..", "..");
  const ctx = { cwd: repoRoot, toolCallId: "r-zk" };

  // Query A: previously returned `invalidToolCallResult`
  const q1 = await refsTool.execute("r-1", { target: "How do reminders get added after a tool call?", cwd: repoRoot }, undefined, undefined, ctx);
  assert.equal(Boolean(q1.isError), false, q1.content[0].text);
  const a1Path = q1.structuredContent?.trace?.anchor?.path ?? "";
  assert.ok(!a1Path.includes("tool-call-contract"), `Must not return invalidToolCallResult: got ${a1Path}\n${q1.content[0].text}`);
  assert.ok(
    a1Path.includes("guidepin") || (q1.structuredContent?.candidates ?? []).some((c) => c.path.includes("guidepin")),
    `Expected guidepin reminder owner in primary or top candidates, got: ${JSON.stringify(q1.structuredContent?.candidates)}`,
  );
  assert.equal(q1.structuredContent?.candidates?.[0]?.next?.tool, "read");
  assert.match(q1.structuredContent?.candidates?.[0]?.next?.args?.path ?? "", /:\d+\.\.\d+$/);

  // Query B: previously returned `recoverMissingReadPathWithRepoFuzzy`
  const q2 = await refsTool.execute("r-2", { target: "What happens to user intent when another agent starts work?", cwd: repoRoot }, undefined, undefined, ctx);
  const a2Path = q2.structuredContent?.trace?.anchor?.path ?? "";
  assert.ok(!a2Path.includes("read.ts"), `Must not return recoverMissingReadPathWithRepoFuzzy: got ${a2Path}`);
  assert.ok(
    /council|guidepin|rehydrate|shell\/index|human-why-arcs/i.test(a2Path)
      || (q2.structuredContent?.candidates ?? []).some((c) => /council|guidepin|rehydrate|shell\/index|human-why-arcs/i.test(c.path)),
    `Expected intent spine owner, got ${a2Path} / ${JSON.stringify(q2.structuredContent?.candidates)}`,
  );

  // Query C: previously returned `BehavioralTestComparison`
  const q3 = await refsTool.execute("r-3", { target: "How does the harness know a test is still failing after a rerun?", cwd: repoRoot }, undefined, undefined, ctx);
  const a3Path = q3.structuredContent?.trace?.anchor?.path ?? "";
  assert.ok(
    a3Path.includes("completion-claim-gate")
      || (q3.structuredContent?.candidates ?? []).some((c) => c.path.includes("completion-claim-gate")),
    `Expected completion-claim-gate test failure tracker, got ${a3Path}`,
  );
});

test("2. refs() on a >=250L stateful monolith exposes Intra-Module Ownership & Lifetime Islands separating CLEAN LEAF clusters from cross-cutting Bridge States", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-monolith-refs-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir });

    const fillerLines = Array.from({ length: 190 }, (_, i) => `  const layoutMetric_${i} = ${i};`).join("\n");
    const monolithSrc = `
import React, { useState, useRef, useEffect, useCallback, useMemo } from "react";

export function DetailView({ tripId }: { tripId: string }) {
  // Cross-cutting bridge state used across 5+ handlers
  const [activeWorkspace, setActiveWorkspace] = useState("itinerary");

  // Clean unshared leaf island: Pin Hover Preview with timer ref
  const [hoveredPinId, setHoveredPinId] = useState<string | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  // Second independent leaf island: Export Modal
  const [exportFormat, setExportFormat] = useState<"pdf" | "md">("md");
  const [includeNotes, setIncludeNotes] = useState(true);

  const openPinPreview = useCallback((pinId: string) => {
    hoverTimerRef.current = window.setTimeout(() => {
      setHoveredPinId(pinId);
    }, 100);
  }, []);

  const clearPinPreview = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    setHoveredPinId(null);
  }, []);

  const buildExportPayload = useMemo(() => {
    return { format: exportFormat, notes: includeNotes };
  }, [exportFormat, includeNotes]);

  const toggleExportNotes = useCallback(() => {
    setIncludeNotes((v) => !v);
  }, []);

  const switchToMap = useCallback(() => setActiveWorkspace("map"), []);
  const switchToWriter = useCallback(() => setActiveWorkspace("writer"), []);
  const switchToBudget = useCallback(() => setActiveWorkspace("budget"), []);
  const switchToVault = useCallback(() => setActiveWorkspace("vault"), []);
  useEffect(() => {
    document.title = activeWorkspace;
  }, [activeWorkspace]);

${fillerLines}
  return <div>{activeWorkspace}{hoveredPinId}{buildExportPayload.format}{layoutMetric_0}</div>;
}
`;
    writeFileSync(join(dir, "src", "DetailView.tsx"), monolithSrc, "utf8");

    const tools = mountCodeweaveTools();
    const refsTool = tools.get("refs");
    const res = await refsTool.execute("r-mono", { target: "src/DetailView.tsx::DetailView", cwd: dir }, undefined, undefined, { cwd: dir, toolCallId: "r-mono" });
    assert.equal(Boolean(res.isError), false, res.content[0].text);
    const ownership = res.structuredContent?.ownership;
    assert.ok(ownership, `Expected ownership report on >=250L monolith:\n${res.content[0].text}`);
    assert.ok(ownership.bridgeStates.some((b) => b.name === "activeWorkspace"), JSON.stringify(ownership.bridgeStates));
    assert.ok(
      ownership.islands.some((isl) => isl.unsharedLeaf && isl.states.includes("hoveredPinId") && isl.hasLifetimeSurvivalHazard),
      `Expected hoveredPinId clean leaf island with lifetime timer/ref signal: ${JSON.stringify(ownership.islands)}`,
    );
    assert.ok(
      ownership.islands.some((isl) => isl.unsharedLeaf && isl.states.includes("exportFormat") && isl.states.includes("includeNotes")),
      `Expected exportFormat+includeNotes coupled leaf island: ${JSON.stringify(ownership.islands)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. diff({ view: 'seams' }) surfaces tramp-data forwarding WITH parent dock counterevidence (WT-6D L106), polyglot post-await unguarded sinks (W5), competing state authority (WT-6B), and cross-feature barrel cones", async () => {
  // 3a. Direct polyglot post-await unguarded sink checks (Python + Rust + guarded TS negative control)
  const pyFindings = detectPostAwaitUnguardedSinks(
    "app/sync_worker.py",
    [
      "async def sync_trip(self, trip_id):",
      "    data = await self.http.get(trip_id)",
      "    self.active_trip_cache = data",
    ].join("\n"),
  );
  assert.equal(pyFindings.length, 1);
  assert.equal(pyFindings[0].language, "py");

  const rsFindings = detectPostAwaitUnguardedSinks(
    "src/session.rs",
    [
      "pub async fn refresh_account(client: &Client, state: &Mutex<State>) {",
      "    let tok = client.fetch_token().await;",
      "    let mut guard = state.lock();",
      "}",
    ].join("\n"),
  );
  assert.equal(rsFindings.length, 1);
  assert.equal(rsFindings[0].language, "rs");

  const guardedTs = detectPostAwaitUnguardedSinks(
    "src/safeSync.ts",
    [
      "export async function updateExcursion(ctx: { epoch: number; signal: AbortSignal }) {",
      "  await apiClient.post('/leg-1');",
      "  if (ctx.signal.aborted || ctx.epoch !== getCurrentEpoch()) return;",
      "  await apiClient.post('/leg-2');",
      "}",
    ].join("\n"),
  );
  assert.equal(guardedTs.length, 0, "Guarded post-await continuation must emit 0 false positives");

  // 3b. Full git repo diff({ view: "seams" }) integration test
  const dir = mkdtempSync(join(tmpdir(), "jeito-v6-seams-"));
  try {
    mkdirSync(join(dir, "src", "features", "trip-detail"), { recursive: true });
    mkdirSync(join(dir, "src", "features", "auth"), { recursive: true });
    writeFileSync(join(dir, "src", "init.ts"), "export const V = 1;\n");
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });

    // WT-6D WorkspaceLayout forwarding 7/8 props untouched WHILE parent useTripWorkspace ALSO reads placeDetailsState.renderPoiDetailPanel!
    writeFileSync(
      join(dir, "src", "features", "trip-detail", "WorkspaceLayout.tsx"),
      `
export function WorkspaceLayout({
  activeTab,
  placeDetailsState,
  mapFilterState,
  itineraryState,
  budgetState,
  vaultState,
  companionState,
  assistantState,
}: any) {
  const isMap = activeTab === "map";
  return (
    <section data-map={isMap}>
      <TripMapPane
        placeDetailsState={placeDetailsState}
        mapFilterState={mapFilterState}
        itineraryState={itineraryState}
        budgetState={budgetState}
      />
      <SideRails
        vaultState={vaultState}
        companionState={companionState}
        assistantState={assistantState}
      />
    </section>
  );
}
`,
    );

    writeFileSync(
      join(dir, "src", "features", "trip-detail", "useTripWorkspace.tsx"),
      `
import { WorkspaceLayout } from "./WorkspaceLayout";

export function TripWorkspaceScreen(props: any) {
  const { placeDetailsState } = props;
  const dock = placeDetailsState.renderPoiDetailPanel();
  return (
    <div>
      {dock}
      <WorkspaceLayout {...props} placeDetailsState={placeDetailsState} />
    </div>
  );
}
`,
    );

    // W5 Timeline post-await unguarded second leg dispatch + WT-6B competing state authority + cross-feature barrel
    writeFileSync(
      join(dir, "src", "features", "trip-detail", "useNotebookCatalog.ts"),
      `
import { useState } from "react";
import { saveNotebook } from "@/sync/export-writer";

export function useNotebookCatalog() {
  const [a, setA] = useState(0);
  const [b, setB] = useState(0);
  const [c, setC] = useState(0);
  const [d, setD] = useState(0);
  const [e, setE] = useState(0);
  const [f, setF] = useState(0);
  const ctrl = new AbortController();

  async function changeTransport() {
    await fetch("/api/leg-1", { signal: ctrl.signal });
    await fetch("/api/leg-2");
    setA(1);
  }
  return { a, b, c, d, e, f, changeTransport, saveNotebook };
}
`,
    );

    writeFileSync(
      join(dir, "src", "features", "auth", "index.ts"),
      `export * from "../trip-detail/WorkspaceLayout";\n`,
    );

    const tools = mountCodeweaveTools();
    const diffTool = tools.get("diff");
    const seamRes = await diffTool.execute("d-seams", { cwd: dir, view: "seams" }, undefined, undefined, { cwd: dir, toolCallId: "d-seams" });
    assert.equal(Boolean(seamRes.isError), false, seamRes.content[0].text);
    const alerts = seamRes.structuredContent?.seams?.alerts ?? [];
    const cb = seamRes.structuredContent?.seams?.contestedBoundaries;
    assert.ok(cb, `Expected contestedBoundaries in seams:\n${seamRes.content[0].text}`);

    const trampAlert = alerts.find((a) => a.kind === "tramp-data-forwarding");
    assert.ok(trampAlert, `Expected tramp-data-forwarding alert in ${JSON.stringify(alerts)}`);
    assert.match(
      trampAlert.message,
      /counterevidence:.*useTripWorkspace\.tsx.*placeDetailsState\.renderPoiDetailPanel/,
      `Expected parent dock counterevidence in tramp-data alert: ${trampAlert.message}`,
    );

    assert.ok(alerts.some((a) => a.kind === "post-await-unguarded-sink"), `Expected post-await-unguarded-sink in ${JSON.stringify(alerts)}`);
    assert.ok(alerts.some((a) => a.kind === "competing-state-authority"), `Expected competing-state-authority in ${JSON.stringify(alerts)}`);
    assert.ok(alerts.some((a) => a.kind === "entrypoint-cone-growth"), `Expected entrypoint-cone-growth in ${JSON.stringify(alerts)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
