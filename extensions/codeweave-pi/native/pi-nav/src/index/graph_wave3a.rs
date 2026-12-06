//! Wave 3A native `graph.sqlite` superpowers:
//! 1. `dir_topology`: 1-screen Subsystem Architecture Map for directory targets
//!    (entrypoints with 1-hop barrel re-export attribution, internal hubs, layers, tests, external boundary & cycles).
//! 2. `subgraph_fusion`: Hub-attenuated multi-source BFS (`idf_score = coverage^2 / (sum_hops * log2(2 + in_degree))`)
//!    for `2..5` seeds discovering bridge/intersection junctions & explicit `[DISJOINT]` markers.
//! 3. `concept_cluster`: Plain-English Concept -> Connected Cluster Pinning combining
//!    `nodes_fts` (Pool A <=70), 1-hop graph neighbors (Pool B <=35), HITS hubs (Pool C <=22),
//!    lazy `node_vectors` + 1-batch `potion-code-16M-v2` encoding, and RRF + mutual-edge cluster cohesion.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::time::Instant;

use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde_json::{json, Value};

use crate::dispatch::OperationContext;
use crate::index::graph::{enable_persist_wal, graph_writer_mutex, open_graph_reader};
use crate::read::imports::normalize_path;
use crate::read::resolver::ModuleResolver;
use crate::semantic;

const STOP_WORDS: &[&str] = &[
    "a", "an", "the", "to", "in", "on", "of", "for", "and", "or", "is", "are", "was", "were",
    "be", "been", "with", "from", "by", "at", "as", "it", "its", "this", "that", "into",
    "how", "does", "what", "where", "when", "why", "which", "who", "do", "not", "no", "can",
    "get", "set", "use", "via", "about", "all", "any", "each", "their", "them", "then",
];

pub(crate) fn split_identifier_tokens(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = input.chars().collect();
    for (i, &ch) in chars.iter().enumerate() {
        if !ch.is_ascii_alphanumeric() {
            if !cur.is_empty() {
                out.push(cur.to_ascii_lowercase());
                cur.clear();
            }
            continue;
        }
        if ch.is_ascii_uppercase() && !cur.is_empty() {
            let prev = chars[i - 1];
            let next_lower = chars.get(i + 1).is_some_and(|c| c.is_ascii_lowercase());
            if prev.is_ascii_lowercase() || prev.is_ascii_digit() || (prev.is_ascii_uppercase() && next_lower) {
                out.push(cur.to_ascii_lowercase());
                cur.clear();
            }
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        out.push(cur.to_ascii_lowercase());
    }
    out
}

pub(crate) const NODES_FTS_VERSION: &str = "2";
const MAX_CALLEE_IDENTIFIERS: usize = 10;

pub(crate) fn collect_callee_symbols_in_range<'a>(
    sorted_file_edges: &[(u32, &'a str)],
    start_line: u32,
    end_line: u32,
    self_name: &str,
) -> Vec<&'a str> {
    let mut out: Vec<&'a str> = Vec::new();
    let mut seen: HashSet<&'a str> = HashSet::new();
    let idx = sorted_file_edges.partition_point(|(line, _)| *line < start_line);
    for &(line, sym) in &sorted_file_edges[idx..] {
        if line > end_line {
            break;
        }
        if sym.is_empty() || sym == self_name {
            continue;
        }
        if seen.insert(sym) {
            out.push(sym);
            if out.len() >= MAX_CALLEE_IDENTIFIERS {
                break;
            }
        }
    }
    out
}

pub(crate) fn build_node_fts_tokens_with_callees(
    file_path: &str,
    name: &str,
    qualified_name: &str,
    signature: &str,
    callees: &[&str],
) -> String {
    let mut seen: HashSet<String> = HashSet::new();
    let mut toks: Vec<String> = Vec::new();
    for part in [name, qualified_name, file_path, signature]
        .into_iter()
        .chain(callees.iter().copied())
    {
        for tok in split_identifier_tokens(part) {
            if tok.len() >= 2 && seen.insert(tok.clone()) {
                toks.push(tok);
            }
        }
    }
    toks.join(" ")
}

fn normalize_rel_prefix(raw: &str, canonical_root: &Path) -> String {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed == "." || trimmed == "./" {
        return String::new();
    }
    let p = Path::new(&trimmed);
    let rel = if p.is_absolute() {
        let canon = p.canonicalize().unwrap_or_else(|_| normalize_path(p));
        canon
            .strip_prefix(canonical_root)
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| trimmed.clone())
    } else {
        trimmed
    };
    rel.trim_start_matches("./")
        .trim_end_matches('/')
        .to_string()
}

fn is_barrel_filename(rel_path: &str) -> bool {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path).to_ascii_lowercase();
    matches!(
        base.as_str(),
        "index.ts"
            | "index.tsx"
            | "index.js"
            | "index.jsx"
            | "index.mts"
            | "index.mjs"
            | "mod.rs"
            | "lib.rs"
            | "__init__.py"
    )
}

fn is_canonical_entrypoint_filename(rel_path: &str) -> bool {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path).to_ascii_lowercase();
    is_barrel_filename(rel_path)
        || matches!(
            base.as_str(),
            "main.ts"
                | "main.tsx"
                | "main.js"
                | "main.py"
                | "main.rs"
                | "main.go"
                | "app.ts"
                | "app.tsx"
                | "app.py"
                | "server.ts"
                | "cli.ts"
        )
}

fn is_test_role_or_path(role: &str, rel_path: &str) -> bool {
    if role == "test" || role == "mock" {
        return true;
    }
    let lower = rel_path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    name == "tests.rs"
        || name == "test.rs"
        || name.ends_with("_test.go")
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
        || name.contains("_spec.")
        || (name.starts_with("test_") && name.ends_with(".py"))
        || lower.contains("/__tests__/")
        || lower.starts_with("__tests__/")
        || lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains("/test/")
        || lower.starts_with("test/")
}

// ===========================================================================
// 1. Subsystem Architecture Topology on Directory Targets (`op: "dir_topology"`)
// ===========================================================================

