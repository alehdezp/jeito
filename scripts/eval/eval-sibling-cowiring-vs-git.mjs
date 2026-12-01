#!/usr/bin/env node
// Stage-3 Experiment 6 Evaluator:
//   Arm A (`Idea-1A`): Live Sibling Co-Wiring Footprint (non-test files at HEAD referencing >=2 other siblings)
//   Arm B (`Idea-1B`): Git Precedent Replay (files co-changed in `git log` introduction commits of other siblings)
// Evaluated strictly Leave-One-Out across 10 real sibling implementations:
//   - Dev `flipt` (6): SQL stores (postgres, mysql, sqlite) + Auth methods (oidc, github, kubernetes)
//   - Held-Out `zzet/gortex` (4): Rerank signals (HITSSignal, PathPenaltySignal) + MCP tools (pagerank, doc_staleness)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

const FLIPT_WORK = process.env.JEITO_EVAL_FLIPT_ROOT ?? "/private/tmp/v511-craft-ofrep/work";
const GORTEX_WORK = process.env.JEITO_EVAL_GORTEX_ROOT ?? join(homedir(), ".pi", "github-repos", "zzet", "gortex");
const FLIPT_FULL_GIT = "/tmp/exp06-git-history/flipt.git";
const GORTEX_FULL_GIT = "/tmp/exp06-git-history/gortex.git";

const EXCLUDE_PATH_RE =
  /(?:^|\/)(?:\.git|node_modules|vendor|testdata|testing|fixtures|dist|build|ui\/build|migrations)\/|(?:\.pb\.go|\.pb\.gw\.go|_test\.go|\.test\.ts|\.spec\.ts|go\.mod|go\.sum|package-lock\.json|yarn\.lock|CHANGELOG\.md|mock_[^/]+\.go)$/i;

const SOURCE_OR_DOC_EXT_RE = /\.(?:go|ts|tsx|js|mjs|cue|proto|yml|yaml|json|md)$/i;

function walkRepoFiles(root) {
  const out = [];
  function rec(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === "vendor") continue;
      const full = join(dir, ent.name);
      const rel = relative(root, full);
      if (EXCLUDE_PATH_RE.test(rel)) continue;
      if (ent.isDirectory()) rec(full);
      else if (SOURCE_OR_DOC_EXT_RE.test(ent.name)) {
        try {
          if (statSync(full).size <= 512 * 1024) out.push(rel);
        } catch {
          // ignore
        }
      }
    }
  }
  rec(root);
  return out.sort();
}

function loadRepoIndex(root) {
  const files = walkRepoFiles(root);
  const contentByPath = new Map();
  for (const rel of files) {
    try {
      contentByPath.set(rel, readFileSync(join(root, rel), "utf8"));
    } catch {
      // ignore
    }
  }
  return { root, files, contentByPath };
}

function isOwnedByAnySibling(relPath, siblings) {
  return siblings.some(s => s.ownPrefixes.some(p => relPath === p || relPath.startsWith(p)));
}

function findReferencingFiles(repoIndex, sibling, allSiblings) {
  const hits = new Set();
  for (const rel of repoIndex.files) {
    if (isOwnedByAnySibling(rel, allSiblings)) continue;
    const text = repoIndex.contentByPath.get(rel) ?? "";
    if (sibling.matchRe.test(text)) {
      hits.add(rel);
    }
  }
  return hits;
}

function getGitCommitCount(gitDirOrWorktree, isBare = false) {
  try {
    const args = isBare
      ? ["--git-dir", gitDirOrWorktree, "rev-list", "--count", "HEAD"]
      : ["-C", gitDirOrWorktree, "rev-list", "--count", "HEAD"];
    return Number(execFileSync("git", args, { encoding: "utf8" }).trim());
  } catch {
    return 0;
  }
}

/**
 * Find the earliest commit introducing `primaryFile` (`--diff-filter=A --follow`)
 * and return all non-test, non-excluded co-changed files in that commit.
 */
