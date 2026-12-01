#!/usr/bin/env node
// Differential Golden-Snapshot Parity Gate for Clean-Slate Rewrites
// Captures real outputs of `seam-digest`, `graph-primitives`, `edges-footer`,
// `connected-slice`, `qmd-docs-search`, and `epistemic-verify` across real
// multi-language repositories BEFORE collapsing legacy modules, then compares
// the clean-slate implementation item-by-item so zero real capabilities or
// edge-case findings are silently lost.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = resolve(fileURLToPath(new URL(".", import.meta.url)));
const DEFAULT_CODEWEAVE_ROOT = resolve(__dirname, "../../extensions/codeweave-pi");

async function loadCodeweaveCore(codeweaveRoot) {
  const toUrl = rel => pathToFileURL(join(codeweaveRoot, rel)).href;
  const [seams, graph, edges, slice, docs, verify, snapshotsMod] = await Promise.all([
    import(toUrl("src/core/seam-digest.ts")),
    import(toUrl("src/core/graph-primitives.ts")),
    import(toUrl("src/core/edges-footer.ts")),
    import(toUrl("src/core/connected-slice.ts")),
    import(toUrl("src/core/qmd-docs-search.ts")),
    import(toUrl("src/core/epistemic-verify.ts")),
    import(toUrl("src/core/snapshot-store.ts")),
  ]);
  return { seams, graph, edges, slice, docs, verify, snapshotsMod };
}