pub(crate) fn query_dir_topology(
    conn: &Connection,
    canonical_root: &Path,
    args: &Value,
) -> Result<Value, String> {
    let started = Instant::now();
    let raw_target = args
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or(".");
    let dir_prefix = normalize_rel_prefix(raw_target, canonical_root);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(15)
        .clamp(4, 50) as usize;

    // 1. Gather all indexed files inside `dir_prefix`
    let mut files_in_dir: HashMap<String, (String, i64)> = HashMap::new(); // path -> (role, byte_len)
    {
        if dir_prefix.is_empty() {
            let mut stmt = conn
                .prepare("SELECT path, role, byte_len FROM files")
                .map_err(|e| format!("dir_topology files: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
                })
                .map_err(|e| format!("dir_topology files map: {e}"))?;
            for (p, role, sz) in rows.flatten() {
                files_in_dir.insert(p, (role, sz));
            }
        } else {
            let like_pat = format!("{dir_prefix}/%");
            let mut stmt = conn
                .prepare("SELECT path, role, byte_len FROM files WHERE path = ?1 OR path LIKE ?2")
                .map_err(|e| format!("dir_topology files: {e}"))?;
            let rows = stmt
                .query_map(params![dir_prefix, like_pat], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
                })
                .map_err(|e| format!("dir_topology files map: {e}"))?;
            for (p, role, sz) in rows.flatten() {
                files_in_dir.insert(p, (role, sz));
            }
        }
    }

    if files_in_dir.is_empty() {
        return Ok(json!({
            "ready": true,
            "found": false,
            "dir": if dir_prefix.is_empty() { "." } else { &dir_prefix },
            "totalFiles": 0,
            "prodFiles": 0,
            "testFiles": 0,
            "entrypoints": [],
            "hubs": [],
            "layers": [],
            "tests": [],
            "externalIn": [],
            "externalOut": [],
            "cycles": [],
            "elapsedMs": started.elapsed().as_millis() as u64,
        }));
    }

    let mut prod_files: Vec<String> = Vec::new();
    let mut test_files: Vec<String> = Vec::new();
    for (p, (role, _)) in &files_in_dir {
        if is_test_role_or_path(role, p) {
            test_files.push(p.clone());
        } else {
            prod_files.push(p.clone());
        }
    }
    prod_files.sort();
    test_files.sort();
    let prod_set: HashSet<&str> = prod_files.iter().map(String::as_str).collect();

    // 2. Gather top exported symbols + max HITS authority per file inside dir
    #[derive(Clone)]
    struct SymInfo {
        name: String,
        kind: String,
        start_line: u32,
        authority: f64,
        is_exported: bool,
    }
    let mut syms_by_file: HashMap<String, Vec<SymInfo>> = HashMap::new();
    let mut max_auth_by_file: HashMap<String, f64> = HashMap::new();
    {
        let mut load_nodes = |rows: Vec<(String, String, String, i64, i64, f64)>| {
            for (fp, kind, name, is_exp, start_line, auth) in rows {
                if !files_in_dir.contains_key(&fp) || kind == "file" {
                    continue;
                }
                let entry = max_auth_by_file.entry(fp.clone()).or_insert(0.0);
                if auth > *entry {
                    *entry = auth;
                }
                syms_by_file.entry(fp).or_default().push(SymInfo {
                    name,
                    kind,
                    start_line: start_line.max(1) as u32,
                    authority: auth,
                    is_exported: is_exp != 0,
                });
            }
        };
        if dir_prefix.is_empty() {
            let mut stmt = conn
                .prepare("SELECT file_path, kind, name, is_exported, start_line, authority FROM nodes")
                .map_err(|e| format!("dir_topology nodes: {e}"))?;
            let rows: Vec<_> = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, f64>(5)?,
                    ))
                })
                .map_err(|e| format!("dir_topology nodes map: {e}"))?
                .flatten()
                .collect();
            load_nodes(rows);
        } else {
            let like_pat = format!("{dir_prefix}/%");
            let mut stmt = conn
                .prepare(
                    "SELECT file_path, kind, name, is_exported, start_line, authority
                     FROM nodes WHERE file_path = ?1 OR file_path LIKE ?2",
                )
                .map_err(|e| format!("dir_topology nodes: {e}"))?;
            let rows: Vec<_> = stmt
                .query_map(params![dir_prefix, like_pat], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, f64>(5)?,
                    ))
                })
                .map_err(|e| format!("dir_topology nodes map: {e}"))?
                .flatten()
                .collect();
            load_nodes(rows);
        }
    }
    for syms in syms_by_file.values_mut() {
        syms.sort_by(|a, b| {
            b.is_exported
                .cmp(&a.is_exported)
                .then_with(|| b.authority.partial_cmp(&a.authority).unwrap_or(std::cmp::Ordering::Equal))
                .then_with(|| a.start_line.cmp(&b.start_line))
        });
    }

    // 3. Gather edges touching dir_prefix
    let mut internal_in: HashMap<String, HashSet<String>> = HashMap::new();
    let mut internal_out: HashMap<String, HashSet<String>> = HashMap::new();
    let mut external_in_by_file: HashMap<String, HashSet<String>> = HashMap::new();
    let mut external_in_sources: HashMap<String, usize> = HashMap::new();
    let mut external_out_targets: HashMap<String, usize> = HashMap::new();
    let mut external_test_importers: HashSet<String> = HashSet::new();
    let mut barrel_reexports: HashMap<String, Vec<(String, String)>> = HashMap::new(); // barrel -> [(target_file, symbol)]
    let mut internal_import_adj: HashMap<String, HashSet<String>> = HashMap::new();

    {
        let mut process_edge = |sf: String, tf: String, kind: String, tsym: String, src_role: String| {
            if sf == tf {
                return;
            }
            let s_in = files_in_dir.contains_key(&sf);
            let t_in = files_in_dir.contains_key(&tf);
            let s_test = is_test_role_or_path(&src_role, &sf);
            if s_in && t_in {
                if kind == "reexports" || kind == "type_reexport" {
                    barrel_reexports.entry(sf.clone()).or_default().push((tf.clone(), tsym));
                }
                if !s_test && prod_set.contains(tf.as_str()) {
                    internal_in.entry(tf.clone()).or_default().insert(sf.clone());
                    internal_out.entry(sf.clone()).or_default().insert(tf.clone());
                    if matches!(kind.as_str(), "imports" | "reexports") {
                        internal_import_adj.entry(sf).or_default().insert(tf);
                    }
                }
            } else if !s_in && t_in {
                if s_test {
                    external_test_importers.insert(sf);
                } else {
                    external_in_by_file.entry(tf).or_default().insert(sf.clone());
                    *external_in_sources.entry(sf).or_insert(0) += 1;
                }
            } else if s_in && !t_in && !s_test {
                *external_out_targets.entry(tf).or_insert(0) += 1;
            }
        };

        if dir_prefix.is_empty() {
            let mut stmt = conn
                .prepare(
                    "SELECT e.source_file, e.target_file, e.kind, e.target_symbol, COALESCE(f.role, 'prod')
                     FROM edges e LEFT JOIN files f ON f.path = e.source_file
                     WHERE e.target_file != '@contract'",
                )
                .map_err(|e| format!("dir_topology edges: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .map_err(|e| format!("dir_topology edges map: {e}"))?;
            for (sf, tf, kind, tsym, srole) in rows.flatten() {
                process_edge(sf, tf, kind, tsym, srole);
            }
        } else {
            let like_pat = format!("{dir_prefix}/%");
            let mut stmt = conn
                .prepare(
                    "SELECT e.source_file, e.target_file, e.kind, e.target_symbol, COALESCE(f.role, 'prod')
                     FROM edges e LEFT JOIN files f ON f.path = e.source_file
                     WHERE e.target_file != '@contract'
                       AND (e.source_file = ?1 OR e.source_file LIKE ?2
                        OR e.target_file = ?1 OR e.target_file LIKE ?2)",
                )
                .map_err(|e| format!("dir_topology edges: {e}"))?;
            let rows = stmt
                .query_map(params![dir_prefix, like_pat], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .map_err(|e| format!("dir_topology edges map: {e}"))?;
            for (sf, tf, kind, tsym, srole) in rows.flatten() {
                process_edge(sf, tf, kind, tsym, srole);
            }
        }
    }

    // 4. 1-hop Barrel Re-export Attribution:
    // If an external file imports `dir/index.ts`, attribute entrypoint credit to the real target files
    // re-exported by `dir/index.ts` inside `dir`!
    let mut barrel_attributed_from: HashMap<String, (usize, String)> = HashMap::new(); // real_target -> (ext_count, barrel_path)
    let mut pure_barrels: HashSet<String> = HashSet::new();
    for (barrel, reexports) in &barrel_reexports {
        let non_reexport_syms = syms_by_file
            .get(barrel)
            .map_or(0, |v| v.iter().filter(|s| s.is_exported).count());
        if is_barrel_filename(barrel) && !reexports.is_empty() && non_reexport_syms <= 2 {
            pure_barrels.insert(barrel.clone());
        }
        let ext_cnt = external_in_by_file.get(barrel).map_or(0, HashSet::len);
        if ext_cnt > 0 || is_barrel_filename(barrel) {
            let mut unique_targets: HashSet<&str> = HashSet::new();
            for (tf, _) in reexports {
                if prod_set.contains(tf.as_str()) && unique_targets.insert(tf.as_str()) {
                    let entry = barrel_attributed_from
                        .entry(tf.clone())
                        .or_insert_with(|| (0, barrel.clone()));
                    entry.0 += ext_cnt.max(1);
                }
            }
        }
    }

    let top_syms_json = |fp: &str, max_n: usize| -> Vec<Value> {
        syms_by_file
            .get(fp)
            .map(|list| {
                let non_fields: Vec<&SymInfo> = list.iter().filter(|s| s.kind != "field").collect();
                let base: Vec<&SymInfo> = if non_fields.is_empty() {
                    list.iter().collect()
                } else {
                    non_fields
                };
                let exported: Vec<&SymInfo> = base.iter().copied().filter(|s| s.is_exported).collect();
                let pool = if exported.is_empty() { base } else { exported };
                let mut seen = HashSet::new();
                pool.into_iter()
                    .filter(|s| seen.insert(s.name.as_str()))
                    .take(max_n)
                    .map(|s| {
                        json!({
                            "name": s.name,
                            "kind": s.kind,
                            "line": s.start_line,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };

    // 5. Entrypoints (external importers + 1-hop barrel-attributed real targets + canonical entrypoints)
    let mut entrypoint_rows: Vec<(String, usize, Option<String>, f64)> = Vec::new();
    for fp in &prod_files {
        if pure_barrels.contains(fp) {
            // Pure barrels pass credit to their re-export targets; still include if it has no resolved targets
            let has_resolved = barrel_reexports
                .get(fp)
                .is_some_and(|r| r.iter().any(|(tf, _)| prod_set.contains(tf.as_str())));
            if has_resolved {
                continue;
            }
        }
        let direct_ext = external_in_by_file.get(fp).map_or(0, HashSet::len);
        let (barrel_ext, via_barrel) = barrel_attributed_from
            .get(fp)
            .map(|(c, b)| (*c, Some(b.clone())))
            .unwrap_or((0, None));
        let total_ext = direct_ext + barrel_ext;
        let canonical = is_canonical_entrypoint_filename(fp);
        if total_ext > 0 || canonical {
            let auth = max_auth_by_file.get(fp).copied().unwrap_or(0.0);
            entrypoint_rows.push((fp.clone(), total_ext, via_barrel, auth));
        }
    }
    entrypoint_rows.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.0.cmp(&b.0))
    });
    let entrypoints: Vec<Value> = entrypoint_rows
        .iter()
        .take(limit.min(8))
        .map(|(fp, ext_in, via_barrel, auth)| {
            let mut obj = json!({
                "path": fp,
                "externalImporters": ext_in,
                "internalImporters": internal_in.get(fp).map_or(0, HashSet::len),
                "authority": ((*auth * 1000.0).round() / 1000.0),
                "symbols": top_syms_json(fp, 4),
            });
            if let Some(b) = via_barrel {
                obj["viaBarrel"] = Value::String(b.clone());
            }
            obj
        })
        .collect();

    // 6. Core Internal Hubs (highest internal in-degree + HITS authority)
    let mut hub_rows: Vec<(String, usize, usize, f64, f64)> = prod_files
        .iter()
        .filter(|fp| !pure_barrels.contains(*fp))
        .map(|fp| {
            let int_in = internal_in.get(fp).map_or(0, HashSet::len);
            let ext_in = external_in_by_file.get(fp).map_or(0, HashSet::len);
            let auth = max_auth_by_file.get(fp).copied().unwrap_or(0.0);
            let score = (int_in as f64) * 2.0 + auth * 3.0 + (ext_in as f64) * 0.4;
            (fp.clone(), int_in, ext_in, auth, score)
        })
        .filter(|(_, int_in, _, auth, _)| *int_in > 0 || *auth > 0.05)
        .collect();
    hub_rows.sort_by(|a, b| {
        b.4.partial_cmp(&a.4)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.0.cmp(&b.0))
    });
    let hubs: Vec<Value> = hub_rows
        .iter()
        .take(limit.min(8))
        .map(|(fp, int_in, ext_in, auth, _)| {
            json!({
                "path": fp,
                "internalIn": int_in,
                "externalIn": ext_in,
                "internalOut": internal_out.get(fp).map_or(0, HashSet::len),
                "authority": ((*auth * 1000.0).round() / 1000.0),
                "symbols": top_syms_json(fp, 4),
            })
        })
        .collect();

    // 7. Layers & Leaf Modules (group by immediate subdirectory under `dir_prefix`)
    let mut layer_map: HashMap<String, Vec<String>> = HashMap::new();
    let strip_prefix = if dir_prefix.is_empty() {
        String::new()
    } else {
        format!("{dir_prefix}/")
    };
    for fp in &prod_files {
        let rel = fp.strip_prefix(&strip_prefix).unwrap_or(fp.as_str());
        let layer = match rel.split_once('/') {
            Some((sub, _)) => format!("{sub}/"),
            None => "(root)".to_string(),
        };
        layer_map.entry(layer).or_default().push(fp.clone());
    }
    let mut layer_entries: Vec<(String, Vec<String>)> = layer_map.into_iter().collect();
    layer_entries.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));
    let collapsed = prod_files.len() > 80;
    let layers: Vec<Value> = layer_entries
        .into_iter()
        .take(12)
        .map(|(layer, mut paths)| {
            paths.sort_by(|a, b| {
                let da = internal_in.get(a).map_or(0, HashSet::len) + external_in_by_file.get(a).map_or(0, HashSet::len);
                let db = internal_in.get(b).map_or(0, HashSet::len) + external_in_by_file.get(b).map_or(0, HashSet::len);
                db.cmp(&da).then_with(|| a.cmp(b))
            });
            let sample_n = if collapsed { 3 } else { 4 };
            let sample: Vec<String> = paths
                .iter()
                .take(sample_n)
                .map(|p| p.strip_prefix(&strip_prefix).unwrap_or(p.as_str()).to_string())
                .collect();
            json!({
                "name": layer,
                "fileCount": paths.len(),
                "sample": sample,
            })
        })
        .collect();

    // 8. External Boundary (top external importers & top external dependencies)
    let mut ext_in_vec: Vec<(String, usize)> = external_in_sources.into_iter().collect();
    ext_in_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let external_in: Vec<Value> = ext_in_vec
        .iter()
        .take(6)
        .map(|(p, c)| json!({ "path": p, "edges": c }))
        .collect();

    let mut ext_out_vec: Vec<(String, usize)> = external_out_targets.into_iter().collect();
    ext_out_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let external_out: Vec<Value> = ext_out_vec
        .iter()
        .take(6)
        .map(|(p, c)| json!({ "path": p, "edges": c }))
        .collect();

    // 9. Internal Import Cycles (Tarjan SCC on `internal_import_adj`)
    let cycles = find_internal_cycles(&prod_files, &internal_import_adj);

    let mut all_tests: Vec<String> = test_files.clone();
    let mut ext_tests: Vec<String> = external_test_importers.into_iter().collect();
    ext_tests.sort();
    for t in &ext_tests {
        if !all_tests.contains(t) {
            all_tests.push(t.clone());
        }
    }

    Ok(json!({
        "ready": true,
        "found": true,
        "dir": if dir_prefix.is_empty() { "." } else { &dir_prefix },
        "totalFiles": files_in_dir.len(),
        "prodFiles": prod_files.len(),
        "testFiles": test_files.len(),
        "externalTestCount": ext_tests.len(),
        "collapsed": collapsed,
        "entrypoints": entrypoints,
        "barrels": pure_barrels.into_iter().collect::<Vec<_>>(),
        "hubs": hubs,
        "layers": layers,
        "tests": all_tests.into_iter().take(8).collect::<Vec<_>>(),
        "externalInTotal": ext_in_vec.len(),
        "externalIn": external_in,
        "externalOutTotal": ext_out_vec.len(),
        "externalOut": external_out,
        "cycles": cycles.into_iter().take(5).collect::<Vec<_>>(),
        "elapsedMs": started.elapsed().as_millis() as u64,
    }))
}

fn find_internal_cycles(
    nodes: &[String],
    adj: &HashMap<String, HashSet<String>>,
) -> Vec<Vec<String>> {
    struct Tarjan<'a> {
        adj: &'a HashMap<String, HashSet<String>>,
        index: usize,
        indices: HashMap<String, usize>,
        lowlink: HashMap<String, usize>,
        on_stack: HashSet<String>,
        stack: Vec<String>,
        sccs: Vec<Vec<String>>,
    }
    impl<'a> Tarjan<'a> {
        fn strongconnect(&mut self, v: String) {
            self.indices.insert(v.clone(), self.index);
            self.lowlink.insert(v.clone(), self.index);
            self.index += 1;
            self.stack.push(v.clone());
            self.on_stack.insert(v.clone());

            if let Some(neighbors) = self.adj.get(&v) {
                let mut sorted: Vec<&String> = neighbors.iter().collect();
                sorted.sort();
                for w in sorted {
                    if !self.indices.contains_key(w) {
                        self.strongconnect(w.clone());
                        let lw = self.lowlink[w];
                        let lv = self.lowlink[&v];
                        if lw < lv {
                            self.lowlink.insert(v.clone(), lw);
                        }
                    } else if self.on_stack.contains(w) {
                        let iw = self.indices[w];
                        let lv = self.lowlink[&v];
                        if iw < lv {
                            self.lowlink.insert(v.clone(), iw);
                        }
                    }
                }
            }

            if self.lowlink[&v] == self.indices[&v] {
                let mut comp = Vec::new();
                while let Some(w) = self.stack.pop() {
                    self.on_stack.remove(&w);
                    comp.push(w.clone());
                    if w == v {
                        break;
                    }
                }
                if comp.len() > 1 {
                    comp.sort();
                    self.sccs.push(comp);
                }
            }
        }
    }
    let mut tarjan = Tarjan {
        adj,
        index: 0,
        indices: HashMap::new(),
        lowlink: HashMap::new(),
        on_stack: HashSet::new(),
        stack: Vec::new(),
        sccs: Vec::new(),
    };
    for v in nodes {
        if !tarjan.indices.contains_key(v) {
            tarjan.strongconnect(v.clone());
        }
    }
    tarjan.sccs
}

// ===========================================================================
// 2. Multi-Query Co-Connected Subgraph Fusion (`op: "subgraph_fusion"`)
// ===========================================================================

fn is_script_eval_bench_path(rel_path: &str) -> bool {
    rel_path.split('/').any(|seg| {
        let s = seg.to_ascii_lowercase();
        matches!(
            s.as_str(),
            "script" | "scripts" | "eval" | "evals" | "bench" | "benches" | "benchmark" | "benchmarks" | "fixture" | "fixtures" | "example" | "examples"
        )
    })
}

pub(crate) fn query_subgraph_fusion(
    conn: &Connection,
    canonical_root: &Path,
    resolver: Option<&ModuleResolver>,
    args: &Value,
) -> Result<Value, String> {
    let started = Instant::now();
    let max_depth = args
        .get("maxDepth")
        .and_then(Value::as_u64)
        .unwrap_or(3)
        .clamp(1, 5) as usize;
    let raw_seeds = args
        .get("seeds")
        .and_then(Value::as_array)
        .ok_or_else(|| "subgraph_fusion requires a 'seeds' array".to_string())?;

    struct SeedInput {
        id: String,
        label: String,
        file_path: String,
        symbol: Option<String>,
    }
    let mut seeds: Vec<SeedInput> = Vec::new();
    for (idx, item) in raw_seeds.iter().enumerate() {
        let fp_raw = item.get("filePath").and_then(Value::as_str).unwrap_or("");
        let fp = normalize_rel_prefix(fp_raw, canonical_root);
        if fp.is_empty() {
            continue;
        }
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| format!("S{}", idx + 1));
        let label = item
            .get("label")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| fp.clone());
        let symbol = item.get("symbol").and_then(Value::as_str).map(String::from);
        seeds.push(SeedInput {
            id,
            label,
            file_path: fp,
            symbol,
        });
    }
    if seeds.len() < 2 {
        return Ok(json!({
            "ready": true,
            "bridges": [],
            "directLinks": [],
            "disjointSeeds": seeds.iter().map(|s| &s.id).collect::<Vec<_>>(),
            "elapsedMs": started.elapsed().as_millis() as u64,
        }));
    }

    let seed_files: HashSet<String> = seeds.iter().map(|s| s.file_path.clone()).collect();
    let allow_tests = seeds.iter().any(|s| is_test_role_or_path("prod", &s.file_path));

    // Load file roles to filter out test noise unless a seed is a test
    let mut file_roles: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, role FROM files")
            .map_err(|e| format!("fusion files: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("fusion files map: {e}"))?;
        for (p, role) in rows.flatten() {
            file_roles.insert(p, role);
        }
    }

    // Build undirected file graph + total in-degree map + sample edge lines
    #[derive(Clone)]
    struct EdgeDetail {
        source_file: String,
        target_file: String,
        line: u32,
        kind: String,
        target_symbol: String,
    }
    let mut adj: HashMap<String, Vec<String>> = HashMap::new();
    let mut in_degree: HashMap<String, usize> = HashMap::new();
    let mut pair_edges: HashMap<(String, String), Vec<EdgeDetail>> = HashMap::new();
    let mut total_db_edges: usize = 0;
    {
        let mut stmt = conn
            .prepare(
                "SELECT source_file, target_file, kind, line, target_symbol
                 FROM edges
                 WHERE source_file != target_file AND target_file != '@contract'",
            )
            .map_err(|e| format!("fusion edges: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)? as u32,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| format!("fusion edges map: {e}"))?;
        let mut seen_undir: HashSet<(String, String)> = HashSet::new();
        for (sf, tf, kind, line, tsym) in rows.flatten() {
            total_db_edges += 1;
            let s_role = file_roles.get(&sf).map_or("prod", String::as_str);
            let t_role = file_roles.get(&tf).map_or("prod", String::as_str);
            if !allow_tests
                && ((is_test_role_or_path(s_role, &sf) && !seed_files.contains(&sf))
                    || (is_test_role_or_path(t_role, &tf) && !seed_files.contains(&tf)))
            {
                continue;
            }
            *in_degree.entry(tf.clone()).or_insert(0) += 1;
            let key = if sf <= tf {
                (sf.clone(), tf.clone())
            } else {
                (tf.clone(), sf.clone())
            };
            if seen_undir.insert(key.clone()) {
                adj.entry(sf.clone()).or_default().push(tf.clone());
                adj.entry(tf.clone()).or_default().push(sf.clone());
            }
            let list = pair_edges.entry(key).or_default();
            if list.len() < 4 {
                list.push(EdgeDetail {
                    source_file: sf,
                    target_file: tf,
                    line,
                    kind,
                    target_symbol: tsym,
                });
            }
        }
    }

    // Live 1-hop AST import hydration for seeds that are missing from `files` or have 0 indexed edges
    // so we NEVER stamp dishonest `[DISJOINT]` when direct relative imports exist on disk!
    let mut unindexed_seed_files: HashSet<String> = HashSet::new();
    for s in &seeds {
        let in_files = file_roles.contains_key(&s.file_path);
        if !in_files {
            unindexed_seed_files.insert(s.file_path.clone());
        }
        if let Some(res) = resolver {
                let abs = canonical_root.join(&s.file_path);
                if abs.is_file() {
                    if let Ok(resolved_imports) = res.resolve_file_imports(&abs, canonical_root, false) {
                        for imp in resolved_imports {
                            if imp.kind != "workspace" {
                                continue;
                            }
                            let Some(ref target_raw) = imp.resolved_path else {
                                continue;
                            };
                            let tf = normalize_rel_prefix(target_raw, canonical_root);
                            if tf.is_empty() || tf == s.file_path {
                                continue;
                            }
                            let sf = s.file_path.clone();
                            let key = if sf <= tf {
                                (sf.clone(), tf.clone())
                            } else {
                                (tf.clone(), sf.clone())
                            };
                            let entry_adj_s = adj.entry(sf.clone()).or_default();
                            let newly_added = !entry_adj_s.contains(&tf);
                            if newly_added {
                                *in_degree.entry(tf.clone()).or_insert(0) += 1;
                                entry_adj_s.push(tf.clone());
                            }
                            let entry_adj_t = adj.entry(tf.clone()).or_default();
                            if !entry_adj_t.contains(&sf) {
                                entry_adj_t.push(sf.clone());
                            }
                            let list = pair_edges.entry(key).or_default();
                            if list.len() < 4 && !list.iter().any(|e| e.source_file == sf && e.target_file == tf) {
                                list.push(EdgeDetail {
                                    source_file: sf,
                                    target_file: tf,
                                    line: imp.start_line.max(1),
                                    kind: "imports".to_string(),
                                    target_symbol: imp.specifier.clone(),
                                });
                            }
                        }
                    }
                }
        }
    }

    // Run bounded BFS from each seed
    // visited[file] -> Vec<(seed_idx, hops, via_parent)>
    let mut reached_by: HashMap<String, Vec<(usize, usize, String)>> = HashMap::new();
    let mut direct_links: Vec<Value> = Vec::new();
    let mut connected_seed_indices: HashSet<usize> = HashSet::new();

    for (s_idx, seed) in seeds.iter().enumerate() {
        let mut dist: HashMap<String, usize> = HashMap::new();
        let mut queue: VecDeque<(String, usize)> = VecDeque::new();
        dist.insert(seed.file_path.clone(), 0);
        queue.push_back((seed.file_path.clone(), 0));
        reached_by
            .entry(seed.file_path.clone())
            .or_default()
            .push((s_idx, 0, seed.file_path.clone()));

        while let Some((cur, d)) = queue.pop_front() {
            if d >= max_depth {
                continue;
            }
            let Some(neighbors) = adj.get(&cur) else {
                continue;
            };
            for next in neighbors {
                // Skip traversing through mega-hubs (>80 incoming edges) unless `next` is a seed
                if d >= 1 && !seed_files.contains(next) && in_degree.get(next).copied().unwrap_or(0) > 80 {
                    continue;
                }
                if !dist.contains_key(next) {
                    let nd = d + 1;
                    dist.insert(next.clone(), nd);
                    reached_by
                        .entry(next.clone())
                        .or_default()
                        .push((s_idx, nd, cur.clone()));
                    queue.push_back((next.clone(), nd));
                }
            }
        }
    }

    // Direct 1-hop seed-to-seed links
    for i in 0..seeds.len() {
        for j in (i + 1)..seeds.len() {
            let a = &seeds[i].file_path;
            let b = &seeds[j].file_path;
            if a == b {
                connected_seed_indices.insert(i);
                connected_seed_indices.insert(j);
                direct_links.push(json!({
                    "from": seeds[i].id,
                    "to": seeds[j].id,
                    "sameFile": true,
                    "path": a,
                }));
                continue;
            }
            let key = if a <= b {
                (a.clone(), b.clone())
            } else {
                (b.clone(), a.clone())
            };
            if let Some(edges) = pair_edges.get(&key) {
                connected_seed_indices.insert(i);
                connected_seed_indices.insert(j);
                let first = &edges[0];
                direct_links.push(json!({
                    "from": seeds[i].id,
                    "to": seeds[j].id,
                    "sourceFile": first.source_file,
                    "targetFile": first.target_file,
                    "line": first.line,
                    "kind": first.kind,
                    "symbol": first.target_symbol,
                }));
            }
        }
    }

    // Score candidate bridge/intersection junctions using exact hub-attenuated IDF formula:
    // idf_score(v) = coverage(v)^2 / (sum_hops(v) * log2(2 + total_in_degree(v)))
    struct BridgeCand {
        file_path: String,
        coverage: usize,
        sum_hops: usize,
        in_deg: usize,
        idf_score: f64,
        wired_seeds: Vec<usize>,
        wire_line: u32,
        wires_summary: Vec<Value>,
        is_seed_file: bool,
    }
    let mut bridges: Vec<BridgeCand> = Vec::new();
    for (file_path, hits) in &reached_by {
        // Deduplicate by seed_idx keeping min hop
        let mut by_seed: HashMap<usize, (usize, &str)> = HashMap::new();
        for (s_idx, hops, via) in hits {
            let entry = by_seed.entry(*s_idx).or_insert((*hops, via.as_str()));
            if *hops < entry.0 {
                *entry = (*hops, via.as_str());
            }
        }
        if by_seed.len() < 2 {
            continue;
        }
        let is_seed_file = seed_files.contains(file_path);
        // If `file_path` is a seed file, only include it as a bridge if it connects >=3 seeds or non-zero hops
        let nonzero_count = by_seed.values().filter(|(h, _)| *h > 0).count();
        if is_seed_file && nonzero_count == 0 {
            continue;
        }

        let mut wired_seeds: Vec<usize> = by_seed.keys().copied().collect();
        wired_seeds.sort();
        for &si in &wired_seeds {
            connected_seed_indices.insert(si);
        }

        let coverage = wired_seeds.len();
        let sum_hops: usize = by_seed.values().map(|(h, _)| *h).sum();
        let in_deg = in_degree.get(file_path).copied().unwrap_or(0);
        let mut idf_score = ((coverage * coverage) as f64)
            / ((sum_hops.max(1) as f64) * (2.0 + in_deg as f64).log2());
        if !is_seed_file && is_script_eval_bench_path(file_path) {
            idf_score *= 0.4;
        }

        // Find concrete wiring lines inside `file_path`
        let mut wire_line: u32 = 1;
        let mut wires_summary: Vec<Value> = Vec::new();
        for &si in &wired_seeds {
            let (hops, via) = by_seed[&si];
            let key = if file_path.as_str() <= via {
                (file_path.clone(), via.to_string())
            } else {
                (via.to_string(), file_path.clone())
            };
            let edge_opt = pair_edges.get(&key).and_then(|list| {
                list.iter()
                    .find(|e| e.source_file == *file_path)
                    .or_else(|| list.first())
            });
            if let Some(edge) = edge_opt {
                if edge.source_file == *file_path && wire_line == 1 {
                    wire_line = edge.line;
                }
                wires_summary.push(json!({
                    "seed": seeds[si].id,
                    "seedLabel": seeds[si].label,
                    "hops": hops,
                    "via": via,
                    "sourceFile": edge.source_file,
                    "targetFile": edge.target_file,
                    "line": edge.line,
                    "kind": edge.kind,
                    "symbol": edge.target_symbol,
                }));
            } else {
                wires_summary.push(json!({
                    "seed": seeds[si].id,
                    "seedLabel": seeds[si].label,
                    "hops": hops,
                    "via": via,
                }));
            }
        }

        bridges.push(BridgeCand {
            file_path: file_path.clone(),
            coverage,
            sum_hops,
            in_deg,
            idf_score,
            wired_seeds,
            wire_line,
            wires_summary,
            is_seed_file,
        });
    }

    bridges.sort_by(|a, b| {
        a.is_seed_file
            .cmp(&b.is_seed_file)
            .then_with(|| b.coverage.cmp(&a.coverage))
            .then_with(|| b.idf_score.partial_cmp(&a.idf_score).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.sum_hops.cmp(&b.sum_hops))
            .then_with(|| a.file_path.cmp(&b.file_path))
    });

    // Prefer non-seed bridge junctions first, then seed-as-bridge if fewer than 5
    let top_bridges: Vec<Value> = bridges
        .into_iter()
        .take(5)
        .map(|b| {
            let wired_ids: Vec<&str> = b.wired_seeds.iter().map(|&i| seeds[i].id.as_str()).collect();
            json!({
                "path": b.file_path,
                "line": b.wire_line,
                "coverage": b.coverage,
                "sumHops": b.sum_hops,
                "inDegree": b.in_deg,
                "idfScore": ((b.idf_score * 1000.0).round() / 1000.0),
                "wires": wired_ids,
                "isSeedFile": b.is_seed_file,
                "details": b.wires_summary,
            })
        })
        .collect();

    let unindexed_seeds: Vec<&str> = seeds
        .iter()
        .enumerate()
        .filter(|(idx, s)| {
            !connected_seed_indices.contains(idx)
                && (unindexed_seed_files.contains(&s.file_path)
                    || total_db_edges == 0)
        })
        .map(|(_, s)| s.id.as_str())
        .collect();
    let unindexed_set: HashSet<&str> = unindexed_seeds.iter().copied().collect();
    let disjoint_seeds: Vec<&str> = seeds
        .iter()
        .enumerate()
        .filter(|(idx, s)| !connected_seed_indices.contains(idx) && !unindexed_set.contains(s.id.as_str()))
        .map(|(_, s)| s.id.as_str())
        .collect();

    // Resolve exact symbol startLine..endLine from `nodes` so seed islands jump straight
    // to the symbol declaration instead of file L1..4 imports.
    let mut seed_locations = serde_json::Map::new();
    if let Ok(mut sym_stmt) = conn.prepare(
        "SELECT start_line, end_line
         FROM nodes
         WHERE file_path = ?1
           AND kind != 'file'
           AND (name = ?2 OR qualified_name = ?2 OR name = ?3)
         ORDER BY
           CASE WHEN qualified_name = ?2 THEN 0 WHEN name = ?2 THEN 1 ELSE 2 END,
           is_exported DESC,
           start_line ASC
         LIMIT 1",
    ) {
        for s in &seeds {
            let Some(ref sym) = s.symbol else {
                continue;
            };
            let leaf = sym.rsplit_once('.').map_or(sym.as_str(), |(_, m)| m);
            if let Ok((sl, el)) = sym_stmt.query_row(
                params![s.file_path, sym, leaf],
                |r| Ok((r.get::<_, i64>(0)? as u32, r.get::<_, i64>(1)? as u32)),
            ) {
                if sl >= 1 {
                    seed_locations.insert(
                        s.id.clone(),
                        json!({
                            "startLine": sl,
                            "endLine": el.max(sl),
                        }),
                    );
                }
            }
        }
    }

    Ok(json!({
        "ready": true,
        "seedCount": seeds.len(),
        "bridges": top_bridges,
        "directLinks": direct_links,
        "disjointSeeds": disjoint_seeds,
        "unindexedSeeds": unindexed_seeds,
        "seedLocations": seed_locations,
        "elapsedMs": started.elapsed().as_millis() as u64,
    }))
}

pub(crate) fn query_file_neighbors(
    conn: &Connection,
    canonical_root: &Path,
    args: &Value,
) -> Result<Value, String> {
    let raw_paths: Vec<String> = args
        .get("paths")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|p| normalize_rel_prefix(p, canonical_root))
                .filter(|p| !p.is_empty())
                .take(80)
                .collect()
        })
        .unwrap_or_default();
    let mut neighbors = serde_json::Map::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT source_file, target_file FROM edges WHERE (source_file = ?1 OR target_file = ?1) AND target_file != '@contract' LIMIT 400",
    ) {
        for rel in raw_paths {
            let mut set: HashSet<String> = HashSet::new();
            if let Ok(rows) = stmt.query_map(params![&rel], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            }) {
                for (sf, tf) in rows.flatten() {
                    let other = if sf == rel { tf } else { sf };
                    if !other.is_empty() && other != rel {
                        set.insert(other);
                    }
                }
            }
            let mut list: Vec<String> = set.into_iter().collect();
            list.sort();
            neighbors.insert(rel, json!(list));
        }
    }
    Ok(json!({
        "ready": true,
        "neighbors": neighbors,
    }))
}