function getGitIntroCommitFiles(gitDir, primaryFile, allSiblings, isBare = true) {
  const baseArgs = isBare ? ["--git-dir", gitDir] : ["-C", gitDir];
  try {
    const logOut = execFileSync(
      "git",
      [...baseArgs, "log", "--diff-filter=A", "--follow", "--format=%H %ct %s", "--", primaryFile],
      { encoding: "utf8" },
    ).trim();
    if (!logOut) return { commit: null, timestamp: 0, subject: null, rawFiles: [], filteredFiles: [] };
    const lines = logOut.split(/\r?\n/).filter(Boolean);
    // Earliest addition commit is the last line of git log
    const oldest = lines[lines.length - 1];
    const parts = oldest.split(" ");
    const sha = parts[0];
    const ts = Number(parts[1] ?? 0);
    const subject = parts.slice(2).join(" ");

    const filesOut = execFileSync(
      "git",
      [...baseArgs, "show", "--pretty=format:", "--name-only", sha],
      { encoding: "utf8" },
    ).trim();
    const rawFiles = [...new Set(filesOut.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    const filteredFiles = rawFiles.filter(
      f =>
        !EXCLUDE_PATH_RE.test(f) &&
        SOURCE_OR_DOC_EXT_RE.test(f) &&
        !isOwnedByAnySibling(f, allSiblings),
    );
    return { commit: sha, timestamp: ts, subject, rawFiles, filteredFiles };
  } catch (err) {
    return { commit: null, timestamp: 0, subject: String(err.message), rawFiles: [], filteredFiles: [] };
  }
}

function scoreSet(predicted, gold) {
  const tp = [...predicted].filter(f => gold.has(f)).sort();
  const fp = [...predicted].filter(f => !gold.has(f)).sort();
  const fn = [...gold].filter(f => !predicted.has(f)).sort();
  const recall = gold.size > 0 ? tp.length / gold.size : 0;
  const precision = predicted.size > 0 ? tp.length / predicted.size : 0;
  const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
  return {
    tpCount: tp.length,
    fpCount: fp.length,
    fnCount: fn.length,
    goldCount: gold.size,
    predCount: predicted.size,
    recall: Number(recall.toFixed(3)),
    precision: Number(precision.toFixed(3)),
    f1: Number(f1.toFixed(3)),
    tp,
    fp,
    fn,
  };
}

// ---------------- 4 SIBLING FAMILIES (10 TARGET SIBLINGS) ----------------
const FAMILIES = [
  {
    id: "flipt-sql-stores",
    split: "dev",
    repo: "flipt",
    worktree: FLIPT_WORK,
    fullGitDir: FLIPT_FULL_GIT,
    siblings: [
      {
        name: "postgres",
        evaluate: true,
        primaryFile: "internal/storage/sql/postgres/postgres.go",
        ownPrefixes: ["internal/storage/sql/postgres/"],
        matchRe: /(?:internal\/storage\/sql\/postgres|\bDatabaseProtocolPostgres\b|\bDriverPostgres\b|\bPostgres\s*:|\"postgres\"|\bprotocol:\s*postgres)/,
      },
      {
        name: "mysql",
        evaluate: true,
        primaryFile: "internal/storage/sql/mysql/mysql.go",
        ownPrefixes: ["internal/storage/sql/mysql/"],
        matchRe: /(?:internal\/storage\/sql\/mysql|\bDatabaseProtocolMySQL\b|\bDriverMySQL\b|\bMySQL\s*:|\"mysql\"|\bprotocol:\s*mysql)/,
      },
      {
        name: "sqlite",
        evaluate: true,
        primaryFile: "internal/storage/sql/sqlite/sqlite.go",
        ownPrefixes: ["internal/storage/sql/sqlite/"],
        matchRe: /(?:internal\/storage\/sql\/sqlite|\bDatabaseProtocolSQLite\b|\bDriverSQLite\b|\bSQLite\s*:|\"sqlite\"|\"sqlite3\"|\bprotocol:\s*sqlite)/,
      },
      {
        name: "cockroach",
        evaluate: false, // peer in pool for LOO >=2 reference counting
        primaryFile: "internal/storage/sql/db.go",
        ownPrefixes: [],
        matchRe: /(?:\bDatabaseProtocolCockroach\b|\bDriverCockroach\b|\bCockroach\s*:|\"cockroach\"|\"cockroachdb\")/,
      },
    ],
  },
  {
    id: "flipt-auth-methods",
    split: "dev",
    repo: "flipt",
    worktree: FLIPT_WORK,
    fullGitDir: FLIPT_FULL_GIT,
    siblings: [
      {
        name: "oidc",
        evaluate: true,
        primaryFile: "internal/server/authn/method/oidc/server.go",
        ownPrefixes: ["internal/server/authn/method/oidc/"],
        matchRe: /(?:authn\/method\/oidc|\bMETHOD_OIDC\b|\bMethodOIDC\b|\bAuthenticationMethodOIDC\b|\bMethods\.OIDC\b|\"oidc\"|\boidc:\s*\{|\b#?AuthenticationMethodOIDC\b)/,
      },
      {
        name: "github",
        evaluate: true,
        primaryFile: "internal/server/authn/method/github/server.go",
        ownPrefixes: ["internal/server/authn/method/github/"],
        matchRe: /(?:authn\/method\/github|\bMETHOD_GITHUB\b|\bMethodGithub\b|\bAuthenticationMethodGithub\b|\bMethods\.Github\b|\"github\"|\bgithub:\s*\{)/,
      },
      {
        name: "kubernetes",
        evaluate: true,
        primaryFile: "internal/server/authn/method/kubernetes/server.go",
        ownPrefixes: ["internal/server/authn/method/kubernetes/"],
        matchRe: /(?:authn\/method\/kubernetes|\bMETHOD_KUBERNETES\b|\bMethodKubernetes\b|\bAuthenticationMethodKubernetes\b|\bMethods\.Kubernetes\b|\"kubernetes\"|\bkubernetes:\s*\{)/,
      },
      {
        name: "token",
        evaluate: false, // peer in pool
        primaryFile: "internal/server/authn/method/token/server.go",
        ownPrefixes: ["internal/server/authn/method/token/"],
        matchRe: /(?:authn\/method\/token|\bMETHOD_TOKEN\b|\bMethodToken\b|\bAuthenticationMethodToken\b|\bMethods\.Token\b)/,
      },
    ],
  },
  {
    id: "gortex-rerank-signals",
    split: "held_out",
    repo: "zzet/gortex",
    worktree: GORTEX_WORK,
    fullGitDir: GORTEX_FULL_GIT,
    siblings: [
      {
        name: "signals_hits",
        evaluate: true,
        primaryFile: "internal/search/rerank/signals_hits.go",
        ownPrefixes: ["internal/search/rerank/signals_hits.go"],
        matchRe: /\b(?:HITSSignal|SignalHITS)\b/,
      },
      {
        name: "signals_path_penalty",
        evaluate: true,
        primaryFile: "internal/search/rerank/signals_path_penalty.go",
        ownPrefixes: ["internal/search/rerank/signals_path_penalty.go"],
        matchRe: /\b(?:PathPenaltySignal|SignalPathPenalty)\b/,
      },
      {
        name: "signals_cochange",
        evaluate: false,
        primaryFile: "internal/search/rerank/signals_cochange.go",
        ownPrefixes: ["internal/search/rerank/signals_cochange.go"],
        matchRe: /\b(?:CochangeSignal|SignalCochange)\b/,
      },
      {
        name: "signals_overload",
        evaluate: false,
        primaryFile: "internal/search/rerank/signals_overload.go",
        ownPrefixes: ["internal/search/rerank/signals_overload.go"],
        matchRe: /\b(?:OverloadSignal|SignalOverload)\b/,
      },
      {
        name: "signals_proximity",
        evaluate: false,
        primaryFile: "internal/search/rerank/signals_proximity.go",
        ownPrefixes: ["internal/search/rerank/signals_proximity.go"],
        matchRe: /\b(?:ProximitySignal|SignalProximity)\b/,
      },
      {
        name: "signals_semantic_cosine",
        evaluate: false,
        primaryFile: "internal/search/rerank/signals_semantic_cosine.go",
        ownPrefixes: ["internal/search/rerank/signals_semantic_cosine.go"],
        matchRe: /\b(?:SemanticCosineSignal|SignalSemanticCosine)\b/,
      },
    ],
  },
  {
    id: "gortex-mcp-analyze-tools",
    split: "held_out",
    repo: "zzet/gortex",
    worktree: GORTEX_WORK,
    fullGitDir: GORTEX_FULL_GIT,
    siblings: [
      {
        name: "tools_analyze_pagerank",
        evaluate: true,
        primaryFile: "internal/mcp/tools_analyze_pagerank.go",
        ownPrefixes: ["internal/mcp/tools_analyze_pagerank.go"],
        matchRe: /(?:\"pagerank\"|\bhandleAnalyzePageRank\b|\banalyze_pagerank\b)/,
      },
      {
        name: "tools_analyze_doc_staleness",
        evaluate: true,
        primaryFile: "internal/mcp/tools_analyze_doc_staleness.go",
        ownPrefixes: ["internal/mcp/tools_analyze_doc_staleness.go"],
        matchRe: /(?:\"doc_staleness\"|\bhandleAnalyzeDocStaleness\b|\banalyze_doc_staleness\b)/,
      },
      {
        name: "tools_analyze_bottlenecks",
        evaluate: false,
        primaryFile: "internal/mcp/tools_analyze_bottlenecks.go",
        ownPrefixes: ["internal/mcp/tools_analyze_bottlenecks.go"],
        matchRe: /(?:\"bottlenecks\"|\bhandleAnalyzeBottlenecks\b|\banalyze_bottlenecks\b)/,
      },
      {
        name: "tools_analyze_kcore",
        evaluate: false,
        primaryFile: "internal/mcp/tools_analyze_kcore.go",
        ownPrefixes: ["internal/mcp/tools_analyze_kcore.go"],
        matchRe: /(?:\"kcore\"|\bhandleAnalyzeKCore\b|\banalyze_kcore\b)/,
      },
      {
        name: "tools_analyze_clusters",
        evaluate: false,
        primaryFile: "internal/mcp/tools_analyze_clusters.go",
        ownPrefixes: ["internal/mcp/tools_analyze_clusters.go"],
        matchRe: /(?:\"clusters\"|\bhandleAnalyzeClusters\b|\banalyze_clusters\b)/,
      },
    ],
  },
];

export function runExperiment6() {
  const repoCache = new Map();
  const getIndex = wt => {
    if (!repoCache.has(wt)) repoCache.set(wt, loadRepoIndex(wt));
    return repoCache.get(wt);
  };

  const rows = [];

  for (const fam of FAMILIES) {
    const idx = getIndex(fam.worktree);
    const localCommitCount = getGitCommitCount(fam.worktree, false);
    const fullCommitCount = existsSync(fam.fullGitDir) ? getGitCommitCount(fam.fullGitDir, true) : 0;

    // Precompute live reference sets and full-git introduction commits for all siblings in family
    const liveRefs = new Map();
    const introCommits = new Map();
    for (const sib of fam.siblings) {
      liveRefs.set(sib.name, findReferencingFiles(idx, sib, fam.siblings));
      if (existsSync(fam.fullGitDir)) {
        introCommits.set(sib.name, getGitIntroCommitFiles(fam.fullGitDir, sib.primaryFile, fam.siblings, true));
      } else {
        introCommits.set(sib.name, { commit: null, timestamp: 0, subject: null, rawFiles: [], filteredFiles: [] });
      }
    }

    for (const target of fam.siblings.filter(s => s.evaluate)) {
      const gold = liveRefs.get(target.name);
      const peers = fam.siblings.filter(s => s.name !== target.name);

      // Arm A: Live Sibling Co-Wiring Footprint (files at HEAD referencing >=2 other siblings)
      const peerRefCounts = new Map();
      for (const peer of peers) {
        for (const f of liveRefs.get(peer.name)) {
          peerRefCounts.set(f, (peerRefCounts.get(f) ?? 0) + 1);
        }
      }
      const armAPred = new Set([...peerRefCounts.entries()].filter(([, c]) => c >= 2).map(([f]) => f));
      const armAScore = scoreSet(armAPred, gold);

      // Arm B-Shallow: Real-world shallow checkout (--depth 1 -> 0 historical intro commits)
      const armBShallowPred = new Set(); // rev-list count == 1 yields initial commit dump of whole repo, not a sibling commit
      const armBShallowScore = scoreSet(armBShallowPred, gold);

      // Arm B-Full-Latest: Full git history, co-changed files in the MOST RECENT peer's intro commit
      const peerIntros = peers
        .map(p => ({ peer: p.name, ...introCommits.get(p.name) }))
        .filter(x => x.commit !== null)
        .sort((a, b) => b.timestamp - a.timestamp);

      const latestIntro = peerIntros[0] ?? null;
      const latestRaw = new Set(latestIntro?.filteredFiles ?? []);
      const latestSurviving = new Set([...latestRaw].filter(f => existsSync(join(fam.worktree, f))));
      const armBLatestScore = scoreSet(latestSurviving, gold);

      // Arm B-Full-Consensus (>=2 peer intro commits) & Union (>=1 peer intro commit)
      const gitFileCounts = new Map();
      const gitRawUnion = new Set();
      for (const pi of peerIntros) {
        for (const f of pi.filteredFiles) {
          gitRawUnion.add(f);
          if (existsSync(join(fam.worktree, f))) {
            gitFileCounts.set(f, (gitFileCounts.get(f) ?? 0) + 1);
          }
        }
      }
      const armBMultiPred = new Set([...gitFileCounts.entries()].filter(([, c]) => c >= 2).map(([f]) => f));
      const armBUnionPred = new Set([...gitFileCounts.keys()]);
      const armBMultiScore = scoreSet(armBMultiPred, gold);
      const armBUnionScore = scoreSet(armBUnionPred, gold);

      const staleDeletedCount = [...gitRawUnion].filter(f => !existsSync(join(fam.worktree, f))).length;
      const staleRate = gitRawUnion.size > 0 ? Number((staleDeletedCount / gitRawUnion.size).toFixed(3)) : 0;

      rows.push({
        family: fam.id,
        split: fam.split,
        repo: fam.repo,
        sibling: target.name,
        localCommitCount,
        fullCommitCount,
        goldFiles: [...gold].sort(),
        armA_liveCowiring: armAScore,
        armB_shallowLocal: armBShallowScore,
        armB_fullLatestPeer: {
          peerUsed: latestIntro?.peer ?? null,
          commit: latestIntro?.commit?.slice(0, 10) ?? null,
          subject: latestIntro?.subject ?? null,
          rawCount: latestRaw.size,
          survivingCount: latestSurviving.size,
          ...armBLatestScore,
        },
        armB_fullConsensus2: armBMultiScore,
        armB_fullUnion: {
          staleDeletedPaths: staleDeletedCount,
          totalRawUnionPaths: gitRawUnion.size,
          stalePathRate: staleRate,
          ...armBUnionScore,
        },
      });
    }
  }

  const avg = (arr, fn) =>
    arr.length > 0 ? Number((arr.reduce((acc, x) => acc + fn(x), 0) / arr.length).toFixed(3)) : 0;

  const summarize = subset => ({
    count: subset.length,
    armA_liveCowiring: {
      meanRecall: avg(subset, r => r.armA_liveCowiring.recall),
      meanPrecision: avg(subset, r => r.armA_liveCowiring.precision),
      meanF1: avg(subset, r => r.armA_liveCowiring.f1),
    },
    armB_shallowLocal: {
      meanRecall: avg(subset, r => r.armB_shallowLocal.recall),
      meanPrecision: avg(subset, r => r.armB_shallowLocal.precision),
      meanF1: avg(subset, r => r.armB_shallowLocal.f1),
    },
    armB_fullLatestPeer: {
      meanRecall: avg(subset, r => r.armB_fullLatestPeer.recall),
      meanPrecision: avg(subset, r => r.armB_fullLatestPeer.precision),
      meanF1: avg(subset, r => r.armB_fullLatestPeer.f1),
    },
    armB_fullConsensus2: {
      meanRecall: avg(subset, r => r.armB_fullConsensus2.recall),
      meanPrecision: avg(subset, r => r.armB_fullConsensus2.precision),
      meanF1: avg(subset, r => r.armB_fullConsensus2.f1),
    },
    armB_fullUnion: {
      meanRecall: avg(subset, r => r.armB_fullUnion.recall),
      meanPrecision: avg(subset, r => r.armB_fullUnion.precision),
      meanF1: avg(subset, r => r.armB_fullUnion.f1),
      meanStalePathRate: avg(subset, r => r.armB_fullUnion.stalePathRate),
    },
  });

  return {
    timestamp: new Date().toISOString(),
    overall: summarize(rows),
    dev_flipt: summarize(rows.filter(r => r.split === "dev")),
    heldOut_gortex: summarize(rows.filter(r => r.split === "held_out")),
    rows,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  const report = runExperiment6();
  const serialized = JSON.stringify(report, null, 2);
  if (outPath) writeFileSync(resolve(outPath), serialized);
  console.log(serialized);
}