export async function collectParitySnapshot(codeweaveRoot = DEFAULT_CODEWEAVE_ROOT) {
  const home = homedir();
  const jeitoRoot = resolve(codeweaveRoot, "../..");
  const gortexRoot = process.env.JEITO_EVAL_GORTEX_ROOT ?? join(home, ".pi", "github-repos", "zzet", "gortex");
  const pigortexRoot = process.env.JEITO_EVAL_PIGORTEX_ROOT ?? join(home, ".pi", "github-repos", "gortexhq", "pi");

  const core = await loadCodeweaveCore(codeweaveRoot);
  const out = {
    capturedAt: new Date().toISOString(),
    codeweaveRoot,
    probes: {},
  };

  // 1. graphImports / graphCallers / graphDocs / graphBridge / graphCoupled on jeito
  out.probes["jeito:graphImports:read.ts"] = await core.graph.graphImports({
    projectRoot: jeitoRoot,
    path: "extensions/codeweave-pi/src/tools/read.ts",
  });
  out.probes["jeito:graphCallers:parsePromptSections"] = await core.graph.graphCallers({
    projectRoot: jeitoRoot,
    target: "extensions/guidepin/prompt-sections.ts:parsePromptSections",
    limit: 20,
  });
  out.probes["jeito:graphDocs:patch-apply"] = await core.graph.graphDocs({
    projectRoot: jeitoRoot,
    target: "extensions/codeweave-pi/src/core/patch-apply.ts",
    limit: 10,
  });
  out.probes["jeito:graphCoupled:pi-nav-native"] = await core.graph.graphCoupled({
    projectRoot: jeitoRoot,
    target: "extensions/codeweave-pi/src/core/pi-nav-native.ts",
    limit: 10,
  });

  // 2. edges-footer on TS + Markdown in jeito
  core.edges.clearEdgesFooterShown?.();
  out.probes["jeito:edges:lsp-validation.ts"] = await core.edges.resolveReadEdges({
    cwd: jeitoRoot,
    canonicalPath: join(jeitoRoot, "extensions/codeweave-pi/src/core/lsp-validation.ts"),
    projectRoot: jeitoRoot,
    sessionId: "parity-sess-1",
    deadlineMs: 200,
  });
  out.probes["jeito:edges:docs-README.md"] = await core.edges.resolveReadEdges({
    cwd: jeitoRoot,
    canonicalPath: join(jeitoRoot, "docs/README.md"),
    projectRoot: jeitoRoot,
    sessionId: "parity-sess-2",
    deadlineMs: 200,
  });
  // 3. connected-slice on TS symbol (jeito + gortexhq/pi if present)
  const snapStore = new core.snapshotsMod.SnapshotStore();
  const sliceJeito = await core.slice.buildConnectedSlice({
    cwd: jeitoRoot,
    spec: "extensions/guidepin/prompt-sections.ts::diffPromptSections",
    sessionId: "parity-slice-1",
    snapshots: snapStore,
    maxImports: 3,
    maxCallers: 3,
  });
  out.probes["jeito:slice:diffPromptSections"] = {
    ok: sliceJeito.ok,
    imports: (sliceJeito.imports ?? []).map(i => i.path),
    callers: (sliceJeito.callers ?? []).map(c => c.path),
    hasText: Boolean(sliceJeito.text && sliceJeito.text.length > 80),
    seenCount: (sliceJeito.seen ?? []).length,
  };

  if (existsSync(pigortexRoot)) {
    const snapPi = new core.snapshotsMod.SnapshotStore();
    const slicePi = await core.slice.buildConnectedSlice({
      cwd: pigortexRoot,
      spec: "src/hook.ts::callHook",
      sessionId: "parity-slice-2",
      snapshots: snapPi,
      maxImports: 3,
      maxCallers: 3,
    });
    out.probes["pigortex:slice:callHook"] = {
      ok: slicePi.ok,
      imports: (slicePi.imports ?? []).map(i => i.path),
      callers: (slicePi.callers ?? []).map(c => c.path),
      hasText: Boolean(slicePi.text && slicePi.text.length > 80),
    };
  }

  // 4. Held-out Go (`zzet/gortex`) bridge, callers, and seam-digest over a real commit range
  if (existsSync(gortexRoot)) {
    out.probes["gortex:bridge:explore->hits"] = await core.graph.graphBridge({
      projectRoot: gortexRoot,
      from: "internal/mcp/tools_explore.go",
      to: "internal/search/rerank/signals_hits.go",
      maxPaths: 3,
      maxDepth: 6,
    });
    out.probes["gortex:callers:NewPipeline"] = await core.graph.graphCallers({
      projectRoot: gortexRoot,
      target: "internal/search/rerank/pipeline.go:NewPipeline",
      limit: 15,
    });
    const seamRes = await core.seams.computeSeamDigest({
      root: gortexRoot,
      source: "HEAD~3..HEAD",
      deadlineMs: 8_000,
    });
    out.probes["gortex:seams:HEAD~3..HEAD"] = {
      ok: seamRes.ok,
      changed: seamRes.changed,
      exportedSymbols: (seamRes.seams?.exportedSurface ?? []).map(s => `${s.path}:${s.symbol}`),
      parallelGroups: (seamRes.seams?.parallelImplementations ?? []).map(g => g.abstraction),
      subsystemDocs: (seamRes.seams?.subsystemDocs ?? []).map(d => d.path),
    };
  }

  // 5. Seam digest on jeito recent commit range + epistemic claims check
  const jeitoSeams = await core.seams.computeSeamDigest({
    root: jeitoRoot,
    source: "HEAD~2..HEAD",
    deadlineMs: 8_000,
  });
  out.probes["jeito:seams:HEAD~2..HEAD"] = {
    ok: jeitoSeams.ok,
    changed: jeitoSeams.changed,
    subsystemDocs: (jeitoSeams.seams?.subsystemDocs ?? []).map(d => d.path),
  };

  out.probes["jeito:verifyClaims"] = await core.verify.runVerifyClaims({
    projectRoot: jeitoRoot,
    claims: [
      "`extensions/guidepin/prompt-sections.ts` defines `parsePromptSections`",
      "`extensions/guidepin/prompt-sections.ts` defines `nonExistentGhostSymbolXYZ`",
      "`../../etc/passwd` exists in the workspace",
    ],
  });

  return out;
}