// ===========================================================================
// 3. Plain-English Concept -> Connected Cluster Pinning (`op: "concept_cluster"`)
// ===========================================================================

#[derive(Clone)]
struct ConceptCandidate {
    node_id: String,
    file_path: String,
    kind: String,
    name: String,
    qualified_name: String,
    signature: String,
    is_exported: bool,
    start_line: u32,
    end_line: u32,
    authority: f64,
    role: String,
    content_hash: String,
    bm25_score: f64,
    bm25_rank: Option<usize>,
    matched_terms: usize,
    cosine: Option<f64>,
    cosine_rank: Option<usize>,
    pool: &'static str,
    rrf_score: f64,
}

fn ensure_fts_populated_if_needed(db_path: &Path) {
    let writer_lock = graph_writer_mutex(db_path);
    // Never block an interactive read query behind an in-flight background `graph_sync` write lock!
    let Ok(_writer_guard) = writer_lock.try_lock() else {
        return;
    };
    let Ok(mut conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1_000));
    let _ = conn.execute_batch("PRAGMA mmap_size = 0; PRAGMA wal_autocheckpoint = 1000;");
    enable_persist_wal(&conn);
    let _ = conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS node_vectors (
            node_id TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL,
            recipe TEXT NOT NULL,
            vec BLOB NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
            node_id UNINDEXED,
            file_path,
            name,
            qualified_name,
            signature,
            tokens
        );",
    );
    let fts_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM nodes_fts", [], |r| r.get(0))
        .unwrap_or(0);
    let node_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM nodes WHERE kind != 'file'", [], |r| r.get(0))
        .unwrap_or(0);
    let fts_complete: bool = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'nodes_fts_complete'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .as_deref()
        == Some(NODES_FTS_VERSION);
    if fts_complete && fts_count == node_count {
        return;
    }
    if node_count == 0 {
        if fts_count > 0 {
            let _ = conn.execute("DELETE FROM nodes_fts", []);
        }
        let _ = conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('nodes_fts_complete', ?1)",
            params![NODES_FTS_VERSION],
        );
        return;
    }
    let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) else {
        return;
    };
    let tx_fts_count: i64 = tx
        .query_row("SELECT COUNT(*) FROM nodes_fts", [], |r| r.get(0))
        .unwrap_or(0);
    let tx_node_count: i64 = tx
        .query_row("SELECT COUNT(*) FROM nodes WHERE kind != 'file'", [], |r| r.get(0))
        .unwrap_or(0);
    let tx_fts_complete: bool = tx
        .query_row(
            "SELECT value FROM meta WHERE key = 'nodes_fts_complete'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .as_deref()
        == Some(NODES_FTS_VERSION);
    if tx_fts_complete && tx_fts_count == tx_node_count {
        return;
    }
    let _ = tx.execute("DELETE FROM nodes_fts", []);
    let mut edges_by_file: HashMap<String, Vec<(u32, String)>> = HashMap::new();
    {
        if let Ok(mut estmt) = tx.prepare(
            "SELECT source_file, line, target_symbol FROM edges
             WHERE target_symbol != ''
             ORDER BY source_file, line ASC",
        ) {
            if let Ok(rows) = estmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            }) {
                for (sf, line, sym) in rows.flatten() {
                    edges_by_file
                        .entry(sf)
                        .or_default()
                        .push((line.max(0) as u32, sym));
                }
            }
        }
    }
    let edges_by_file_ref: HashMap<&str, Vec<(u32, &str)>> = edges_by_file
        .iter()
        .map(|(fp, list)| (fp.as_str(), list.iter().map(|(l, s)| (*l, s.as_str())).collect()))
        .collect();
    let mut rows_to_insert: Vec<(String, String, String, String, String, String)> = Vec::new();
    {
        if let Ok(mut stmt) = tx.prepare(
            "SELECT id, file_path, kind, name, qualified_name, signature, start_line, end_line FROM nodes WHERE kind != 'file'",
        ) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, i64>(7)?,
                ))
            }) {
                for (id, fp, kind, name, qname, sig, sl, el) in rows.flatten() {
                    let callees: Vec<&str> = if matches!(kind.as_str(), "function" | "method") {
                        edges_by_file_ref
                            .get(fp.as_str())
                            .map(|list| {
                                collect_callee_symbols_in_range(
                                    list,
                                    sl.max(1) as u32,
                                    el.max(sl).max(1) as u32,
                                    &name,
                                )
                            })
                            .unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    let toks = build_node_fts_tokens_with_callees(&fp, &name, &qname, &sig, &callees);
                    rows_to_insert.push((id, fp, name, qname, sig, toks));
                }
            }
        }
    }
    if let Ok(mut ins) = tx.prepare(
        "INSERT INTO nodes_fts (node_id, file_path, name, qualified_name, signature, tokens)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    ) {
        for (id, fp, name, qname, sig, toks) in rows_to_insert {
            let _ = ins.execute(params![id, fp, name, qname, sig, toks]);
        }
    }
    let _ = tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('nodes_fts_complete', ?1)",
        params![NODES_FTS_VERSION],
    );
    let _ = tx.commit();
}

fn cache_node_vectors(db_path: &Path, entries: &[(String, String, Vec<f32>)], recipe: &str) {
    if entries.is_empty() {
        return;
    }
    let writer_lock = graph_writer_mutex(db_path);
    // Vector caching is best-effort; never stall an interactive read query on an active writer lock.
    let Ok(_writer_guard) = writer_lock.try_lock() else {
        return;
    };
    let Ok(mut conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_millis(800));
    let _ = conn.execute_batch("PRAGMA mmap_size = 0; PRAGMA wal_autocheckpoint = 1000;");
    enable_persist_wal(&conn);
    let _ = conn.execute(
        "CREATE TABLE IF NOT EXISTS node_vectors (
            node_id TEXT PRIMARY KEY,
            content_hash TEXT NOT NULL,
            recipe TEXT NOT NULL,
            vec BLOB NOT NULL
        )",
        [],
    );
    let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) else {
        return;
    };
    if let Ok(mut ins) = tx.prepare(
        "INSERT OR REPLACE INTO node_vectors (node_id, content_hash, recipe, vec)
         VALUES (?1, ?2, ?3, ?4)",
    ) {
        for (nid, chash, vec) in entries {
            let mut blob = Vec::with_capacity(vec.len() * 4);
            for &v in vec {
                blob.extend_from_slice(&v.to_le_bytes());
            }
            let _ = ins.execute(params![nid, chash, recipe, blob]);
        }
    }
    let _ = tx.commit();
}