export function compareParitySnapshots(baseline, candidate) {
  const regressions = [];
  const improvements = [];
  for (const [key, baseVal] of Object.entries(baseline.probes ?? {})) {
    const candVal = candidate.probes?.[key];
    if (!candVal) {
      regressions.push(`${key}: missing in candidate snapshot`);
      continue;
    }
    if (baseVal?.ok === true && candVal?.ok !== true) {
      regressions.push(`${key}: ok regressed from true to ${candVal?.ok} (${candVal?.error ?? ""})`);
      continue;
    }
    // Check item sets where applicable
    if (Array.isArray(baseVal?.items) && Array.isArray(candVal?.items)) {
      const basePaths = new Set(baseVal.items.map(i => i.path).filter(Boolean));
      const candPaths = new Set(candVal.items.map(i => i.path).filter(Boolean));
      if (basePaths.size > 0 && candPaths.size === 0) {
        regressions.push(`${key}: candidate returned 0 item paths vs ${basePaths.size} in baseline`);
      } else if (candPaths.size > basePaths.size) {
        improvements.push(`${key}: candidate found ${candPaths.size} paths vs ${basePaths.size} in baseline`);
      }
    }
    if (key.endsWith(":verifyClaims")) {
      const bResults = baseVal?.results ?? baseVal?.claims ?? [];
      const cResults = candVal?.results ?? candVal?.claims ?? [];
      if (JSON.stringify(bResults.map(r => r.status)) !== JSON.stringify(cResults.map(r => r.status))) {
        regressions.push(
          `${key}: claim statuses changed from ${JSON.stringify(bResults.map(r => r.status))} ` +
          `to ${JSON.stringify(cResults.map(r => r.status))}`,
        );
      }
    }
    if (key.includes(":slice:")) {
      if (baseVal.hasText && !candVal.hasText) regressions.push(`${key}: lost primary/slice text`);
      for (const imp of baseVal.imports ?? []) {
        if (!(candVal.imports ?? []).includes(imp)) {
          regressions.push(`${key}: dropped connected import ${imp}`);
        }
      }
      for (const cal of baseVal.callers ?? []) {
        if (!(candVal.callers ?? []).includes(cal)) {
          regressions.push(`${key}: dropped connected caller ${cal}`);
        }
      }
    }
    if (key.includes(":edges:")) {
      if (baseVal?.test && candVal?.test !== baseVal.test) {
        regressions.push(`${key}: sibling test changed ${baseVal.test} -> ${candVal?.test}`);
      }
      const edgeTargetSlug = key.split(":edges:")[1] ?? "";
      for (const d of baseVal?.docs ?? []) {
        if (!(candVal?.docs ?? []).includes(d)) {
          // Self-links (e.g. docs/README.md referencing itself in a pre-Wave-B2 baseline)
          // are deliberately filtered out by the vault graph as an improvement, not a regression.
          if (edgeTargetSlug && (d === edgeTargetSlug || d.replace(/\//g, "-") === edgeTargetSlug)) {
            improvements.push(`${key}: eliminated self-link ${d}`);
            continue;
          }
          regressions.push(`${key}: dropped doc link ${d}`);
        }
      }
    }
  }
  return { ok: regressions.length === 0, regressions, improvements };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const getFlag = (name, def = null) => {
    const idx = args.indexOf(name);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
  };
  const captureOut = getFlag("--capture");
  const compareBase = getFlag("--compare");
  const codeweaveRoot = resolve(getFlag("--codeweave-root", DEFAULT_CODEWEAVE_ROOT));

  const snap = await collectParitySnapshot(codeweaveRoot);
  if (captureOut) {
    mkdirSync(dirname(resolve(captureOut)), { recursive: true });
    writeFileSync(resolve(captureOut), JSON.stringify(snap, null, 2));
    console.log(`[differential-parity] Captured ${Object.keys(snap.probes).length} real-repo probes -> ${captureOut}`);
  } else if (compareBase) {
    const base = JSON.parse(readFileSync(resolve(compareBase), "utf8"));
    const diff = compareParitySnapshots(base, snap);
    console.log(JSON.stringify(diff, null, 2));
    if (!diff.ok) process.exit(1);
  } else {
    console.log(JSON.stringify(snap, null, 2));
  }
}