pub(crate) fn query_concept_cluster(
    conn: &Connection,
    db_path: &Path,
    canonical_root: &Path,
    args: &Value,
    context: Option<&OperationContext>,
) -> Result<Value, String> {
    let started = Instant::now();
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "concept_cluster requires a non-empty 'query' string".to_string())?;
    let scope_prefix = args
        .get("scope")
        .and_then(Value::as_str)
        .map(|s| normalize_rel_prefix(s, canonical_root))
        .unwrap_or_default();
    let max_cluster_nodes = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(4)
        .clamp(2, 6) as usize;

    let query_tokens: Vec<String> = {
        let mut seen = HashSet::new();
        split_identifier_tokens(query)
            .into_iter()
            .filter(|t| t.len() >= 2 && !STOP_WORDS.contains(&t.as_str()) && seen.insert(t.clone()))
            .collect()
    };

    // Ensure `nodes_fts` + `node_vectors` exist on warm pre-Wave3A DBs lazily (+0ms during graph_sync!)
    let has_fts_table: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='nodes_fts'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0;
    let fts_in_sync: bool = if has_fts_table {
        let fts_complete = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'nodes_fts_complete'",
                [],
                |r| r.get::<_, String>(0),
            )
            .ok()
            .as_deref()
            == Some(NODES_FTS_VERSION);
        if !fts_complete {
            false
        } else {
            let fts_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM nodes_fts", [], |r| r.get(0))
                .unwrap_or(0);
            let node_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM nodes WHERE kind != 'file'", [], |r| r.get(0))
                .unwrap_or(0);
            fts_count == node_count
        }
    } else {
        false
    };
    if !fts_in_sync {
        ensure_fts_populated_if_needed(db_path);
    }

    // Re-open reader after lazy backfill if needed so we see newly created tables cleanly
    let owned_conn = if !fts_in_sync {
        open_graph_reader(db_path).ok().flatten()
    } else {
        None
    };
    let rconn: &Connection = owned_conn.as_ref().unwrap_or(conn);

    let matches_scope = |fp: &str| -> bool {
        scope_prefix.is_empty() || fp == scope_prefix || fp.starts_with(&format!("{scope_prefix}/"))
    };

    let mut candidates: HashMap<String, ConceptCandidate> = HashMap::new();
    let mut pool_a_ids: Vec<(String, f64)> = Vec::new();

    // ---- Pool A (<= 70): FTS5 BM25F over `nodes_fts` ----
    if !query_tokens.is_empty() {
        let mut fts_terms: Vec<String> = Vec::new();
        let mut seen_fts: HashSet<String> = HashSet::new();
        for t in query_tokens.iter().take(12) {
            let clean = t.replace('"', "");
            if seen_fts.insert(clean.clone()) {
                fts_terms.push(format!("\"{clean}\"*"));
            }
            if clean.len() >= 5 && clean.ends_with('s') && !clean.ends_with("ss") {
                let stem = clean.trim_end_matches('s');
                if stem.len() >= 4 && seen_fts.insert(stem.to_string()) {
                    fts_terms.push(format!("\"{stem}\"*"));
                }
            }
        }
        let fts_expr = fts_terms.join(" OR ");
        let fts_sql = "SELECT n.id, n.file_path, n.kind, n.name, n.qualified_name, n.signature,
                              n.is_exported, n.start_line, n.end_line, n.authority,
                              COALESCE(f.role, 'prod'), COALESCE(f.content_hash, ''),
                              bm25(nodes_fts, 0.0, 1.5, 4.0, 3.5, 1.5, 2.5) AS bm,
                              nodes_fts.tokens
                       FROM nodes_fts
                       JOIN nodes n ON n.id = nodes_fts.node_id
                       LEFT JOIN files f ON f.path = n.file_path
                       WHERE nodes_fts MATCH ?1
                       ORDER BY bm ASC
                       LIMIT 450";
        if let Ok(mut stmt) = rconn.prepare(fts_sql) {
            if let Ok(rows) = stmt.query_map(params![fts_expr], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, f64>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                    r.get::<_, f64>(12)?,
                    r.get::<_, String>(13)?,
                ))
            }) {
                let raw_rows: Vec<_> = rows
                    .flatten()
                    .filter(|(_, fp, kind, ..)| matches_scope(fp) && kind != "file")
                    .collect();
                // Compute per-token document frequency inside the candidate pool so domain-specific
                // tokens (`studio`, `choice`, `option`, `url`) outweigh generic tokens (`query`, `params`, `sync`).
                let mut token_df: HashMap<&str, usize> = HashMap::new();
                let row_toks: Vec<HashSet<String>> = raw_rows
                    .iter()
                    .map(|(_, fp, _, name, qname, sig, _, _, _, _, _, _, _, fts_tokens)| {
                        let set: HashSet<String> = split_identifier_tokens(&format!("{name} {qname} {fp} {sig} {fts_tokens}"))
                            .into_iter()
                            .collect();
                        for qt in &query_tokens {
                            if set.contains(qt) || set.iter().any(|st| st.starts_with(qt.as_str()) || qt.starts_with(st.as_str())) {
                                *token_df.entry(qt.as_str()).or_insert(0) += 1;
                            }
                        }
                        set
                    })
                    .collect();
                let pool_n = (raw_rows.len().max(1)) as f64;
                for ((id, fp, kind, name, qname, sig, is_exp, sl, el, auth, role, chash, bm, _fts_tokens), all_toks) in raw_rows.into_iter().zip(row_toks.into_iter()) {
                    let name_path_toks: HashSet<String> = split_identifier_tokens(&format!("{name} {qname} {fp}")).into_iter().collect();
                    let mut idf_sum = 0.0_f64;
                    let mut matched_terms = 0usize;
                    for qt in &query_tokens {
                        let qt_stem = if qt.len() >= 5 && qt.ends_with('s') && !qt.ends_with("ss") {
                            Some(qt.trim_end_matches('s'))
                        } else {
                            None
                        };
                        let in_name_path = name_path_toks.contains(qt)
                            || qt_stem.is_some_and(|st| name_path_toks.contains(st))
                            || name_path_toks.iter().any(|st| st.len() >= 4 && qt.len() >= 4 && (st.starts_with(qt.as_str()) || qt.starts_with(st.as_str())));
                        let in_sig = !in_name_path
                            && (all_toks.contains(qt)
                                || qt_stem.is_some_and(|st| all_toks.contains(st))
                                || all_toks.iter().any(|st| st.len() >= 4 && qt.len() >= 4 && (st.starts_with(qt.as_str()) || qt.starts_with(st.as_str()))));
                        if in_name_path || in_sig {
                            let df = token_df.get(qt.as_str()).copied().unwrap_or(1) as f64;
                            let idf = ((pool_n + 1.0) / (df + 1.0)).ln() + 1.0;
                            idf_sum += if in_name_path { idf * 1.4 } else { idf * 0.6 };
                            matched_terms += 1;
                        }
                    }
                    let coverage = (matched_terms as f64) / (query_tokens.len().max(1) as f64);
                    // SQLite bm25 is negative (more negative = better)
                    let mut lex_score = (-bm).max(0.01) * 0.35 + idf_sum * (0.7 + 1.8 * coverage);
                    if matches!(kind.as_str(), "function" | "method") {
                        lex_score *= 1.35;
                    } else if kind == "class" {
                        lex_score *= 1.15;
                    } else if matches!(kind.as_str(), "interface" | "type") {
                        lex_score *= 0.80;
                    } else if kind == "field" {
                        lex_score *= 0.70;
                    }
                    if is_test_role_or_path(&role, &fp) {
                        lex_score *= 0.45;
                    }
                    if is_exp != 0 {
                        lex_score *= 1.15;
                    }
                    pool_a_ids.push((id.clone(), lex_score));
                    candidates.entry(id.clone()).or_insert(ConceptCandidate {
                        node_id: id,
                        file_path: fp,
                        kind,
                        name,
                        qualified_name: qname,
                        signature: sig,
                        is_exported: is_exp != 0,
                        start_line: sl.max(1) as u32,
                        end_line: el.max(sl).max(1) as u32,
                        authority: auth,
                        role,
                        content_hash: chash,
                        bm25_score: lex_score,
                        bm25_rank: None,
                        matched_terms,
                        cosine: None,
                        cosine_rank: None,
                        pool: "A",
                        rrf_score: 0.0,
                    });
                }
            }
        }
    }

    // Sort Pool A and keep top 70
    pool_a_ids.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    pool_a_ids.truncate(70);
    let pool_a_set: HashSet<String> = pool_a_ids.iter().map(|(id, _)| id.clone()).collect();
    candidates.retain(|id, _| pool_a_set.contains(id));
    for (rank, (id, score)) in pool_a_ids.iter().enumerate() {
        if let Some(c) = candidates.get_mut(id) {
            c.bm25_score = *score;
            c.bm25_rank = Some(rank + 1);
        }
    }
    let pool_a_count = pool_a_ids.len();

    // ---- Pool B (<= 35): 1-hop graph neighbors of Pool A top 12 ----
    let mut pool_b_added = 0usize;
    if !pool_a_ids.is_empty() {
        let top_seeds: Vec<String> = pool_a_ids.iter().take(12).map(|(id, _)| id.clone()).collect();
        let mut neighbor_node_ids: Vec<String> = Vec::new();
        let mut seen_nb: HashSet<String> = candidates.keys().cloned().collect();
        if let (Ok(mut out_stmt), Ok(mut in_stmt)) = (
            rconn.prepare("SELECT target_id FROM edges WHERE source_id = ?1 LIMIT 12"),
            rconn.prepare("SELECT source_id FROM edges WHERE target_id = ?1 LIMIT 12"),
        ) {
            for sid in &top_seeds {
                for stmt in [&mut out_stmt, &mut in_stmt] {
                    if let Ok(rows) = stmt.query_map(params![sid], |r| r.get::<_, String>(0)) {
                        for nid in rows.flatten() {
                            if !nid.starts_with("file:") && seen_nb.insert(nid.clone()) {
                                neighbor_node_ids.push(nid);
                            }
                        }
                    }
                }
            }
        }
        if let Ok(mut node_stmt) = rconn.prepare(
            "SELECT n.id, n.file_path, n.kind, n.name, n.qualified_name, n.signature,
                    n.is_exported, n.start_line, n.end_line, n.authority,
                    COALESCE(f.role, 'prod'), COALESCE(f.content_hash, '')
             FROM nodes n LEFT JOIN files f ON f.path = n.file_path
             WHERE n.id = ?1 AND n.kind != 'file'",
        ) {
            for nid in neighbor_node_ids {
                if pool_b_added >= 35 || candidates.len() >= 105 {
                    break;
                }
                if let Ok((id, fp, kind, name, qname, sig, is_exp, sl, el, auth, role, chash)) =
                    node_stmt.query_row(params![nid], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, String>(5)?,
                            r.get::<_, i64>(6)?,
                            r.get::<_, i64>(7)?,
                            r.get::<_, i64>(8)?,
                            r.get::<_, f64>(9)?,
                            r.get::<_, String>(10)?,
                            r.get::<_, String>(11)?,
                        ))
                    })
                {
                    if !matches_scope(&fp) || is_test_role_or_path(&role, &fp) {
                        continue;
                    }
                    candidates.insert(
                        id.clone(),
                        ConceptCandidate {
                            node_id: id,
                            file_path: fp,
                            kind,
                            name,
                            qualified_name: qname,
                            signature: sig,
                            is_exported: is_exp != 0,
                            start_line: sl.max(1) as u32,
                            end_line: el.max(sl).max(1) as u32,
                            authority: auth,
                            role,
                            content_hash: chash,
                            bm25_score: 0.0,
                            bm25_rank: None,
                            matched_terms: 0,
                            cosine: None,
                            cosine_rank: None,
                            pool: "B",
                            rrf_score: 0.0,
                        },
                    );
                    pool_b_added += 1;
                }
            }
        }
    }

    // ---- Pool C (<= 22): HITS authority hubs in scope ----
    let mut pool_c_added = 0usize;
    {
        let hub_sql = "SELECT n.id, n.file_path, n.kind, n.name, n.qualified_name, n.signature,
                              n.is_exported, n.start_line, n.end_line, n.authority,
                              COALESCE(f.role, 'prod'), COALESCE(f.content_hash, '')
                       FROM nodes n LEFT JOIN files f ON f.path = n.file_path
                       WHERE n.kind != 'file' AND n.is_exported = 1 AND COALESCE(f.role, 'prod') = 'prod'
                       ORDER BY n.authority DESC, n.id ASC
                       LIMIT 80";
        if let Ok(mut stmt) = rconn.prepare(hub_sql) {
            if let Ok(rows) = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, i64>(6)?,
                    r.get::<_, i64>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, f64>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, String>(11)?,
                ))
            }) {
                for (id, fp, kind, name, qname, sig, is_exp, sl, el, auth, role, chash) in rows.flatten() {
                    if pool_c_added >= 22 || candidates.len() >= 127 {
                        break;
                    }
                    if !matches_scope(&fp) || candidates.contains_key(&id) || is_test_role_or_path(&role, &fp) {
                        continue;
                    }
                    candidates.insert(
                        id.clone(),
                        ConceptCandidate {
                            node_id: id,
                            file_path: fp,
                            kind,
                            name,
                            qualified_name: qname,
                            signature: sig,
                            is_exported: is_exp != 0,
                            start_line: sl.max(1) as u32,
                            end_line: el.max(sl).max(1) as u32,
                            authority: auth,
                            role,
                            content_hash: chash,
                            bm25_score: 0.0,
                            bm25_rank: None,
                            matched_terms: 0,
                            cosine: None,
                            cosine_rank: None,
                            pool: "C",
                            rrf_score: 0.0,
                        },
                    );
                    pool_c_added += 1;
                }
            }
        }
    }

    if candidates.is_empty() {
        return Ok(json!({
            "ready": true,
            "query": query,
            "usedSemantic": false,
            "lowConfidence": true,
            "candidateCount": 0,
            "poolCounts": { "a": 0, "b": 0, "c": 0 },
            "clusters": [],
            "elapsedMs": started.elapsed().as_millis() as u64,
        }));
    }

    // ---- Semantic Batch Encoding (`potion-code-16M-v2`) with lazy `node_vectors` cache ----
    let mut used_semantic = false;
    let mut max_cosine: f64 = 0.0;
    let mut vec_cache_hits = 0usize;
    let mut vec_newly_encoded = 0usize;
    let candidate_ids: Vec<String> = candidates.keys().take(127).cloned().collect();

    if let (Some(model_dir), Some(op_ctx)) = (semantic::discover_local_model_dir(), context) {
        let vec_recipe = format!("{}:callees-v1", semantic::recipe());
        let recipe = vec_recipe.as_str();
        let mut cached_vecs: HashMap<String, Vec<f32>> = HashMap::new();
        if let Ok(mut stmt) = rconn.prepare(
            "SELECT content_hash, recipe, vec FROM node_vectors WHERE node_id = ?1",
        ) {
            for nid in &candidate_ids {
                let expected_hash = &candidates[nid].content_hash;
                if let Ok((chash, rec, blob)) = stmt.query_row(params![nid], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Vec<u8>>(2)?,
                    ))
                }) {
                    if chash == *expected_hash && rec == recipe {
                        if let Ok(vec) = semantic::decode_vector(&blob) {
                            cached_vecs.insert(nid.clone(), vec);
                            vec_cache_hits += 1;
                        }
                    }
                }
            }
        }

        let uncached_ids: Vec<String> = candidate_ids
            .iter()
            .filter(|id| !cached_vecs.contains_key(*id))
            .cloned()
            .collect();

        // Single batch: [query, ...uncached_candidates] (<= 128 total!)
        let mut batch_texts: Vec<String> = Vec::with_capacity(1 + uncached_ids.len());
        batch_texts.push(query.to_string());
        let mut callee_stmt = rconn
            .prepare(
                "SELECT target_symbol FROM edges
                 WHERE source_file = ?1 AND line BETWEEN ?2 AND ?3 AND target_symbol != ''
                 ORDER BY line ASC",
            )
            .ok();
        for nid in &uncached_ids {
            let c = &candidates[nid];
            let mut repr = format!(
                "{} {} {} {}",
                c.file_path,
                c.kind,
                c.qualified_name,
                c.signature.trim()
            );
            if matches!(c.kind.as_str(), "function" | "method") {
                if let Some(ref mut cstmt) = callee_stmt {
                    if let Ok(rows) = cstmt.query_map(
                        params![c.file_path, i64::from(c.start_line), i64::from(c.end_line)],
                        |r| r.get::<_, String>(0),
                    ) {
                        let mut seen_callees: HashSet<String> = HashSet::new();
                        let mut added = 0usize;
                        for sym in rows.flatten() {
                            if sym.is_empty() || sym == c.name || !seen_callees.insert(sym.clone()) {
                                continue;
                            }
                            repr.push(' ');
                            repr.push_str(&sym);
                            added += 1;
                            if added >= MAX_CALLEE_IDENTIFIERS {
                                break;
                            }
                        }
                    }
                }
            }
            if repr.len() > 512 {
                let mut end = 512;
                while end > 0 && !repr.is_char_boundary(end) {
                    end -= 1;
                }
                repr.truncate(end);
            }
            batch_texts.push(repr);
        }

        if let Ok(vecs) = semantic::encode(&model_dir, &batch_texts, op_ctx) {
            if let Some(q_vec) = vecs.first() {
                used_semantic = true;
                let mut to_cache: Vec<(String, String, Vec<f32>)> = Vec::new();
                for (idx, nid) in uncached_ids.iter().enumerate() {
                    if let Some(c_vec) = vecs.get(idx + 1) {
                        let chash = candidates[nid].content_hash.clone();
                        to_cache.push((nid.clone(), chash, c_vec.clone()));
                        cached_vecs.insert(nid.clone(), c_vec.clone());
                        vec_newly_encoded += 1;
                    }
                }
                if !to_cache.is_empty() {
                    cache_node_vectors(db_path, &to_cache, recipe);
                }
                let mut cos_list: Vec<(String, f64)> = Vec::new();
                for nid in &candidate_ids {
                    if let Some(c_vec) = cached_vecs.get(nid) {
                        let dot: f64 = q_vec
                            .iter()
                            .zip(c_vec.iter())
                            .map(|(&a, &b)| f64::from(a) * f64::from(b))
                            .sum();
                        if dot > max_cosine {
                            max_cosine = dot;
                        }
                        cos_list.push((nid.clone(), dot));
                    }
                }
                cos_list.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
                for (rank, (nid, cos)) in cos_list.into_iter().enumerate() {
                    if let Some(c) = candidates.get_mut(&nid) {
                        c.cosine = Some(cos);
                        c.cosine_rank = Some(rank + 1);
                    }
                }
            }
        }
    }

    // ---- RRF(BM25F, cosine) scoring ----
    let rrf_k = 40.0;
    for c in candidates.values_mut() {
        let bm_part = c.bm25_rank.map_or(0.0, |r| 1.0 / (rrf_k + r as f64));
        let sem_part = c.cosine_rank.map_or(0.0, |r| {
            let cos = c.cosine.unwrap_or(0.0).max(0.0);
            (1.25 / (rrf_k + r as f64)) * (0.35 + 1.45 * cos)
        });
        let auth_bonus = (c.authority.min(2.0)) * 0.002;
        let mut score = bm_part + sem_part + auth_bonus;
        if matches!(c.kind.as_str(), "function" | "method") {
            score *= 1.35;
        } else if c.kind == "class" {
            score *= 1.15;
        } else if matches!(c.kind.as_str(), "interface" | "type") {
            score *= 0.80;
        } else if c.kind == "field" {
            score *= 0.70;
        }
        if is_test_role_or_path(&c.role, &c.file_path) {
            score *= 0.45;
        }
        if c.is_exported {
            score *= 1.08;
        }
        c.rrf_score = score;
    }

    let mut ranked: Vec<ConceptCandidate> = candidates.into_values().collect();
    ranked.sort_by(|a, b| {
        b.rrf_score
            .partial_cmp(&a.rrf_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.file_path.cmp(&b.file_path))
            .then_with(|| a.start_line.cmp(&b.start_line))
    });
    let top_pool: Vec<ConceptCandidate> = ranked.into_iter().take(24).collect();
    let top_files: HashSet<&str> = top_pool.iter().map(|c| c.file_path.as_str()).collect();
    let top_node_ids: HashSet<&str> = top_pool.iter().map(|c| c.node_id.as_str()).collect();

    // ---- Pairwise mutual-edge graph between top-24 candidates ----
    let mut file_adj: HashMap<String, HashSet<String>> = HashMap::new();
    let mut node_adj: HashMap<String, HashSet<String>> = HashMap::new();
    let mut node_edge_labels: HashMap<(String, String), String> = HashMap::new();
    let mut file_edge_labels: HashMap<(String, String), String> = HashMap::new();
    if let Ok(mut stmt) = rconn.prepare(
        "SELECT source_id, target_id, source_file, target_file, kind, line FROM edges WHERE source_file = ?1",
    ) {
        for fp in &top_files {
            if let Ok(rows) = stmt.query_map(params![*fp], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)? as u32,
                ))
            }) {
                for (sid, tid, sf, tf, kind, line) in rows.flatten() {
                    if top_files.contains(tf.as_str()) && sf != tf {
                        file_adj.entry(sf.clone()).or_default().insert(tf.clone());
                        file_adj.entry(tf.clone()).or_default().insert(sf.clone());
                        let key = if sf <= tf { (sf.clone(), tf.clone()) } else { (tf.clone(), sf.clone()) };
                        file_edge_labels.entry(key).or_insert_with(|| format!("{kind}@L{line}"));
                    }
                    if top_node_ids.contains(sid.as_str()) && top_node_ids.contains(tid.as_str()) && sid != tid {
                        node_adj.entry(sid.clone()).or_default().insert(tid.clone());
                        node_adj.entry(tid.clone()).or_default().insert(sid.clone());
                        node_edge_labels.entry((sid.clone(), tid.clone())).or_insert_with(|| format!("{kind}@L{line}"));
                    }
                }
            }
        }
    }

    // Build connected clusters anchored at top candidates, scored by RRF + mutual-edge cohesion
    struct Cluster {
        members: Vec<usize>,
        internal_edges: usize,
        score: f64,
        links: Vec<Value>,
    }
    let mut candidate_clusters: Vec<Cluster> = Vec::new();
    let mut used_signatures: HashSet<Vec<String>> = HashSet::new();

    for seed_idx in 0..top_pool.len().min(8) {
        let mut members: Vec<usize> = vec![seed_idx];
        let mut files_used: HashMap<&str, (usize, bool, bool)> = HashMap::new();
        let seed_is_fn = matches!(top_pool[seed_idx].kind.as_str(), "function" | "method");
        files_used.insert(top_pool[seed_idx].file_path.as_str(), (1, seed_is_fn, !seed_is_fn));

        // First pull directly connected peers (node-level or file-level edge)
        let mut connected_cands: Vec<(usize, f64)> = Vec::new();
        for (j, cand) in top_pool.iter().enumerate() {
            if j == seed_idx {
                continue;
            }
            let same_file = cand.file_path == top_pool[seed_idx].file_path;
            let direct_node = node_adj
                .get(&top_pool[seed_idx].node_id)
                .is_some_and(|s| s.contains(&cand.node_id));
            let direct_file = file_adj
                .get(&top_pool[seed_idx].file_path)
                .is_some_and(|s| s.contains(&cand.file_path));
            if direct_node || direct_file || same_file {
                let bonus = if direct_node { 1.45 } else if direct_file { 1.25 } else { 0.85 };
                connected_cands.push((j, cand.rrf_score * bonus));
            }
        }
        connected_cands.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        for (j, _) in connected_cands {
            if members.len() >= max_cluster_nodes {
                break;
            }
            let fp = top_pool[j].file_path.as_str();
            let cand_is_fn = matches!(top_pool[j].kind.as_str(), "function" | "method");
            let (count, has_fn, has_non_fn) = files_used.get(fp).copied().unwrap_or((0, false, false));
            // Allow up to 3 nodes per file when a function/method and types coexist; cap homogeneous kinds at 2.
            let will_mix = (has_fn || cand_is_fn) && (has_non_fn || !cand_is_fn);
            let max_for_file = if will_mix { 3 } else { 2 };
            if count >= max_for_file {
                continue;
            }
            files_used.insert(fp, (count + 1, has_fn || cand_is_fn, has_non_fn || !cand_is_fn));
            members.push(j);
        }

        // Compute internal mutual edges & cluster cohesion score
        let mut internal_edges = 0usize;
        let mut links: Vec<Value> = Vec::new();
        for a_i in 0..members.len() {
            for b_i in (a_i + 1)..members.len() {
                let a = &top_pool[members[a_i]];
                let b = &top_pool[members[b_i]];
                let n_edge = node_adj.get(&a.node_id).is_some_and(|s| s.contains(&b.node_id));
                let f_edge = file_adj.get(&a.file_path).is_some_and(|s| s.contains(&b.file_path));
                if n_edge || f_edge {
                    internal_edges += 1;
                    let lbl = if let Some(l) = node_edge_labels
                        .get(&(a.node_id.clone(), b.node_id.clone()))
                        .or_else(|| node_edge_labels.get(&(b.node_id.clone(), a.node_id.clone())))
                    {
                        l.clone()
                    } else {
                        let key = if a.file_path <= b.file_path {
                            (a.file_path.clone(), b.file_path.clone())
                        } else {
                            (b.file_path.clone(), a.file_path.clone())
                        };
                        file_edge_labels.get(&key).cloned().unwrap_or_else(|| "edge".into())
                    };
                    links.push(json!({
                        "from": a.qualified_name,
                        "to": b.qualified_name,
                        "edge": lbl,
                    }));
                }
            }
        }
        let rrf_sum: f64 = members.iter().map(|&idx| top_pool[idx].rrf_score).sum();
        let cohesion = (internal_edges as f64) * 0.012;
        let cluster_score = rrf_sum / (members.len() as f64).sqrt() + cohesion;

        let mut sig_files: Vec<String> = members
            .iter()
            .map(|&idx| top_pool[idx].node_id.clone())
            .collect();
        sig_files.sort();
        if used_signatures.insert(sig_files) {
            candidate_clusters.push(Cluster {
                members,
                internal_edges,
                score: cluster_score,
                links,
            });
        }
    }

    candidate_clusters.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.internal_edges.cmp(&a.internal_edges))
    });

    // Pick top-1 cluster, plus distinct top-2 cluster if margin < 0.15
    let mut selected_clusters: Vec<&Cluster> = Vec::new();
    let mut best_margin: f64 = 1.0;
    if let Some(first) = candidate_clusters.first() {
        selected_clusters.push(first);
        let first_nodes: HashSet<usize> = first.members.iter().copied().collect();
        for other in candidate_clusters.iter().skip(1) {
            let overlap = other.members.iter().filter(|m| first_nodes.contains(m)).count();
            if overlap * 2 >= other.members.len() {
                continue;
            }
            let margin = if first.score > 0.0 {
                (first.score - other.score) / first.score
            } else {
                1.0
            };
            best_margin = margin;
            if margin < 0.15 {
                selected_clusters.push(other);
            }
            break;
        }
    }

    let max_lexical_hits: usize = selected_clusters
        .first()
        .map(|cl| {
            cl.members
                .iter()
                .map(|&idx| top_pool[idx].matched_terms)
                .max()
                .unwrap_or(0)
        })
        .unwrap_or(0);
    let min_lexical_required = if query_tokens.len() >= 2 { 2 } else { 1 };
    let has_confident_signal =
        (used_semantic && max_cosine >= 0.42) || max_lexical_hits >= min_lexical_required;
    let low_confidence = selected_clusters.is_empty() || !has_confident_signal;

    let clusters_json: Vec<Value> = selected_clusters
        .into_iter()
        .map(|cl| {
            let nodes_val: Vec<Value> = cl
                .members
                .iter()
                .map(|&idx| {
                    let c = &top_pool[idx];
                    json!({
                        "nodeId": c.node_id,
                        "path": c.file_path,
                        "kind": c.kind,
                        "name": c.name,
                        "qualifiedName": c.qualified_name,
                        "signature": c.signature,
                        "startLine": c.start_line,
                        "endLine": c.end_line,
                        "pool": c.pool,
                        "bm25": ((c.bm25_score * 1000.0).round() / 1000.0),
                        "cosine": c.cosine.map(|v| (v * 1000.0).round() / 1000.0),
                        "score": ((c.rrf_score * 10000.0).round() / 10000.0),
                    })
                })
                .collect();
            json!({
                "score": ((cl.score * 10000.0).round() / 10000.0),
                "internalEdges": cl.internal_edges,
                "links": cl.links,
                "nodes": nodes_val,
            })
        })
        .collect();

    Ok(json!({
        "ready": true,
        "query": query,
        "usedSemantic": used_semantic,
        "lowConfidence": low_confidence,
        "margin": (best_margin * 1000.0).round() / 1000.0,
        "maxCosine": (max_cosine * 1000.0).round() / 1000.0,
        "maxLexicalHits": max_lexical_hits,
        "candidateCount": candidate_ids.len(),
        "poolCounts": { "a": pool_a_count, "b": pool_b_added, "c": pool_c_added },
        "vectorCacheHits": vec_cache_hits,
        "vectorNewlyEncoded": vec_newly_encoded,
        "clusters": clusters_json,
        "elapsedMs": started.elapsed().as_millis() as u64,
    }))
}

// ===========================================================================
// 4. Native Fuzzy Symbol Suggestions (`op: "did_you_mean"`),
//    File Symbol Spans (`op: "file_symbol_spans"`), and
//    Indexed Ranked Nodes (`op: "ranked_nodes"`) — eliminating ALL `node:sqlite`
//    readers of `graph.sqlite` from TypeScript!
// ===========================================================================

pub(crate) fn query_did_you_mean(
    conn: &Connection,
    canonical_root: &Path,
    args: &Value,
) -> Result<Value, String> {
    let existing_files: i64 = conn
        .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
        .unwrap_or(0);
    if existing_files == 0 {
        return query_did_you_mean_cold(canonical_root, args, None);
    }
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 20) as usize;
    if query.len() < 3 || query.chars().any(char::is_whitespace) {
        return Ok(json!({ "ready": true, "items": [] }));
    }
    let q_low = query.to_ascii_lowercase();
    let p4: String = q_low.chars().take(4).collect();
    let p3: String = q_low.chars().take(3).collect();
    let pat_p4_start = format!("{p4}%");
    let pat_p4_any = format!("%{p4}%");
    let pat_p3_start = format!("{p3}%");
    let mut stmt = conn
        .prepare(
            "SELECT file_path, name, qualified_name, signature, start_line, is_exported
             FROM nodes
             WHERE kind != 'file'
               AND (LOWER(name) LIKE ?1 OR LOWER(qualified_name) LIKE ?2 OR LOWER(name) LIKE ?3)
             LIMIT 600",
        )
        .map_err(|e| format!("did_you_mean prepare: {e}"))?;
    let rows = stmt
        .query_map(params![pat_p4_start, pat_p4_any, pat_p3_start], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })
        .map_err(|e| format!("did_you_mean query: {e}"))?;

    struct ScoredSym {
        path: String,
        line: u32,
        symbol: String,
        preview: String,
        rank_score: usize,
        len_diff: usize,
        exported: bool,
    }
    let mut scored: Vec<ScoredSym> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    for (fp, name, qname, sig, sl, is_exp) in rows.flatten() {
        let name_low = name.to_ascii_lowercase();
        let qname_low = qname.to_ascii_lowercase();
        if name_low.is_empty() {
            continue;
        }
        let d1 = strsim::levenshtein(&q_low, &name_low);
        let d2 = strsim::levenshtein(&q_low, &qname_low);
        let dist = d1.min(d2);
        let matched_len = if d1 <= d2 { name_low.len() } else { qname_low.len() };
        let min_len = q_low.len().min(matched_len);
        let max_len = q_low.len().max(matched_len).max(1);
        let len_diff = max_len - min_len;
        // Enforce candidate length ratio (>=0.60) so short unrelated names (`compute` in `Blocking::compute`)
        // never outrank close full-length typo matches (`computeSnapshotTag` for `computeSnapshotTagg`).
        let ratio_ok = min_len * 10 >= max_len * 6;
        let is_prefix = (name_low.starts_with(&q_low) || (ratio_ok && q_low.starts_with(&name_low)))
            && (name_low.len() >= 3);
        let max_allowed_dist = if q_low.len() >= 8 { 3 } else { 2 };
        if dist > max_allowed_dist && !is_prefix {
            continue;
        }
        if dist > 2 && !ratio_ok && !name_low.starts_with(&q_low) {
            continue;
        }
        if !seen.insert((fp.clone(), qname.clone())) {
            continue;
        }
        let rank_score = if dist <= max_allowed_dist && ratio_ok {
            dist * 10 + len_diff
        } else if name_low.starts_with(&q_low) {
            35 + len_diff
        } else {
            45 + len_diff
        };
        scored.push(ScoredSym {
            path: fp,
            line: sl.max(1) as u32,
            symbol: qname,
            preview: sig.trim().to_string(),
            rank_score,
            len_diff,
            exported: is_exp != 0,
        });
    }
    scored.sort_by(|a, b| {
        a.rank_score
            .cmp(&b.rank_score)
            .then_with(|| a.len_diff.cmp(&b.len_diff))
            .then_with(|| b.exported.cmp(&a.exported))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.symbol.cmp(&b.symbol))
    });
    let items: Vec<Value> = scored
        .into_iter()
        .take(limit)
        .map(|s| {
            json!({
                "path": s.path,
                "line": s.line,
                "symbol": s.symbol,
                "preview": s.preview,
            })
        })
        .collect();
    Ok(json!({
        "ready": true,
        "items": items,
    }))
}

pub(crate) fn query_did_you_mean_cold(
    canonical_root: &Path,
    args: &Value,
    context: Option<&OperationContext>,
) -> Result<Value, String> {
    let query = args
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 20) as usize;
    if query.len() < 3 || query.chars().any(char::is_whitespace) {
        return Ok(json!({ "ready": true, "coldFallback": true, "items": [] }));
    }
    let q_low = query.to_ascii_lowercase();
    let p3: String = q_low.chars().take(3).collect();
    let deadline = Instant::now() + std::time::Duration::from_millis(350);
    let effective_deadline = context
        .and_then(|c| c.deadline)
        .map(|d| d.min(deadline))
        .unwrap_or(deadline);
    let walk_report = crate::walk::walk_with_extra_ignored(
        canonical_root,
        &crate::walk::WalkOptions {
            visibility: crate::walk::Visibility::Project,
            policy_root: Some(canonical_root.to_path_buf()),
            min_depth: 1,
            max_depth: None,
            patterns: Vec::new(),
            deadline: Some(effective_deadline),
            cancelled: context.map(|c| std::sync::Arc::clone(&c.cancelled)),
            candidate_cap: Some(2_500),
        },
        &[".venv", "venv", "__pycache__", ".next", ".nuxt", "coverage", "vendor", "Pods", "target", "dist", "build"],
    )?;

    struct ColdScoredSym {
        path: String,
        line: u32,
        symbol: String,
        preview: String,
        rank_score: usize,
        len_diff: usize,
        exported: bool,
    }
    let mut scored: Vec<ColdScoredSym> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let max_allowed_dist = if q_low.len() >= 8 { 3 } else { 2 };

    let extract_decl_ident = |trimmed: &str| -> Option<(String, bool)> {
        let exported = trimmed.starts_with("export ") || trimmed.starts_with("pub ");
        let mut rest = trimmed;
        for prefix in [
            "export default ", "export ", "pub(crate) ", "pub(super) ", "pub ",
            "async ", "abstract ", "declare ", "readonly ", "static ", "private ", "protected ", "public ",
        ] {
            while let Some(r) = rest.strip_prefix(prefix) {
                rest = r.trim_start();
            }
        }
        let after_kw = if let Some(r) = rest.strip_prefix("function* ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("function ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("class ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("interface ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("type ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("enum ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("const ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("let ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("def ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("fn ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("struct ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("trait ") {
            Some(r)
        } else if let Some(r) = rest.strip_prefix("func ") {
            Some(r)
        } else {
            None
        }?;
        let ident: String = after_kw
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$')
            .collect();
        if ident.len() >= 3 {
            Some((ident, exported))
        } else {
            None
        }
    };

    for entry in &walk_report.entries {
        if Instant::now() >= effective_deadline {
            break;
        }
        if entry.kind != crate::walk::EntryKind::File || entry.size > 512 * 1024 {
            continue;
        }
        let abs_path = if entry.path.is_absolute() {
            entry.path.clone()
        } else {
            canonical_root.join(&entry.path)
        };
        if !matches!(crate::lang::detect_file_type(&abs_path), crate::types::FileType::Code(_)) {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&abs_path) else {
            continue;
        };
        if !content.to_ascii_lowercase().contains(&p3) {
            continue;
        }
        let rel = abs_path
            .strip_prefix(canonical_root)
            .unwrap_or(&abs_path)
            .to_string_lossy()
            .replace('\\', "/");
        for (idx, raw_line) in content.lines().enumerate() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with('*') {
                continue;
            }
            let Some((ident, exported)) = extract_decl_ident(trimmed) else {
                continue;
            };
            let name_low = ident.to_ascii_lowercase();
            let dist = strsim::levenshtein(&q_low, &name_low);
            let min_len = q_low.len().min(name_low.len());
            let max_len = q_low.len().max(name_low.len()).max(1);
            let len_diff = max_len - min_len;
            let ratio_ok = min_len * 10 >= max_len * 6;
            let is_prefix = (name_low.starts_with(&q_low) || (ratio_ok && q_low.starts_with(&name_low))) && name_low.len() >= 3;
            if dist > max_allowed_dist && !is_prefix {
                continue;
            }
            if dist > 2 && !ratio_ok && !name_low.starts_with(&q_low) {
                continue;
            }
            if !seen.insert((rel.clone(), ident.clone())) {
                continue;
            }
            let rank_score = if dist <= max_allowed_dist && ratio_ok {
                dist * 10 + len_diff
            } else if name_low.starts_with(&q_low) {
                35 + len_diff
            } else {
                45 + len_diff
            };
            scored.push(ColdScoredSym {
                path: rel.clone(),
                line: (idx + 1) as u32,
                symbol: ident,
                preview: trimmed.chars().take(120).collect(),
                rank_score,
                len_diff,
                exported,
            });
        }
    }
    scored.sort_by(|a, b| {
        a.rank_score
            .cmp(&b.rank_score)
            .then_with(|| a.len_diff.cmp(&b.len_diff))
            .then_with(|| b.exported.cmp(&a.exported))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.symbol.cmp(&b.symbol))
    });
    let items: Vec<Value> = scored
        .into_iter()
        .take(limit)
        .map(|s| {
            json!({
                "path": s.path,
                "line": s.line,
                "symbol": s.symbol,
                "preview": s.preview,
            })
        })
        .collect();
    Ok(json!({
        "ready": true,
        "coldFallback": true,
        "items": items,
    }))
}
pub(crate) fn query_file_symbol_spans(
    conn: &Connection,
    canonical_root: &Path,
    args: &Value,
) -> Result<Value, String> {
    let raw_path = args.get("path").and_then(Value::as_str).unwrap_or("");
    let rel = normalize_rel_prefix(raw_path, canonical_root);
    let symbol = args.get("symbol").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let leaf = args
        .get("leafSymbol")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(symbol);
    if rel.is_empty() || (symbol.is_empty() && leaf.is_empty()) {
        return Ok(json!({ "ready": true, "spans": [] }));
    }
    let mut stmt = conn
        .prepare(
            "SELECT start_line, end_line
             FROM nodes
             WHERE file_path = ?1 AND (qualified_name = ?2 OR name = ?3)",
        )
        .map_err(|e| format!("file_symbol_spans prepare: {e}"))?;
    let rows = stmt
        .query_map(params![rel, symbol, leaf], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|e| format!("file_symbol_spans query: {e}"))?;
    let mut spans: Vec<Value> = Vec::new();
    for (s, e) in rows.flatten() {
        if s >= 1 {
            spans.push(json!([s, e.max(s)]));
        }
    }
    Ok(json!({
        "ready": true,
        "spans": spans,
    }))
}

pub(crate) fn query_ranked_nodes(
    conn: &Connection,
    _canonical_root: &Path,
    args: &Value,
) -> Result<Value, String> {
    let terms: Vec<String> = args
        .get("terms")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let exact_identifiers: HashSet<String> = args
        .get("exactIdentifiers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let scope_prefixes: Vec<String> = args
        .get("scopePrefixes")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().replace('\\', "/").trim_start_matches("./").trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let wants_tests_or_scripts = args
        .get("wantsTestsOrScripts")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(80)
        .clamp(1, 300) as usize;
    if terms.is_empty() && exact_identifiers.is_empty() {
        return Ok(json!({ "ready": true, "items": [] }));
    }

    let low_pri_dirs = [
        "scripts", "script", "evals", "eval", "bench", "benchmarks", "fixtures", "examples", "docs", "test", "tests", "__tests__",
    ];
    let high_pri_dirs = ["src", "lib", "core", "pkg", "internal", "app", "server", "client", "frontend", "backend"];

    let mut stmt = conn
        .prepare(
            "SELECT file_path, kind, name, qualified_name, signature, is_exported, start_line, end_line, authority
             FROM nodes
             WHERE kind != 'file'",
        )
        .map_err(|e| format!("ranked_nodes prepare: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, f64>(8)?,
            ))
        })
        .map_err(|e| format!("ranked_nodes query: {e}"))?;

    struct ScoredNode {
        file_path: String,
        kind: String,
        name: String,
        signature: String,
        start_line: u32,
        end_line: u32,
        score: f64,
    }
    let mut scored: Vec<ScoredNode> = Vec::new();
    for (fp_raw, kind, name, qual, sig, is_exp, sl, el, auth) in rows.flatten() {
        let fp = fp_raw.replace('\\', "/").trim_start_matches("./").to_string();
        if fp.is_empty() || name.is_empty() || name.starts_with("import ") {
            continue;
        }
        if !scope_prefixes.is_empty()
            && !scope_prefixes
                .iter()
                .any(|p| fp == *p || fp.starts_with(&format!("{p}/")))
        {
            continue;
        }
        let name_low = name.to_ascii_lowercase();
        let fp_low = fp.to_ascii_lowercase();
        let sig_low = sig.to_ascii_lowercase();
        let qual_low = qual.to_ascii_lowercase();
        let name_toks: HashSet<String> = split_identifier_tokens(&name).into_iter().collect();
        let fp_toks: HashSet<String> = split_identifier_tokens(&fp).into_iter().collect();

        let mut raw_score = 0.0_f64;
        let mut matched_terms = 0usize;
        if exact_identifiers.contains(&name_low) {
            raw_score += 28.0;
        }
        for t in &terms {
            let mut hit = false;
            if name_low == *t {
                raw_score += 16.0;
                hit = true;
            } else if name_toks.contains(t) {
                raw_score += 9.0;
                hit = true;
            } else if t.len() >= 4 && name_low.contains(t.as_str()) {
                raw_score += 4.5;
                hit = true;
            }
            if fp_toks.contains(t) {
                raw_score += 5.5;
                hit = true;
            } else if t.len() >= 4 && fp_low.contains(t.as_str()) {
                raw_score += 2.5;
                hit = true;
            }
            if t.len() >= 4 && qual_low.contains(t.as_str()) {
                raw_score += 2.0;
                hit = true;
            }
            if t.len() >= 4 && sig_low.contains(t.as_str()) {
                raw_score += 2.0;
                hit = true;
            }
            if hit {
                matched_terms += 1;
            }
        }
        if (matched_terms == 0 && !exact_identifiers.contains(&name_low)) || raw_score < 4.0 {
            continue;
        }
        let coverage = (matched_terms as f64) / (terms.len().max(1) as f64);
        let mut score = raw_score * (0.45 + 1.55 * coverage.powf(1.25));
        if is_exp != 0 {
            score *= 1.18;
        }
        if matches!(kind.as_str(), "var" | "symbol") {
            score *= 0.55;
        } else if matches!(kind.as_str(), "function" | "method" | "class" | "interface" | "struct" | "trait") {
            score *= 1.15;
        }
        score += (auth * 0.5).min(3.0);
        if !wants_tests_or_scripts {
            let segs: Vec<&str> = fp_low.split('/').collect();
            let dir_segs = if segs.len() > 1 { &segs[..segs.len() - 1] } else { &[][..] };
            if is_test_role_or_path("prod", &fp) {
                score *= 0.35;
            } else if dir_segs.iter().any(|s| low_pri_dirs.contains(s)) {
                score *= 0.5;
            } else if dir_segs.iter().any(|s| high_pri_dirs.contains(s)) {
                score *= 1.2;
            }
        }
        scored.push(ScoredNode {
            file_path: fp,
            kind,
            name,
            signature: sig,
            start_line: sl.max(1) as u32,
            end_line: el.max(sl).max(1) as u32,
            score,
        });
    }
    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.file_path.cmp(&b.file_path))
            .then_with(|| a.start_line.cmp(&b.start_line))
    });
    let items: Vec<Value> = scored
        .into_iter()
        .take(limit)
        .map(|s| {
            json!({
                "filePath": s.file_path,
                "kind": s.kind,
                "name": s.name,
                "signature": s.signature,
                "startLine": s.start_line,
                "endLine": s.end_line,
                "score": ((s.score * 1000.0).round() / 1000.0),
            })
        })
        .collect();
    Ok(json!({
        "ready": true,
        "items": items,
    }))
}
