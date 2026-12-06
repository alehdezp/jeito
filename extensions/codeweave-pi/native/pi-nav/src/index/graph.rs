//! Incremental, fault-tolerant workspace code graph stored in external SQLite
//! (`~/.pi/navigation/projects/<slug>-<hash12>/graph.sqlite`).
//!
//! Uses `pi-nav`'s existing `rusqlite` WAL, 17 compiled `tree-sitter` 0.26 grammars,
//! `oxc_resolver`-backed `ModuleResolver`, and `rayon` parallel extraction.
//! Never aborts indexing on syntax errors (`tree.root_node().has_error()` -> `parse_state = 'partial'`).

use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use oxc_resolver::Resolver;
use rayon::prelude::*;
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::dispatch::OperationContext;
use crate::lang::detection::{is_binary, is_generated_by_content, is_generated_by_name, is_minified_by_content, is_minified_by_name, MINIFIED_CHECK_THRESHOLD};
use crate::lang::outline::{outline_language, walk_top_level};
use crate::lang::detect_file_type;
use crate::read::imports::normalize_path;
use crate::read::resolver::ModuleResolver;
use crate::types::{FileType, Lang, OutlineEntry, OutlineKind};
use crate::walk::{self, EntryKind, Visibility, WalkOptions};

const GRAPH_APP_ID: i32 = 0x5049_4E47; // "PING"
const GRAPH_SCHEMA_VERSION: i32 = 4;
const MAX_GRAPH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const HITS_ITERATIONS: usize = 15;
const MAX_BARREL_HOPS: usize = 4;
const MAX_AUTO_SYNC_FILES: usize = 15_000;
const MAX_AUTO_SYNC_BYTES: u64 = 150 * 1024 * 1024;

/// Directories always skipped by graph auto-sync even when untracked.
/// Deliberately excludes legitimate source folder names (`env`, `backup`, `archive`, `logs`).
const GRAPH_SKIP_DIRS: &[&str] = &[
    ".venv",
    "venv",
    "__pycache__",
    ".tox",
    ".mypy_cache",
    ".pytest_cache",
    ".next",
    ".nuxt",
    ".turbo",
    ".cache",
    "coverage",
    "vendor",
    "Pods",
    ".gradle",
];

/// Dedicated 2-thread background rayon pool for `pi_nav_graph_sync` (isolated from foreground
/// `read`/`grep`/`refs` and running at `QOS_CLASS_BACKGROUND` on macOS).
pub(crate) fn graph_bg_pool() -> &'static rayon::ThreadPool {
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(2)
            .thread_name(|i| format!("pi-nav-graph-bg-{i}"))
            .start_handler(|_| {
                #[cfg(target_os = "macos")]
                unsafe {
                    libc::pthread_set_qos_class_self_np(
                        libc::qos_class_t::QOS_CLASS_BACKGROUND,
                        0,
                    );
                }
            })
            .build()
            .expect("build pi-nav background graph thread pool")
    })
}

fn is_graph_skipped_rel_path(rel_path: &str) -> bool {
    rel_path
        .split('/')
        .any(|seg| GRAPH_SKIP_DIRS.contains(&seg))
}

/// Refuse dangerous roots (`$HOME`, `/`, `~/Downloads`, `~/Desktop`, `~/Documents`, `/Users`,
/// `/var`, `/etc`, or multi-repo parent hubs with `>3` child `.git` dirs and no root `.git`)
/// while ALLOWING valid repos under `/tmp/<repo>` or `/var/folders/...`.
pub(crate) fn check_safe_graph_root(canonical_root: &Path) -> Option<String> {
    let root_str = canonical_root.to_string_lossy();
    if root_str == "/" || root_str.is_empty() {
        return Some("root filesystem '/' is not a project workspace".into());
    }
    let exact_forbidden = [
        "/Users",
        "/home",
        "/var",
        "/private/var",
        "/etc",
        "/private/etc",
        "/tmp",
        "/private/tmp",
        "/System",
        "/Applications",
        "/Library",
        "/usr",
        "/opt",
    ];
    if exact_forbidden.iter().any(|p| root_str == *p) {
        return Some(format!("system directory '{root_str}' is not a project workspace"));
    }
    let home_dir = std::env::var("HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(home::home_dir);
    if let Some(home) = home_dir {
        let canon_home = home.canonicalize().unwrap_or(home);
        if canonical_root == canon_home {
            return Some("home directory is not a project workspace".into());
        }
        for sub in ["Downloads", "Desktop", "Documents", "Library"] {
            let bad = canon_home.join(sub);
            let canon_bad = bad.canonicalize().unwrap_or(bad);
            if canonical_root == canon_bad {
                return Some(format!("user folder '~/{sub}' is not a project workspace"));
            }
        }
    }
    // Multi-repo parent hub check: no root `.git` and >3 direct child dirs containing `.git`.
    if !canonical_root.join(".git").exists() {
        if let Ok(entries) = fs::read_dir(canonical_root) {
            let mut child_git_count = 0usize;
            for entry in entries.flatten().take(256) {
                let p = entry.path();
                if p.is_dir() && p.join(".git").exists() {
                    child_git_count += 1;
                    if child_git_count > 3 {
                        return Some("multi-repo parent directory (>3 child .git repositories and no root .git)".into());
                    }
                }
            }
        }
    }
    None
}

/// If `canonical_root` is a linked git worktree whose `graph.sqlite` does not yet exist,
/// copy/seed it from a sibling or main worktree sharing the same git `commondir` via
/// SQLite `VACUUM INTO` so incremental sync skips 99%+ of unchanged files by `content_hash`.
fn try_seed_from_sibling_worktree(canonical_root: &Path, dst_db: &Path) -> bool {
    if dst_db.exists() {
        return false;
    }
    let dot_git = canonical_root.join(".git");
    if !dot_git.is_file() {
        return false;
    }
    let Ok(dot_git_text) = fs::read_to_string(&dot_git) else {
        return false;
    };
    let Some(raw_gitdir) = dot_git_text
        .lines()
        .find_map(|l| l.trim().strip_prefix("gitdir:").map(str::trim))
    else {
        return false;
    };
    let gitdir_path = {
        let p = PathBuf::from(raw_gitdir);
        if p.is_absolute() { p } else { canonical_root.join(p) }
    };
    let gitdir = gitdir_path.canonicalize().unwrap_or(gitdir_path);
    let Ok(common_rel) = fs::read_to_string(gitdir.join("commondir")) else {
        return false;
    };
    let common_raw = common_rel.trim();
    if common_raw.is_empty() {
        return false;
    }
    let common_path = {
        let p = PathBuf::from(common_raw);
        if p.is_absolute() { p } else { gitdir.join(p) }
    };
    let commondir = common_path.canonicalize().unwrap_or(common_path);

    let mut candidate_roots: Vec<PathBuf> = Vec::new();
    if commondir.file_name().and_then(|n| n.to_str()) == Some(".git") {
        if let Some(main_root) = commondir.parent() {
            candidate_roots.push(main_root.canonicalize().unwrap_or_else(|_| main_root.to_path_buf()));
        }
    }
    if let Ok(wt_entries) = fs::read_dir(commondir.join("worktrees")) {
        for entry in wt_entries.flatten().take(64) {
            let gd_file = entry.path().join("gitdir");
            if let Ok(text) = fs::read_to_string(&gd_file) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    let p = PathBuf::from(trimmed);
                    if let Some(wt_root) = p.parent() {
                        if let Ok(canon) = wt_root.canonicalize() {
                            if !candidate_roots.contains(&canon) {
                                candidate_roots.push(canon);
                            }
                        }
                    }
                }
            }
        }
    }

    for cand_root in candidate_roots {
        if cand_root == canonical_root {
            continue;
        }
        let src_db = graph_db_path(&cand_root);
        let Ok(meta) = fs::metadata(&src_db) else {
            continue;
        };
        if !meta.is_file() || meta.len() < 4096 {
            continue;
        }
        let Some(parent) = dst_db.parent() else {
            continue;
        };
        if fs::create_dir_all(parent).is_err() {
            continue;
        }
        let tmp_dst = parent.join(format!(
            "graph.sqlite.seed.{}.{}.tmp",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        let seeded = match open_graph_reader(&src_db) {
            Ok(Some(conn)) => {
                let res = conn.execute("VACUUM INTO ?1", params![tmp_dst.to_string_lossy().as_ref()]);
                drop(conn);
                if res.is_ok() && fs::rename(&tmp_dst, dst_db).is_ok() {
                    true
                } else {
                    let _ = fs::remove_file(&tmp_dst);
                    false
                }
            }
            _ => false,
        };
        if seeded {
            return true;
        }
    }
    false
}
// ---------------------------------------------------------------------------
// External Storage Path (matches TS `externalProjectStateDir` byte-for-byte)
// ---------------------------------------------------------------------------

pub(crate) fn navigation_state_home() -> PathBuf {
    if let Ok(explicit) = std::env::var("PI_NAV_STATE_HOME") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(agent_dir) = std::env::var("PI_CODING_AGENT_DIR") {
        let trimmed = agent_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("navigation");
        }
    }
    let home = std::env::var("HOME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(home::home_dir)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    home.join(".pi").join("navigation")
}

pub(crate) fn external_project_state_dir(root: &Path) -> PathBuf {
    let real_root = root
        .canonicalize()
        .unwrap_or_else(|_| normalize_path(root));
    let real_str = real_root.to_string_lossy();
    let base = real_root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("workspace")
        .to_ascii_lowercase();
    let mut slug = String::with_capacity(base.len());
    let mut prev_dash = false;
    for ch in base.chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | '-') {
            slug.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            slug.push('-');
            prev_dash = true;
        }
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() {
        "workspace"
    } else if slug.len() > 48 {
        &slug[..48]
    } else {
        slug
    };
    let mut hasher = Sha256::new();
    hasher.update(real_str.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    let hash12 = &digest[..12];
    navigation_state_home()
        .join("projects")
        .join(format!("{slug}-{hash12}"))
}

pub(crate) fn graph_db_path(root: &Path) -> PathBuf {
    external_project_state_dir(root).join("graph.sqlite")
}

// ---------------------------------------------------------------------------
// Schema & SQLite Connection Helpers
// ---------------------------------------------------------------------------

const SCHEMA_SQL: &str = r"
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
    path TEXT PRIMARY KEY,
    mtime_ns INTEGER NOT NULL,
    byte_len INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    parse_state TEXT NOT NULL,
    package_key TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    qualified_name TEXT NOT NULL,
    receiver_type TEXT,
    signature TEXT NOT NULL,
    is_exported INTEGER NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    start_column INTEGER NOT NULL,
    end_column INTEGER NOT NULL,
    authority REAL NOT NULL DEFAULT 0.0,
    hub REAL NOT NULL DEFAULT 0.0
);

CREATE TABLE IF NOT EXISTS edges (
    id INTEGER PRIMARY KEY,
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    source_file TEXT NOT NULL,
    target_file TEXT NOT NULL,
    kind TEXT NOT NULL,
    line INTEGER NOT NULL,
    col INTEGER NOT NULL,
    confidence REAL NOT NULL DEFAULT 1.0,
    target_symbol TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS raw_refs (
    id INTEGER PRIMARY KEY,
    source_file TEXT NOT NULL,
    source_id TEXT NOT NULL,
    ref_kind TEXT NOT NULL,
    target_name TEXT NOT NULL,
    target_hint TEXT NOT NULL DEFAULT '',
    alias TEXT NOT NULL DEFAULT '',
    line INTEGER NOT NULL,
    col INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_files_pkg ON files(package_key);
CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_edges_src_file ON edges(source_file, kind);
CREATE INDEX IF NOT EXISTS idx_edges_tgt_file ON edges(target_file, kind);
CREATE INDEX IF NOT EXISTS idx_edges_tgt_id ON edges(target_id, kind);
CREATE INDEX IF NOT EXISTS idx_raw_refs_file ON raw_refs(source_file);
CREATE INDEX IF NOT EXISTS idx_raw_refs_target ON raw_refs(target_name) WHERE ref_kind NOT IN ('import', 'type_import', 'reexport', 'type_reexport');
CREATE INDEX IF NOT EXISTS idx_raw_refs_hint ON raw_refs(target_hint) WHERE ref_kind IN ('import', 'type_import', 'reexport', 'type_reexport');

CREATE TABLE IF NOT EXISTS node_vectors (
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
);
";

pub(crate) fn graph_writer_mutex(db_path: &Path) -> Arc<std::sync::Mutex<()>> {
    static LOCKS: OnceLock<std::sync::Mutex<HashMap<PathBuf, Arc<std::sync::Mutex<()>>>>> =
        OnceLock::new();
    let map = LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(db_path.to_path_buf())
        .or_insert_with(|| Arc::new(std::sync::Mutex::new(())))
        .clone()
}

/// Prevent SQLite from unlinking/truncating `-wal`/`-shm` on connection close while concurrent
/// same-PID readers may be opening or reading the WAL index (eliminates macOS APFS `SIGBUS`).
pub(crate) fn enable_persist_wal(conn: &Connection) {
    let mut persist: std::os::raw::c_int = 1;
    unsafe {
        let _ = rusqlite::ffi::sqlite3_file_control(
            conn.handle(),
            std::ptr::null(),
            rusqlite::ffi::SQLITE_FCNTL_PERSIST_WAL,
            (&mut persist as *mut std::os::raw::c_int).cast::<std::ffi::c_void>(),
        );
    }
}

fn open_graph_writer(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create graph dir {}: {e}", parent.display()))?;
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("failed to open graph.sqlite: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(5_000))
        .map_err(|e| format!("failed to set busy_timeout: {e}"))?;
    let existing_version: i32 = conn
        .query_row("PRAGMA user_version;", [], |row| row.get(0))
        .unwrap_or(0);
    if existing_version > 0 && existing_version != GRAPH_SCHEMA_VERSION {
        let _ = conn.execute_batch(
            "DROP TABLE IF EXISTS edges;
             DROP TABLE IF EXISTS raw_refs;
             DROP TABLE IF EXISTS nodes;
             DROP TABLE IF EXISTS files;
             DROP TABLE IF EXISTS meta;
             DROP TABLE IF EXISTS nodes_fts;
             DROP TABLE IF EXISTS node_vectors;",
        );
    }
    conn.execute_batch(&format!(
        "PRAGMA page_size = 8192;
         PRAGMA cache_size = -64000;
         PRAGMA journal_mode = WAL;
         PRAGMA wal_autocheckpoint = 1000;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA mmap_size = 0;
         PRAGMA foreign_keys = OFF;
         PRAGMA application_id = {GRAPH_APP_ID};
         PRAGMA user_version = {GRAPH_SCHEMA_VERSION};"
    ))
    .map_err(|e| format!("failed to configure pragmas: {e}"))?;
    enable_persist_wal(&conn);
    conn.execute_batch(SCHEMA_SQL)
        .map_err(|e| format!("failed to initialize graph schema: {e}"))?;
    Ok(conn)
}

pub(crate) fn open_graph_reader(db_path: &Path) -> Result<Option<Connection>, String> {
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("failed to open graph.sqlite read-only: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_millis(2_000))
        .map_err(|e| format!("failed to set read busy_timeout: {e}"))?;
    enable_persist_wal(&conn);
    let _ = conn.execute_batch("PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 0;");
    let ready: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='files'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if ready == 0 {
        return Ok(None);
    }
    Ok(Some(conn))
}

// ---------------------------------------------------------------------------
// Core Records
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub(crate) struct NodeRecord {
    pub(crate) id: String,
    pub(crate) file_path: String,
    pub(crate) kind: String,
    pub(crate) name: String,
    pub(crate) qualified_name: String,
    pub(crate) receiver_type: Option<String>,
    pub(crate) signature: String,
    pub(crate) is_exported: bool,
    pub(crate) start_line: u32,
    pub(crate) end_line: u32,
    pub(crate) start_column: u32,
    pub(crate) end_column: u32,
}

#[derive(Debug, Clone)]
pub(crate) struct RawRefRecord {
    pub(crate) source_file: String,
    pub(crate) source_id: String,
    pub(crate) ref_kind: String,
    pub(crate) target_name: String,
    pub(crate) target_hint: String,
    pub(crate) alias: String,
    pub(crate) line: u32,
    pub(crate) col: u32,
}

#[derive(Debug, Clone)]
struct EdgeRecord {
    source_id: String,
    target_id: String,
    source_file: String,
    target_file: String,
    kind: String,
    line: u32,
    col: u32,
    confidence: f64,
    target_symbol: String,
}

#[derive(Debug, Clone)]
struct FileExtract {
    rel_path: String,
    mtime_ns: i64,
    byte_len: i64,
    content_hash: String,
    role: &'static str,
    parse_state: &'static str,
    package_key: String,
    nodes: Vec<NodeRecord>,
    raw_refs: Vec<RawRefRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphSyncResult {
    pub(crate) ok: bool,
    pub(crate) status: &'static str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    pub(crate) capped: bool,
    pub(crate) seeded_from_worktree: bool,
    pub(crate) db_path: String,
    pub(crate) total_files: usize,
    pub(crate) files_parsed: usize,
    pub(crate) files_deleted: usize,
    pub(crate) partial_files: usize,
    pub(crate) nodes: usize,
    pub(crate) edges: usize,
    pub(crate) elapsed_ms: u64,
    pub(crate) hits_iterations: usize,
    pub(crate) targeted: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GraphStatusResult {
    pub(crate) ready: bool,
    pub(crate) db_path: String,
    pub(crate) files: usize,
    pub(crate) partial_files: usize,
    pub(crate) nodes: usize,
    pub(crate) edges: usize,
    pub(crate) last_sync_epoch_ms: Option<i64>,
}

// ---------------------------------------------------------------------------
// Role Classification & Path Helpers
// ---------------------------------------------------------------------------

fn rel_posix(path: &Path, root: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

pub(crate) fn file_node_id(rel_path: &str) -> String {
    format!("{rel_path}::<file>")
}

pub(crate) fn classify_file_role(rel_path: &str, head: &[u8]) -> &'static str {
    let lower = rel_path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);

    if name.ends_with(".md")
        || name.ends_with(".mdx")
        || name.ends_with(".rst")
        || name.ends_with(".txt")
    {
        return "doc";
    }
    if name.ends_with(".pb.go")
        || name.ends_with("_grpc.pb.go")
        || name.ends_with(".pb.ts")
        || name.ends_with(".pb.js")
        || name.ends_with(".pb.rs")
        || name.ends_with("_pb2.py")
        || name.contains(".gen.")
        || name.contains(".generated.")
        || lower.contains("/generated/")
        || lower.starts_with("generated/")
        || is_generated_by_name(name)
        || is_generated_by_content(head)
    {
        return "generated";
    }
    if lower.contains("/mocks/")
        || lower.starts_with("mocks/")
        || name.starts_with("mock_")
        || name.ends_with("_mock.go")
        || name.contains(".mock.")
        || name.contains("_mock.")
    {
        return "mock";
    }
    if name.ends_with("_test.go")
        || name == "tests.rs"
        || name == "test.rs"
        || (name.starts_with("test_") && name.ends_with(".py"))
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
        || name.contains("_spec.")
        || lower.contains("/__tests__/")
        || lower.starts_with("__tests__/")
        || lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains("/test/")
        || lower.starts_with("test/")
        || lower.contains("/fixtures/")
        || lower.starts_with("fixtures/")
        || lower.contains("/testdata/")
        || lower.starts_with("testdata/")
    {
        return "test";
    }
    "prod"
}

fn is_graph_indexable_lang(lang: Lang) -> bool {
    !matches!(lang, Lang::Dockerfile | Lang::Make)
}

fn is_sql_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("sql"))
}

fn sha256_short(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let hex = format!("{:x}", hasher.finalize());
    hex[..16].to_string()
}

fn mtime_ns_of(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i64)
}

// ---------------------------------------------------------------------------
// Go Module Pre-Scan (O(1) Lookup Without Per-File FS Reads)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct GoModEntry {
    mod_dir_rel: String,
    module_prefix: String,
}

#[derive(Debug, Clone, Default)]
struct GoModMap {
    /// Sorted longest `mod_dir_rel` first for nearest-ancestor matching.
    entries: Vec<GoModEntry>,
}

impl GoModMap {
    fn scan(root: &Path, walked_files: &[PathBuf]) -> Self {
        let mut entries = Vec::new();
        for path in walked_files {
            if path.file_name().and_then(|n| n.to_str()) != Some("go.mod") {
                continue;
            }
            if let Ok(content) = fs::read_to_string(path) {
                if let Some(prefix) = parse_go_mod_module(&content) {
                    let mod_dir = path.parent().unwrap_or(root);
                    let mod_dir_rel = rel_posix(mod_dir, root);
                    let mod_dir_rel = if mod_dir_rel == "." {
                        String::new()
                    } else {
                        mod_dir_rel
                    };
                    entries.push(GoModEntry {
                        mod_dir_rel,
                        module_prefix: prefix,
                    });
                }
            }
        }
        // Also check root/go.mod directly in case targeted sync didn't walk it.
        if entries.is_empty() {
            let root_gomod = root.join("go.mod");
            if let Ok(content) = fs::read_to_string(&root_gomod) {
                if let Some(prefix) = parse_go_mod_module(&content) {
                    entries.push(GoModEntry {
                        mod_dir_rel: String::new(),
                        module_prefix: prefix,
                    });
                }
            }
        }
        entries.sort_by(|a, b| b.mod_dir_rel.len().cmp(&a.mod_dir_rel.len()));
        Self { entries }
    }

    fn resolve_import_dir(&self, from_rel: &str, import_path: &str) -> Option<String> {
        let from_dir = from_rel.rsplit_once('/').map_or("", |(d, _)| d);
        for entry in &self.entries {
            let in_mod = entry.mod_dir_rel.is_empty()
                || from_dir == entry.mod_dir_rel
                || from_dir.starts_with(&format!("{}/", entry.mod_dir_rel));
            if !in_mod {
                continue;
            }
            let sub = if import_path == entry.module_prefix {
                Some("")
            } else {
                import_path
                    .strip_prefix(entry.module_prefix.as_str())
                    .and_then(|rest| rest.strip_prefix('/'))
            };
            if let Some(sub) = sub {
                let target_dir = match (entry.mod_dir_rel.is_empty(), sub.is_empty()) {
                    (true, true) => String::new(),
                    (true, false) => sub.to_string(),
                    (false, true) => entry.mod_dir_rel.clone(),
                    (false, false) => format!("{}/{sub}", entry.mod_dir_rel),
                };
                return Some(target_dir);
            }
        }
        None
    }
}

fn parse_go_mod_module(content: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("module ") {
            let name = rest
                .split_whitespace()
                .next()
                .unwrap_or("")
                .trim_matches('"');
            if !name.is_empty() {
                return Some(name.to_string());
            }
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Fault-Tolerant Per-File AST Extraction
// ---------------------------------------------------------------------------

fn text_of<'a>(node: tree_sitter::Node, bytes: &'a [u8]) -> &'a str {
    node.utf8_text(bytes).unwrap_or("")
}

fn first_line_sig(node: tree_sitter::Node, bytes: &[u8]) -> String {
    let raw = text_of(node, bytes);
    let first = raw.lines().next().unwrap_or("").trim();
    if first.len() > 180 {
        let mut end = 177;
        while !first.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        format!("{}...", &first[..end])
    } else {
        first.to_string()
    }
}

fn unquote(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
            || (trimmed.starts_with('`') && trimmed.ends_with('`')))
    {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}


fn is_generic_stdlib_noise(name: &str) -> bool {
    matches!(
        name,
        "len" | "get" | "set" | "add" | "map" | "pop" | "push" | "trim" | "join" | "split"
            | "slice" | "clone" | "unwrap" | "expect" | "into" | "from" | "iter" | "collect"
            | "format" | "Printf" | "Sprintf" | "Errorf" | "Println" | "Print" | "Fprintf"
            | "String" | "Error" | "Close" | "Reset" | "ProtoMessage" | "ProtoReflect"
            | "Descriptor" | "Background" | "TODO" | "toString" | "valueOf" | "forEach"
            | "filter" | "reduce" | "includes" | "startsWith" | "endsWith" | "replace"
            | "match" | "test" | "exec" | "keys" | "values" | "entries" | "has" | "delete"
            | "clear" | "length" | "size" | "is_empty" | "as_str" | "to_string" | "push_str"
            | "unwrap_or" | "unwrap_or_else" | "ok_or" | "ok_or_else" | "map_err" | "and_then"
            | "contains" | "insert" | "remove" | "extend" | "sort" | "reverse" | "find"
            | "some" | "every" | "flatMap" | "concat" | "indexOf" | "lastIndexOf"
            | "toLowerCase" | "toUpperCase" | "charAt" | "charCodeAt" | "substring" | "substr"
            | "log" | "warn" | "error" | "info" | "debug" | "trace"
    )
}
fn extract_file_graph(
    abs_path: &Path,
    rel_path: &str,
    canonical_root: &Path,
    mtime_ns: i64,
    byte_len: i64,
    js_resolver: &Resolver,
    go_mods: &GoModMap,
) -> Option<FileExtract> {
    let raw_bytes = fs::read(abs_path).ok()?;
    extract_bytes_graph(
        abs_path,
        rel_path,
        &raw_bytes,
        canonical_root,
        mtime_ns,
        byte_len,
        js_resolver,
        go_mods,
    )
}

fn extract_bytes_graph(
    abs_path: &Path,
    rel_path: &str,
    raw_bytes: &[u8],
    canonical_root: &Path,
    mtime_ns: i64,
    byte_len: i64,
    js_resolver: &Resolver,
    go_mods: &GoModMap,
) -> Option<FileExtract> {
    if is_sql_file(abs_path) {
        if raw_bytes.len() as u64 > MAX_GRAPH_FILE_BYTES || is_binary(raw_bytes) {
            return None;
        }
        let content = String::from_utf8_lossy(raw_bytes);
        let role = classify_file_role(rel_path, raw_bytes);
        let content_hash = sha256_short(raw_bytes);
        let dir_rel = rel_path.rsplit_once('/').map_or("", |(d, _)| d);
        let nodes = Vec::new();
        let mut raw_refs = Vec::new();
        super::contracts::extract_sql_file_contracts(&content, rel_path, &nodes, &mut raw_refs);
        return Some(FileExtract {
            rel_path: rel_path.to_string(),
            mtime_ns,
            byte_len,
            content_hash,
            role,
            parse_state: "ok",
            package_key: dir_rel.to_string(),
            nodes,
            raw_refs,
        });
    }
    let FileType::Code(lang) = detect_file_type(abs_path) else {
        return None;
    };
    if !is_graph_indexable_lang(lang) {
        return None;
    }
    if raw_bytes.len() as u64 > MAX_GRAPH_FILE_BYTES || is_binary(raw_bytes) {
        return None;
    }
    let name = abs_path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if is_minified_by_name(name)
        || (raw_bytes.len() as u64 >= MINIFIED_CHECK_THRESHOLD
            && is_minified_by_content(raw_bytes))
    {
        return None;
    }
    let content = String::from_utf8_lossy(raw_bytes);
    let role = classify_file_role(rel_path, raw_bytes);
    let content_hash = sha256_short(raw_bytes);

    let Some(grammar) = outline_language(lang) else {
        return None;
    };
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&grammar).ok()?;
    let tree = parser.parse(content.as_ref(), None)?;
    let parse_state = if tree.root_node().has_error() {
        "partial"
    } else {
        "ok"
    };

    let dir_rel = rel_path.rsplit_once('/').map_or("", |(d, _)| d);
    let mut package_key = dir_rel.to_string();
    let mut nodes = Vec::new();
    let mut raw_refs = Vec::new();

    match lang {
        Lang::Go => {
            extract_go(
                tree.root_node(),
                content.as_bytes(),
                rel_path,
                dir_rel,
                go_mods,
                &mut package_key,
                &mut nodes,
                &mut raw_refs,
            );
        }
        Lang::Rust => {
            extract_rust(
                tree.root_node(),
                content.as_bytes(),
                rel_path,
                &mut nodes,
                &mut raw_refs,
            );
        }
        Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
            extract_js_ts(
                tree.root_node(),
                content.as_bytes(),
                abs_path,
                rel_path,
                canonical_root,
                js_resolver,
                &mut nodes,
                &mut raw_refs,
            );
        }
        Lang::Python => {
            extract_python(
                tree.root_node(),
                content.as_bytes(),
                rel_path,
                &mut nodes,
                &mut raw_refs,
            );
        }
        _ => {
            extract_generic(
                tree.root_node(),
                &content,
                abs_path,
                rel_path,
                canonical_root,
                lang,
                &mut nodes,
                &mut raw_refs,
            );
        }
    }

    // Single-pass implicit `@contract` edge extraction (`qp:*`, `storage:*`, `ctx:*`, `env:*`)
    // reusing the already-parsed Tree-sitter AST (`0` extra parses, `0` new SQLite tables).
    super::contracts::extract_file_contracts(
        lang,
        tree.root_node(),
        content.as_bytes(),
        rel_path,
        &nodes,
        &mut raw_refs,
    );

    // Deduplicate & drop ultra-generic stdlib noise refs per file before persistence (5-8x smaller DB & faster sync)
    // Also deduplicate extracted `nodes` by `n.id` so `nodes` (PRIMARY KEY) and `nodes_fts` (no PK)
    // can never drift on duplicate-line definitions (e.g. bash/sh scripts emitting the same `name@line` twice).
    let mut seen_node_id: HashSet<String> = HashSet::with_capacity(nodes.len());
    nodes.retain(|n| seen_node_id.insert(n.id.clone()));
    let mut seen_ref: HashSet<(String, String, String, String, u32)> = HashSet::with_capacity(raw_refs.len());
    let mut compact_refs: Vec<RawRefRecord> = Vec::with_capacity(raw_refs.len() / 2 + 8);
    for r in raw_refs {
        if matches!(r.ref_kind.as_str(), "call" | "field_access" | "value_ref")
            && (r.target_name.len() <= 2 || is_generic_stdlib_noise(&r.target_name))
        {
            continue;
        }
        if !matches!(r.ref_kind.as_str(), "import" | "type_import" | "reexport" | "type_reexport") {
            let line_key = if matches!(r.ref_kind.as_str(), "contract_write" | "contract_read") {
                r.line
            } else {
                0
            };
            let key = (
                r.source_id.clone(),
                r.ref_kind.clone(),
                r.target_name.clone(),
                r.target_hint.clone(),
                line_key,
            );
            if !seen_ref.insert(key) {
                continue;
            }
        }
        compact_refs.push(r);
    }
    let raw_refs = compact_refs;

    Some(FileExtract {
        rel_path: rel_path.to_string(),
        mtime_ns,
        byte_len,
        content_hash,
        role,
        parse_state,
        package_key,
        nodes,
        raw_refs,
    })
}

// ---------------------------------------------------------------------------
// Go Extractor
// ---------------------------------------------------------------------------

fn go_is_exported(name: &str) -> bool {
    name.chars().next().is_some_and(char::is_uppercase)
}

fn go_strip_type_name(raw: &str) -> String {
    let s = raw.trim().trim_start_matches('*').trim_start_matches("[]").trim();
    let base = s.split('[').next().unwrap_or(s).trim();
    base.to_string()
}

fn extract_go_param_types(params_node: tree_sitter::Node, bytes: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut cursor = params_node.walk();
    for child in params_node.children(&mut cursor) {
        if child.kind() != "parameter_declaration" {
            continue;
        }
        let Some(type_node) = child.child_by_field_name("type") else {
            continue;
        };
        let type_str = go_strip_type_name(text_of(type_node, bytes));
        if type_str.is_empty() {
            continue;
        }
        let mut c2 = child.walk();
        for sub in child.children(&mut c2) {
            if sub.kind() == "identifier" {
                let pname = text_of(sub, bytes);
                if !pname.is_empty() && pname != "_" {
                    map.insert(pname.to_string(), type_str.clone());
                }
            }
        }
    }
    map
}

fn extract_go(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    dir_rel: &str,
    go_mods: &GoModMap,
    package_key: &mut String,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let f_id = file_node_id(rel_path);
    let mut pkg_name = String::new();
    let mut cursor = root.walk();

    for child in root.children(&mut cursor) {
        if child.is_error() || child.is_missing() {
            continue;
        }
        match child.kind() {
            "package_clause" => {
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "package_identifier" {
                        pkg_name = text_of(sub, bytes).to_string();
                        break;
                    }
                }
            }
            "import_declaration" => {
                collect_go_imports(child, bytes, rel_path, &f_id, go_mods, raw_refs);
            }
            "function_declaration" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let start_line = child.start_position().row as u32 + 1;
                let end_line = child.end_position().row as u32 + 1;
                let id = format!("{rel_path}::{name}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: "function".into(),
                    name: name.clone(),
                    qualified_name: name.clone(),
                    receiver_type: None,
                    signature: first_line_sig(child, bytes),
                    is_exported: go_is_exported(&name),
                    start_line,
                    end_line,
                    start_column: child.start_position().column as u32,
                    end_column: child.end_position().column as u32,
                });
                let param_types = child
                    .child_by_field_name("parameters")
                    .map(|p| extract_go_param_types(p, bytes))
                    .unwrap_or_default();
                walk_go_refs(child, bytes, rel_path, &id, &param_types, raw_refs);
            }
            "method_declaration" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let mut param_types = child
                    .child_by_field_name("parameters")
                    .map(|p| extract_go_param_types(p, bytes))
                    .unwrap_or_default();
                let mut receiver_type: Option<String> = None;
                if let Some(recv) = child.child_by_field_name("receiver") {
                    let recv_map = extract_go_param_types(recv, bytes);
                    for (k, v) in &recv_map {
                        receiver_type = Some(v.clone());
                        param_types.insert(k.clone(), v.clone());
                    }
                    if receiver_type.is_none() {
                        // Unnamed receiver e.g. `func (*Server) Start()`
                        let mut rc = recv.walk();
                        for sub in recv.children(&mut rc) {
                            if sub.kind() == "parameter_declaration" {
                                if let Some(tn) = sub.child_by_field_name("type") {
                                    let t = go_strip_type_name(text_of(tn, bytes));
                                    if !t.is_empty() {
                                        receiver_type = Some(t);
                                    }
                                }
                            }
                        }
                    }
                }
                let qname = receiver_type
                    .as_ref()
                    .map_or_else(|| name.clone(), |r| format!("{r}.{name}"));
                let start_line = child.start_position().row as u32 + 1;
                let end_line = child.end_position().row as u32 + 1;
                let id = format!("{rel_path}::{qname}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: "method".into(),
                    name: name.clone(),
                    qualified_name: qname,
                    receiver_type,
                    signature: first_line_sig(child, bytes),
                    is_exported: go_is_exported(&name),
                    start_line,
                    end_line,
                    start_column: child.start_position().column as u32,
                    end_column: child.end_position().column as u32,
                });
                walk_go_refs(child, bytes, rel_path, &id, &param_types, raw_refs);
            }
            "type_declaration" => {
                let mut c2 = child.walk();
                for spec in child.children(&mut c2) {
                    if spec.kind() != "type_spec" && spec.kind() != "type_alias" {
                        continue;
                    }
                    let Some(name_node) = spec.child_by_field_name("name") else {
                        continue;
                    };
                    let name = text_of(name_node, bytes).to_string();
                    if name.is_empty() {
                        continue;
                    }
                    let type_node = spec.child_by_field_name("type");
                    let start_line = spec.start_position().row as u32 + 1;
                    let end_line = spec.end_position().row as u32 + 1;
                    let id = format!("{rel_path}::{name}@{start_line}");
                    let (kind, sig) = match type_node.map(|n| n.kind()) {
                        Some("struct_type") => ("struct", first_line_sig(spec, bytes)),
                        Some("interface_type") => {
                            let methods = extract_go_interface_methods(type_node.unwrap(), bytes);
                            let sig = if methods.is_empty() {
                                first_line_sig(spec, bytes)
                            } else {
                                format!("methods:{}", methods.join(","))
                            };
                            ("interface", sig)
                        }
                        _ => ("type", first_line_sig(spec, bytes)),
                    };
                    nodes.push(NodeRecord {
                        id: id.clone(),
                        file_path: rel_path.to_string(),
                        kind: kind.into(),
                        name: name.clone(),
                        qualified_name: name.clone(),
                        receiver_type: None,
                        signature: sig,
                        is_exported: go_is_exported(&name),
                        start_line,
                        end_line,
                        start_column: spec.start_position().column as u32,
                        end_column: spec.end_position().column as u32,
                    });
                    if let Some(tn) = type_node {
                        if tn.kind() == "struct_type" {
                            extract_go_struct_fields(tn, bytes, rel_path, &name, &id, nodes, raw_refs);
                        } else {
                            let empty = HashMap::new();
                            walk_go_refs(tn, bytes, rel_path, &id, &empty, raw_refs);
                        }
                    }
                }
            }
            "const_declaration" | "var_declaration" => {
                let kind = if child.kind() == "const_declaration" {
                    "const"
                } else {
                    "var"
                };
                let mut c2 = child.walk();
                for spec in child.children(&mut c2) {
                    if spec.kind() != "const_spec" && spec.kind() != "var_spec" {
                        continue;
                    }
                    if let Some(name_node) = spec.child_by_field_name("name") {
                        let name = text_of(name_node, bytes).to_string();
                        if !name.is_empty() && name != "_" {
                            let start_line = spec.start_position().row as u32 + 1;
                            let end_line = spec.end_position().row as u32 + 1;
                            let id = format!("{rel_path}::{name}@{start_line}");
                            nodes.push(NodeRecord {
                                id: id.clone(),
                                file_path: rel_path.to_string(),
                                kind: kind.into(),
                                name: name.clone(),
                                qualified_name: name.clone(),
                                receiver_type: None,
                                signature: first_line_sig(spec, bytes),
                                is_exported: go_is_exported(&name),
                                start_line,
                                end_line,
                                start_column: spec.start_position().column as u32,
                                end_column: spec.end_position().column as u32,
                            });
                            let empty = HashMap::new();
                            walk_go_refs(spec, bytes, rel_path, &id, &empty, raw_refs);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    *package_key = if pkg_name.is_empty() {
        format!("go:{dir_rel}")
    } else {
        format!("go:{dir_rel}::{pkg_name}")
    };
}

fn collect_go_imports(
    node: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    f_id: &str,
    go_mods: &GoModMap,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.kind() == "import_spec" {
            let Some(path_node) = cur.child_by_field_name("path") else {
                continue;
            };
            let import_path = unquote(text_of(path_node, bytes));
            if import_path.is_empty() {
                continue;
            }
            let alias = cur
                .child_by_field_name("name")
                .map(|n| text_of(n, bytes).to_string())
                .unwrap_or_else(|| {
                    import_path
                        .rsplit('/')
                        .next()
                        .unwrap_or("")
                        .to_string()
                });
            if let Some(target_dir) = go_mods.resolve_import_dir(rel_path, &import_path) {
                raw_refs.push(RawRefRecord {
                    source_file: rel_path.to_string(),
                    source_id: f_id.to_string(),
                    ref_kind: "import".into(),
                    target_name: import_path,
                    target_hint: format!("godir:{target_dir}"),
                    alias,
                    line: cur.start_position().row as u32 + 1,
                    col: cur.start_position().column as u32,
                });
            }
            continue;
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

fn count_go_param_arity(params_node: tree_sitter::Node) -> usize {
    let mut count = 0usize;
    let mut c = params_node.walk();
    for ch in params_node.children(&mut c) {
        match ch.kind() {
            "parameter_declaration" => {
                let mut id_count = 0usize;
                let mut c2 = ch.walk();
                for sub in ch.children(&mut c2) {
                    if sub.kind() == "identifier" {
                        id_count += 1;
                    }
                }
                count += id_count.max(1);
            }
            "variadic_parameter_declaration" => {
                count += 1;
            }
            _ => {}
        }
    }
    count
}

fn extract_go_interface_methods(iface_node: tree_sitter::Node, bytes: &[u8]) -> Vec<String> {
    let mut methods = Vec::new();
    let mut stack = vec![iface_node];
    while let Some(cur) = stack.pop() {
        if cur.kind() == "method_elem" || cur.kind() == "method_spec" {
            if let Some(name_node) = cur.child_by_field_name("name") {
                let name = text_of(name_node, bytes).to_string();
                if !name.is_empty() {
                    let entry = if let Some(params) = cur.child_by_field_name("parameters") {
                        format!("{name}/{}", count_go_param_arity(params))
                    } else {
                        name
                    };
                    if !methods.contains(&entry) {
                        methods.push(entry);
                    }
                }
            }
            continue;
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
    methods.sort();
    methods
}

fn extract_go_struct_fields(
    struct_node: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    struct_name: &str,
    struct_id: &str,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![struct_node];
    while let Some(cur) = stack.pop() {
        if cur.kind() == "field_declaration" {
            let Some(type_node) = cur.child_by_field_name("type") else {
                continue;
            };
            let field_type = go_strip_type_name(text_of(type_node, bytes));
            let line = cur.start_position().row as u32 + 1;
            let col = cur.start_position().column as u32;
            let mut found_name = false;
            let mut c2 = cur.walk();
            for sub in cur.children(&mut c2) {
                if sub.kind() == "field_identifier" {
                    found_name = true;
                    let fname = text_of(sub, bytes).to_string();
                    if !fname.is_empty() {
                        let qname = format!("{struct_name}.{fname}");
                        nodes.push(NodeRecord {
                            id: format!("{rel_path}::{qname}@{line}"),
                            file_path: rel_path.to_string(),
                            kind: "field".into(),
                            name: fname.clone(),
                            qualified_name: qname,
                            receiver_type: Some(struct_name.to_string()),
                            signature: field_type.clone(),
                            is_exported: go_is_exported(&fname),
                            start_line: line,
                            end_line: cur.end_position().row as u32 + 1,
                            start_column: col,
                            end_column: cur.end_position().column as u32,
                        });
                    }
                }
            }
            // Emit type_ref for the field's type (or embedded struct!)
            let (pkg_hint, base_type) = match field_type.split_once('.') {
                Some((p, t)) => (p.to_string(), t.to_string()),
                None => (String::new(), field_type.clone()),
            };
            if !base_type.is_empty() && !is_go_builtin_type(&base_type) {
                raw_refs.push(RawRefRecord {
                    source_file: rel_path.to_string(),
                    source_id: struct_id.to_string(),
                    ref_kind: "type_ref".into(),
                    target_name: base_type,
                    target_hint: pkg_hint,
                    alias: if found_name { String::new() } else { "embedded".into() },
                    line,
                    col,
                });
            }
            continue;
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

fn is_go_builtin_type(t: &str) -> bool {
    matches!(
        t,
        "string" | "bool" | "byte" | "rune" | "error" | "any"
            | "int" | "int8" | "int16" | "int32" | "int64"
            | "uint" | "uint8" | "uint16" | "uint32" | "uint64" | "uintptr"
            | "float32" | "float64" | "complex64" | "complex128"
    )
}

fn walk_go_refs(
    node: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    enclosing_id: &str,
    param_types: &HashMap<String, String>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut var_types: HashMap<String, String> = param_types.clone();
    // Light local type inference pass for `h := &Handler{}` / `h := pkg.NewHandler()`
    {
        let mut tstack = vec![node];
        while let Some(cur) = tstack.pop() {
            if cur.is_error() || cur.is_missing() {
                continue;
            }
            if cur.kind() == "short_var_declaration" {
                if let (Some(left), Some(right)) = (
                    cur.child_by_field_name("left"),
                    cur.child_by_field_name("right"),
                ) {
                    let lhs = text_of(left, bytes).split(',').next().unwrap_or("").trim();
                    let rhs = text_of(right, bytes).trim();
                    if !lhs.is_empty() && !var_types.contains_key(lhs) {
                        let inferred = if let Some(rest) = rhs.strip_prefix('&') {
                            rest.split(['{', ' ', '\n']).next().unwrap_or("").trim().to_string()
                        } else if let Some(before_brace) = rhs.split('{').next().filter(|_| rhs.contains('{')) {
                            before_brace.trim().to_string()
                        } else if let Some(before_paren) = rhs.split('(').next().filter(|_| rhs.contains('(')) {
                            let b = before_paren.trim();
                            if let Some((pkg, fn_name)) = b.rsplit_once('.') {
                                if let Some(ty) = fn_name.strip_prefix("New") {
                                    if !ty.is_empty() {
                                        format!("{pkg}.{ty}")
                                    } else {
                                        String::new()
                                    }
                                } else {
                                    String::new()
                                }
                            } else if let Some(ty) = b.strip_prefix("New") {
                                ty.to_string()
                            } else {
                                String::new()
                            }
                        } else {
                            String::new()
                        };
                        if !inferred.is_empty() && !inferred.contains('(') && !inferred.contains(' ') {
                            var_types.insert(lhs.to_string(), inferred);
                        }
                    }
                }
            }
            let mut c = cur.walk();
            for ch in cur.children(&mut c) {
                if !matches!(ch.kind(), "interpreted_string_literal" | "raw_string_literal" | "comment") {
                    tstack.push(ch);
                }
            }
        }
    }

    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "interpreted_string_literal" | "raw_string_literal" | "comment" => continue,
            "call_expression" => {
                if let Some(func_node) = cur.child_by_field_name("function") {
                    let line = func_node.start_position().row as u32 + 1;
                    let col = func_node.start_position().column as u32;
                    match func_node.kind() {
                        "identifier" => {
                            let name = text_of(func_node, bytes);
                            if !name.is_empty() && !is_go_builtin_fn(name) {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "call".into(),
                                    target_name: name.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line,
                                    col,
                                });
                            }
                        }
                        "selector_expression" => {
                            if let (Some(op), Some(field)) = (
                                func_node.child_by_field_name("operand"),
                                func_node.child_by_field_name("field"),
                            ) {
                                let op_text = text_of(op, bytes);
                                let field_text = text_of(field, bytes);
                                if !field_text.is_empty() {
                                    let hint = var_types
                                        .get(op_text)
                                        .cloned()
                                        .unwrap_or_else(|| op_text.to_string());
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "call".into(),
                                        target_name: field_text.to_string(),
                                        target_hint: hint,
                                        alias: op_text.to_string(),
                                        line,
                                        col,
                                    });
                                }
                                // Still walk operand in case of chained `cfg.Cors.Validate()`
                                stack.push(op);
                            }
                        }
                        _ => stack.push(func_node),
                    }
                }
                if let Some(args_node) = cur.child_by_field_name("arguments") {
                    // Extract callback/handler value refs passed directly as call arguments:
                    // e.g. `r.Post("/eval", h.Evaluate)`, `router.Use(authMiddleware)`
                    let mut ac = args_node.walk();
                    for arg in args_node.children(&mut ac) {
                        match arg.kind() {
                            "identifier" => {
                                let name = text_of(arg, bytes);
                                if !name.is_empty() && !is_go_builtin_fn(name) && !matches!(name, "true" | "false" | "nil" | "iota") {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "value_ref".into(),
                                        target_name: name.to_string(),
                                        target_hint: String::new(),
                                        alias: String::new(),
                                        line: arg.start_position().row as u32 + 1,
                                        col: arg.start_position().column as u32,
                                    });
                                }
                            }
                            "selector_expression" => {
                                if let (Some(op), Some(field)) = (
                                    arg.child_by_field_name("operand"),
                                    arg.child_by_field_name("field"),
                                ) {
                                    let op_text = text_of(op, bytes);
                                    let field_text = text_of(field, bytes);
                                    if !field_text.is_empty() && !op_text.contains('(') {
                                        let hint = var_types
                                            .get(op_text)
                                            .cloned()
                                            .unwrap_or_else(|| op_text.to_string());
                                        raw_refs.push(RawRefRecord {
                                            source_file: rel_path.to_string(),
                                            source_id: enclosing_id.to_string(),
                                            ref_kind: "value_ref".into(),
                                            target_name: field_text.to_string(),
                                            target_hint: hint,
                                            alias: op_text.to_string(),
                                            line: arg.start_position().row as u32 + 1,
                                            col: arg.start_position().column as u32,
                                        });
                                        // Walk only operand to avoid emitting a duplicate `field_access` for the same selector!
                                        stack.push(op);
                                        continue;
                                    }
                                }
                                stack.push(arg);
                            }
                            _ => stack.push(arg),
                        }
                    }
                }
                continue;
            }
            "selector_expression" => {
                if let (Some(op), Some(field)) = (
                    cur.child_by_field_name("operand"),
                    cur.child_by_field_name("field"),
                ) {
                    let op_text = text_of(op, bytes);
                    let field_text = text_of(field, bytes);
                    if !field_text.is_empty()
                        && (var_types.contains_key(op_text)
                            || (go_is_exported(field_text) && op_text.len() >= 2 && !op_text.contains('(')))
                    {
                        let line = cur.start_position().row as u32 + 1;
                        let col = cur.start_position().column as u32;
                        let hint = var_types
                            .get(op_text)
                            .cloned()
                            .unwrap_or_else(|| op_text.to_string());
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: enclosing_id.to_string(),
                            ref_kind: "field_access".into(),
                            target_name: field_text.to_string(),
                            target_hint: hint,
                            alias: op_text.to_string(),
                            line,
                            col,
                        });
                    }
                    stack.push(op);
                }
                continue;
            }
            "qualified_type" => {
                if let (Some(pkg), Some(name)) = (
                    cur.child_by_field_name("package"),
                    cur.child_by_field_name("name"),
                ) {
                    let pkg_text = text_of(pkg, bytes);
                    let name_text = text_of(name, bytes);
                    if !name_text.is_empty() {
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: enclosing_id.to_string(),
                            ref_kind: "type_ref".into(),
                            target_name: name_text.to_string(),
                            target_hint: pkg_text.to_string(),
                            alias: String::new(),
                            line: cur.start_position().row as u32 + 1,
                            col: cur.start_position().column as u32,
                        });
                    }
                }
                continue;
            }
            "type_identifier" => {
                let name_text = text_of(cur, bytes);
                if !name_text.is_empty() && !is_go_builtin_type(name_text) {
                    raw_refs.push(RawRefRecord {
                        source_file: rel_path.to_string(),
                        source_id: enclosing_id.to_string(),
                        ref_kind: "type_ref".into(),
                        target_name: name_text.to_string(),
                        target_hint: String::new(),
                        alias: String::new(),
                        line: cur.start_position().row as u32 + 1,
                        col: cur.start_position().column as u32,
                    });
                }
                continue;
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

fn is_go_builtin_fn(name: &str) -> bool {
    matches!(
        name,
        "len" | "cap" | "make" | "new" | "append" | "copy" | "delete" | "close"
            | "panic" | "recover" | "print" | "println" | "complex" | "real" | "imag"
            | "min" | "max" | "clear"
    )
}

// ---------------------------------------------------------------------------
// Rust Extractor (fixes `impl Trait for Type`: attaches methods to `Type` + emits `implements` to `Trait`!)
// ---------------------------------------------------------------------------

fn rust_has_pub(node: tree_sitter::Node) -> bool {
    let mut c = node.walk();
    for ch in node.children(&mut c) {
        if ch.kind() == "visibility_modifier" {
            return true;
        }
    }
    false
}

fn rust_base_type_name(node: tree_sitter::Node, bytes: &[u8]) -> String {
    match node.kind() {
        "type_identifier" | "identifier" => text_of(node, bytes).to_string(),
        "scoped_type_identifier" => node
            .child_by_field_name("name")
            .map(|n| text_of(n, bytes).to_string())
            .unwrap_or_else(|| text_of(node, bytes).to_string()),
        "generic_type" => node
            .child_by_field_name("type")
            .map(|n| rust_base_type_name(n, bytes))
            .unwrap_or_default(),
        "reference_type" => node
            .child_by_field_name("type")
            .map(|n| rust_base_type_name(n, bytes))
            .unwrap_or_default(),
        _ => {
            let raw = text_of(node, bytes)
                .trim()
                .trim_start_matches('&')
                .trim_start_matches("mut ")
                .trim();
            let without_gen = raw.split('<').next().unwrap_or(raw);
            without_gen.rsplit("::").next().unwrap_or(without_gen).trim().to_string()
        }
    }
}

fn extract_rust_param_types(params_node: tree_sitter::Node, bytes: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut c = params_node.walk();
    for ch in params_node.children(&mut c) {
        if ch.kind() == "parameter" {
            if let (Some(pat), Some(ty)) = (
                ch.child_by_field_name("pattern"),
                ch.child_by_field_name("type"),
            ) {
                let pname = text_of(pat, bytes).trim().trim_start_matches("mut ").trim();
                let tname = rust_base_type_name(ty, bytes);
                if !pname.is_empty() && !tname.is_empty() {
                    map.insert(pname.to_string(), tname);
                }
            }
        }
    }
    map
}

fn extract_rust(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let f_id = file_node_id(rel_path);
    extract_rust_items(root, bytes, rel_path, &f_id, None, false, nodes, raw_refs);
}

fn extract_rust_items(
    parent: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    f_id: &str,
    impl_type: Option<&str>,
    is_trait_impl: bool,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut cursor = parent.walk();
    for child in parent.children(&mut cursor) {
        if child.is_error() || child.is_missing() {
            continue;
        }
        match child.kind() {
            "use_declaration" => {
                let use_text = text_of(child, bytes);
                let line = child.start_position().row as u32 + 1;
                let col = child.start_position().column as u32;
                let cleaned = use_text
                    .trim()
                    .trim_start_matches("pub ")
                    .trim_start_matches("pub(crate) ")
                    .trim_start_matches("pub(super) ")
                    .trim_start_matches("use ")
                    .trim_end_matches(';')
                    .trim();
                if cleaned.starts_with("crate::")
                    || cleaned.starts_with("self::")
                    || cleaned.starts_with("super::")
                {
                    let (use_path, alias) = match cleaned.split_once(" as ") {
                        Some((p, a)) => (p.trim(), a.trim().to_string()),
                        None => (cleaned, String::new()),
                    };
                    raw_refs.push(RawRefRecord {
                        source_file: rel_path.to_string(),
                        source_id: f_id.to_string(),
                        ref_kind: "import".into(),
                        target_name: use_path.to_string(),
                        target_hint: "rust_use".into(),
                        alias,
                        line,
                        col,
                    });
                }
            }
            "mod_item" => {
                if let Some(name_node) = child.child_by_field_name("name") {
                    let name = text_of(name_node, bytes).to_string();
                    let line = child.start_position().row as u32 + 1;
                    let end_line = child.end_position().row as u32 + 1;
                    let id = format!("{rel_path}::{name}@{line}");
                    nodes.push(NodeRecord {
                        id: id.clone(),
                        file_path: rel_path.to_string(),
                        kind: "module".into(),
                        name: name.clone(),
                        qualified_name: name.clone(),
                        receiver_type: None,
                        signature: first_line_sig(child, bytes),
                        is_exported: rust_has_pub(child),
                        start_line: line,
                        end_line,
                        start_column: child.start_position().column as u32,
                        end_column: child.end_position().column as u32,
                    });
                    if let Some(body) = child.child_by_field_name("body") {
                        extract_rust_items(body, bytes, rel_path, f_id, None, false, nodes, raw_refs);
                    } else {
                        // External `mod foo;`
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: f_id.to_string(),
                            ref_kind: "import".into(),
                            target_name: format!("self::{name}"),
                            target_hint: "rust_mod".into(),
                            alias: name,
                            line,
                            col: child.start_position().column as u32,
                        });
                    }
                }
            }
            "function_item" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let start_line = child.start_position().row as u32 + 1;
                let end_line = child.end_position().row as u32 + 1;
                let (kind, qname, recv) = match impl_type {
                    Some(ty) => ("method", format!("{ty}::{name}"), Some(ty.to_string())),
                    None => ("function", name.clone(), None),
                };
                let id = format!("{rel_path}::{qname}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: kind.into(),
                    name,
                    qualified_name: qname,
                    receiver_type: recv,
                    signature: first_line_sig(child, bytes),
                    is_exported: rust_has_pub(child) || is_trait_impl,
                    start_line,
                    end_line,
                    start_column: child.start_position().column as u32,
                    end_column: child.end_position().column as u32,
                });
                let mut param_types = child
                    .child_by_field_name("parameters")
                    .map(|p| extract_rust_param_types(p, bytes))
                    .unwrap_or_default();
                if let Some(ty) = impl_type {
                    param_types.insert("self".into(), ty.to_string());
                    param_types.insert("Self".into(), ty.to_string());
                }
                walk_rust_refs(child, bytes, rel_path, &id, &param_types, raw_refs);
            }
            "struct_item" | "enum_item" | "trait_item" | "type_item" | "const_item" | "static_item" => {
                let Some(name_node) = child.child_by_field_name("name") else {
                    continue;
                };
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let kind = match child.kind() {
                    "struct_item" => "struct",
                    "enum_item" => "enum",
                    "trait_item" => "trait",
                    "type_item" => "type",
                    _ => "const",
                };
                let start_line = child.start_position().row as u32 + 1;
                let end_line = child.end_position().row as u32 + 1;
                let id = format!("{rel_path}::{name}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: kind.into(),
                    name: name.clone(),
                    qualified_name: name.clone(),
                    receiver_type: None,
                    signature: first_line_sig(child, bytes),
                    is_exported: rust_has_pub(child),
                    start_line,
                    end_line,
                    start_column: child.start_position().column as u32,
                    end_column: child.end_position().column as u32,
                });
                if child.kind() == "struct_item" {
                    if let Some(body) = child.child_by_field_name("body") {
                        extract_rust_struct_fields(body, bytes, rel_path, &name, &id, nodes, raw_refs);
                    }
                } else if child.kind() == "enum_item" {
                    if let Some(body) = child.child_by_field_name("body") {
                        extract_rust_enum_variants(body, bytes, rel_path, &name, rust_has_pub(child), nodes);
                    }
                    let empty = HashMap::new();
                    walk_rust_refs(child, bytes, rel_path, &id, &empty, raw_refs);
                } else {
                    let empty = HashMap::new();
                    walk_rust_refs(child, bytes, rel_path, &id, &empty, raw_refs);
                }
            }
            "impl_item" => {
                // CRITICAL FIX over codegraph-kernel:
                // `impl Trait for Type` has field `trait` = Trait and field `type` = Type.
                // Attach all methods to `Type` (`receiver_type = Type`) AND emit `implements` edge to `Trait`!
                let Some(type_node) = child.child_by_field_name("type") else {
                    continue;
                };
                let target_type = rust_base_type_name(type_node, bytes);
                if target_type.is_empty() {
                    continue;
                }
                let trait_impl = child.child_by_field_name("trait").is_some();
                if let Some(trait_node) = child.child_by_field_name("trait") {
                    let trait_name = rust_base_type_name(trait_node, bytes);
                    if !trait_name.is_empty() {
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: format!("{rel_path}::{target_type}"),
                            ref_kind: "implements".into(),
                            target_name: trait_name,
                            target_hint: target_type.clone(),
                            alias: String::new(),
                            line: child.start_position().row as u32 + 1,
                            col: child.start_position().column as u32,
                        });
                    }
                }
                if let Some(body) = child.child_by_field_name("body") {
                    extract_rust_items(
                        body,
                        bytes,
                        rel_path,
                        f_id,
                        Some(&target_type),
                        trait_impl,
                        nodes,
                        raw_refs,
                    );
                }
            }
            _ => {}
        }
    }
}

fn extract_rust_struct_fields(
    body: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    struct_name: &str,
    struct_id: &str,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut c = body.walk();
    for ch in body.children(&mut c) {
        if ch.kind() == "field_declaration" {
            if let (Some(name_node), Some(ty_node)) = (
                ch.child_by_field_name("name"),
                ch.child_by_field_name("type"),
            ) {
                let fname = text_of(name_node, bytes).to_string();
                let ftype = rust_base_type_name(ty_node, bytes);
                let line = ch.start_position().row as u32 + 1;
                if !fname.is_empty() {
                    let qname = format!("{struct_name}.{fname}");
                    nodes.push(NodeRecord {
                        id: format!("{rel_path}::{qname}@{line}"),
                        file_path: rel_path.to_string(),
                        kind: "field".into(),
                        name: fname,
                        qualified_name: qname,
                        receiver_type: Some(struct_name.to_string()),
                        signature: ftype.clone(),
                        is_exported: rust_has_pub(ch),
                        start_line: line,
                        end_line: ch.end_position().row as u32 + 1,
                        start_column: ch.start_position().column as u32,
                        end_column: ch.end_position().column as u32,
                    });
                }
                if !ftype.is_empty() && !is_rust_builtin_type(&ftype) {
                    raw_refs.push(RawRefRecord {
                        source_file: rel_path.to_string(),
                        source_id: struct_id.to_string(),
                        ref_kind: "type_ref".into(),
                        target_name: ftype,
                        target_hint: String::new(),
                        alias: String::new(),
                        line,
                        col: ty_node.start_position().column as u32,
                    });
                }
            }
        }
    }
}

fn is_rust_builtin_type(t: &str) -> bool {
    matches!(
        t,
        "bool" | "char" | "str" | "String" | "usize" | "isize"
            | "u8" | "u16" | "u32" | "u64" | "u128"
            | "i8" | "i16" | "i32" | "i64" | "i128"
            | "f32" | "f64" | "Option" | "Result" | "Vec" | "Box" | "Arc" | "Rc"
            | "HashMap" | "HashSet" | "BTreeMap" | "BTreeSet" | "Self"
    )
}

fn extract_rust_enum_variants(
    body: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    enum_name: &str,
    enum_exported: bool,
    nodes: &mut Vec<NodeRecord>,
) {
    let mut c = body.walk();
    for ch in body.children(&mut c) {
        if ch.kind() == "enum_variant" {
            if let Some(name_node) = ch.child_by_field_name("name") {
                let vname = text_of(name_node, bytes).to_string();
                if !vname.is_empty() {
                    let line = ch.start_position().row as u32 + 1;
                    let qname = format!("{enum_name}::{vname}");
                    nodes.push(NodeRecord {
                        id: format!("{rel_path}::{qname}@{line}"),
                        file_path: rel_path.to_string(),
                        kind: "enum_variant".into(),
                        name: vname,
                        qualified_name: qname,
                        receiver_type: Some(enum_name.to_string()),
                        signature: first_line_sig(ch, bytes),
                        is_exported: enum_exported,
                        start_line: line,
                        end_line: ch.end_position().row as u32 + 1,
                        start_column: ch.start_position().column as u32,
                        end_column: ch.end_position().column as u32,
                    });
                }
            }
        }
    }
}

fn extract_ts_enum_members(
    body: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    enum_name: &str,
    enum_exported: bool,
    nodes: &mut Vec<NodeRecord>,
) {
    let mut c = body.walk();
    for ch in body.children(&mut c) {
        let name_node = match ch.kind() {
            "enum_assignment" => ch.child_by_field_name("name"),
            "property_identifier" => Some(ch),
            _ => None,
        };
        if let Some(nn) = name_node {
            let mname = text_of(nn, bytes).to_string();
            if !mname.is_empty() {
                let line = ch.start_position().row as u32 + 1;
                let qname = format!("{enum_name}.{mname}");
                nodes.push(NodeRecord {
                    id: format!("{rel_path}::{qname}@{line}"),
                    file_path: rel_path.to_string(),
                    kind: "enum_member".into(),
                    name: mname,
                    qualified_name: qname,
                    receiver_type: Some(enum_name.to_string()),
                    signature: first_line_sig(ch, bytes),
                    is_exported: enum_exported,
                    start_line: line,
                    end_line: ch.end_position().row as u32 + 1,
                    start_column: ch.start_position().column as u32,
                    end_column: ch.end_position().column as u32,
                });
            }
        }
    }
}

fn walk_rust_refs(
    node: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    enclosing_id: &str,
    param_types: &HashMap<String, String>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "string_literal" | "raw_string_literal" | "line_comment" | "block_comment" => continue,
            "call_expression" => {
                if let Some(func_node) = cur.child_by_field_name("function") {
                    let line = func_node.start_position().row as u32 + 1;
                    let col = func_node.start_position().column as u32;
                    match func_node.kind() {
                        "identifier" => {
                            let name = text_of(func_node, bytes);
                            if !name.is_empty() {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "call".into(),
                                    target_name: name.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line,
                                    col,
                                });
                            }
                        }
                        "field_expression" => {
                            if let (Some(val), Some(field)) = (
                                func_node.child_by_field_name("value"),
                                func_node.child_by_field_name("field"),
                            ) {
                                let val_text = text_of(val, bytes);
                                let field_text = text_of(field, bytes);
                                if !field_text.is_empty() {
                                    let hint = param_types
                                        .get(val_text)
                                        .cloned()
                                        .unwrap_or_else(|| val_text.to_string());
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "call".into(),
                                        target_name: field_text.to_string(),
                                        target_hint: hint,
                                        alias: val_text.to_string(),
                                        line,
                                        col,
                                    });
                                }
                                stack.push(val);
                            }
                        }
                        "scoped_identifier" => {
                            if let Some(name_node) = func_node.child_by_field_name("name") {
                                let name = text_of(name_node, bytes);
                                let raw_path_hint = func_node
                                    .child_by_field_name("path")
                                    .map(|p| text_of(p, bytes).to_string())
                                    .unwrap_or_default();
                                let path_hint = param_types
                                    .get(&raw_path_hint)
                                    .cloned()
                                    .unwrap_or(raw_path_hint);
                                if !name.is_empty() {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "call".into(),
                                        target_name: name.to_string(),
                                        target_hint: path_hint,
                                        alias: "::".into(),
                                        line,
                                        col,
                                    });
                                }
                            }
                        }
                        _ => stack.push(func_node),
                    }
                }
                if let Some(args_node) = cur.child_by_field_name("arguments") {
                    let mut ac = args_node.walk();
                    for arg in args_node.children(&mut ac) {
                        match arg.kind() {
                            "identifier" => {
                                let name = text_of(arg, bytes);
                                if !name.is_empty() && !matches!(name, "true" | "false" | "self" | "None") {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "value_ref".into(),
                                        target_name: name.to_string(),
                                        target_hint: String::new(),
                                        alias: String::new(),
                                        line: arg.start_position().row as u32 + 1,
                                        col: arg.start_position().column as u32,
                                    });
                                }
                            }
                            "field_expression" => {
                                if let (Some(val), Some(field)) = (
                                    arg.child_by_field_name("value"),
                                    arg.child_by_field_name("field"),
                                ) {
                                    let val_text = text_of(val, bytes);
                                    let field_text = text_of(field, bytes);
                                    if !field_text.is_empty() {
                                        let hint = param_types
                                            .get(val_text)
                                            .cloned()
                                            .unwrap_or_else(|| val_text.to_string());
                                        raw_refs.push(RawRefRecord {
                                            source_file: rel_path.to_string(),
                                            source_id: enclosing_id.to_string(),
                                            ref_kind: "value_ref".into(),
                                            target_name: field_text.to_string(),
                                            target_hint: hint,
                                            alias: val_text.to_string(),
                                            line: arg.start_position().row as u32 + 1,
                                            col: arg.start_position().column as u32,
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    stack.push(args_node);
                }
                continue;
            }
            "field_expression" => {
                if let (Some(val), Some(field)) = (
                    cur.child_by_field_name("value"),
                    cur.child_by_field_name("field"),
                ) {
                    let val_text = text_of(val, bytes);
                    let field_text = text_of(field, bytes);
                    if !field_text.is_empty() && param_types.contains_key(val_text) {
                        let hint = param_types
                            .get(val_text)
                            .cloned()
                            .unwrap_or_else(|| val_text.to_string());
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: enclosing_id.to_string(),
                            ref_kind: "field_access".into(),
                            target_name: field_text.to_string(),
                            target_hint: hint,
                            alias: val_text.to_string(),
                            line: cur.start_position().row as u32 + 1,
                            col: cur.start_position().column as u32,
                        });
                    }
                    stack.push(val);
                }
                continue;
            }
            "scoped_identifier" | "scoped_type_identifier" => {
                if let Some(name_node) = cur.child_by_field_name("name") {
                    let name = text_of(name_node, bytes);
                    let raw_path_hint = cur
                        .child_by_field_name("path")
                        .map(|p| text_of(p, bytes).to_string())
                        .unwrap_or_default();
                    let path_hint = param_types
                        .get(&raw_path_hint)
                        .cloned()
                        .unwrap_or(raw_path_hint);
                    if !name.is_empty() {
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: enclosing_id.to_string(),
                            ref_kind: "value_ref".into(),
                            target_name: name.to_string(),
                            target_hint: path_hint,
                            alias: "::".into(),
                            line: cur.start_position().row as u32 + 1,
                            col: cur.start_position().column as u32,
                        });
                    }
                }
                continue;
            }
            "type_identifier" => {
                let tname = text_of(cur, bytes);
                if !tname.is_empty() && !is_rust_builtin_type(tname) {
                    raw_refs.push(RawRefRecord {
                        source_file: rel_path.to_string(),
                        source_id: enclosing_id.to_string(),
                        ref_kind: "type_ref".into(),
                        target_name: tname.to_string(),
                        target_hint: String::new(),
                        alias: String::new(),
                        line: cur.start_position().row as u32 + 1,
                        col: cur.start_position().column as u32,
                    });
                }
                continue;
            }
            "token_tree" => {
                // Macro argument bodies (e.g. `assert_eq!(foo(), 42)`) parse as flat `token_tree`s,
                // not `call_expression`s; emit `call` refs for `ident(...)` inside macro invocations.
                let mut tc = cur.walk();
                let tchildren: Vec<tree_sitter::Node> = cur.children(&mut tc).collect();
                for i in 0..tchildren.len() {
                    if tchildren[i].kind() == "identifier"
                        && i + 1 < tchildren.len()
                        && tchildren[i + 1].kind() == "token_tree"
                        && text_of(tchildren[i + 1], bytes).starts_with('(')
                    {
                        let name = text_of(tchildren[i], bytes);
                        if !name.is_empty() {
                            let prev_dot = i > 0 && text_of(tchildren[i - 1], bytes) == ".";
                            let prev_colons = i > 0 && text_of(tchildren[i - 1], bytes) == "::";
                            let (macro_hint, macro_alias) = if prev_colons {
                                let raw_path = if i >= 2 {
                                    text_of(tchildren[i - 2], bytes).to_string()
                                } else {
                                    String::new()
                                };
                                let resolved = param_types
                                    .get(&raw_path)
                                    .cloned()
                                    .unwrap_or(raw_path);
                                (resolved, "::".to_string())
                            } else if prev_dot {
                                ("macro_recv".to_string(), "macro_recv".to_string())
                            } else {
                                (String::new(), String::new())
                            };
                            raw_refs.push(RawRefRecord {
                                source_file: rel_path.to_string(),
                                source_id: enclosing_id.to_string(),
                                ref_kind: "call".into(),
                                target_name: name.to_string(),
                                target_hint: macro_hint,
                                alias: macro_alias,
                                line: tchildren[i].start_position().row as u32 + 1,
                                col: tchildren[i].start_position().column as u32,
                            });
                        }
                    }
                    stack.push(tchildren[i]);
                }
                continue;
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// TypeScript / TSX / JavaScript Extractor (oxc_resolver + containment!)
// ---------------------------------------------------------------------------

fn extract_ts_param_types(params_node: tree_sitter::Node, bytes: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut c = params_node.walk();
    for ch in params_node.children(&mut c) {
        if matches!(ch.kind(), "required_parameter" | "optional_parameter") {
            let pname = ch
                .child_by_field_name("pattern")
                .map(|n| text_of(n, bytes).trim().to_string())
                .unwrap_or_default();
            if let Some(ty_ann) = ch.child_by_field_name("type") {
                let raw = text_of(ty_ann, bytes).trim().trim_start_matches(':').trim();
                let base = raw
                    .split(['<', '|', '&', '[', ' '])
                    .next()
                    .unwrap_or("")
                    .trim();
                if !pname.is_empty() && !base.is_empty() && !is_ts_builtin_type(base) {
                    map.insert(pname, base.to_string());
                }
            }
        }
    }
    map
}

fn is_ts_builtin_type(t: &str) -> bool {
    matches!(
        t,
        "string" | "number" | "boolean" | "void" | "any" | "unknown" | "never" | "null"
            | "undefined" | "object" | "symbol" | "bigint" | "Promise" | "Array" | "Record"
            | "Map" | "Set" | "Partial" | "Required" | "Readonly" | "Pick" | "Omit"
            | "Error" | "Date" | "RegExp" | "Buffer" | "Uint8Array"
    )
}

fn extract_js_ts(
    root: tree_sitter::Node,
    bytes: &[u8],
    abs_path: &Path,
    rel_path: &str,
    canonical_root: &Path,
    js_resolver: &Resolver,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let f_id = file_node_id(rel_path);
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        if child.is_error() || child.is_missing() {
            continue;
        }
        match child.kind() {
            "import_statement" => {
                extract_ts_import(
                    child,
                    bytes,
                    abs_path,
                    rel_path,
                    &f_id,
                    canonical_root,
                    js_resolver,
                    raw_refs,
                );
            }
            "export_statement" => {
                if let Some(source_node) = child.child_by_field_name("source") {
                    extract_ts_reexport(
                        child,
                        source_node,
                        bytes,
                        abs_path,
                        rel_path,
                        &f_id,
                        canonical_root,
                        js_resolver,
                        raw_refs,
                    );
                } else if let Some(decl) = child.child_by_field_name("declaration") {
                    extract_ts_decl(decl, bytes, abs_path, rel_path, canonical_root, js_resolver, true, nodes, raw_refs);
                } else {
                    // Check for `export default ...` or standalone `export { local, local as exported }`
                    let mut has_default = false;
                    {
                        let mut dc = child.walk();
                        for sub in child.children(&mut dc) {
                            if !sub.is_named() && sub.kind() == "default" {
                                has_default = true;
                                break;
                            }
                        }
                    }
                    let mut c2 = child.walk();
                    for sub in child.children(&mut c2) {
                        if sub.kind() == "export_clause" {
                            let mut c3 = sub.walk();
                            for spec in sub.children(&mut c3) {
                                if spec.kind() == "export_specifier" {
                                    let local = spec
                                        .child_by_field_name("name")
                                        .map(|n| text_of(n, bytes))
                                        .unwrap_or("");
                                    if !local.is_empty() {
                                        for n in nodes.iter_mut() {
                                            if n.file_path == rel_path && n.receiver_type.is_none() && n.name == local {
                                                n.is_exported = true;
                                            }
                                        }
                                    }
                                }
                            }
                        } else if has_default && sub.kind() == "identifier" {
                            let local = text_of(sub, bytes);
                            if !local.is_empty() {
                                for n in nodes.iter_mut() {
                                    if n.file_path == rel_path && n.receiver_type.is_none() && n.name == local {
                                        n.is_exported = true;
                                    }
                                }
                            }
                        } else if matches!(
                            sub.kind(),
                            "function_declaration"
                                | "class_declaration"
                                | "abstract_class_declaration"
                                | "interface_declaration"
                                | "type_alias_declaration"
                                | "enum_declaration"
                                | "lexical_declaration"
                                | "variable_declaration"
                        ) {
                            extract_ts_decl(sub, bytes, abs_path, rel_path, canonical_root, js_resolver, true, nodes, raw_refs);
                        }
                    }
                }
            }
            "function_declaration"
            | "class_declaration"
            | "abstract_class_declaration"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
            | "lexical_declaration"
            | "variable_declaration" => {
                extract_ts_decl(child, bytes, abs_path, rel_path, canonical_root, js_resolver, false, nodes, raw_refs);
            }
            _ => {
                let empty = HashMap::new();
                walk_ts_refs(child, bytes, abs_path, rel_path, canonical_root, js_resolver, &f_id, &empty, raw_refs);
            }
        }
    }
}

fn has_type_keyword_child(node: tree_sitter::Node) -> bool {
    let name_start = node.child_by_field_name("name").map(|n| n.start_byte());
    let mut c = node.walk();
    for ch in node.children(&mut c) {
        if !ch.is_named() && ch.kind() == "type" {
            if name_start.is_none_or(|ns| ch.start_byte() < ns) {
                return true;
            }
        }
    }
    false
}

fn extract_ts_import(
    stmt: tree_sitter::Node,
    bytes: &[u8],
    abs_path: &Path,
    rel_path: &str,
    f_id: &str,
    canonical_root: &Path,
    js_resolver: &Resolver,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let Some(source_node) = stmt.child_by_field_name("source") else {
        return;
    };
    let specifier = unquote(text_of(source_node, bytes));
    if specifier.is_empty() {
        return;
    }
    let Some(resolved) = ModuleResolver::resolve_workspace_specifier(
        js_resolver,
        abs_path,
        &specifier,
        canonical_root,
    ) else {
        return;
    };
    let target_rel = rel_posix(&resolved, canonical_root);
    let line = stmt.start_position().row as u32 + 1;
    let col = stmt.start_position().column as u32;
    let stmt_is_type = has_type_keyword_child(stmt);

    let mut symbols: Vec<(String, String, bool)> = Vec::new();
    let mut stack = vec![stmt];
    while let Some(cur) = stack.pop() {
        match cur.kind() {
            "import_specifier" => {
                let orig = cur
                    .child_by_field_name("name")
                    .map(|n| text_of(n, bytes).to_string())
                    .unwrap_or_default();
                let local = cur
                    .child_by_field_name("alias")
                    .map(|n| text_of(n, bytes).to_string())
                    .unwrap_or_else(|| orig.clone());
                let is_type = stmt_is_type || has_type_keyword_child(cur);
                if !orig.is_empty() {
                    symbols.push((orig, local, is_type));
                }
                continue;
            }
            "namespace_import" => {
                let mut c = cur.walk();
                let alias = cur
                    .children(&mut c)
                    .find(|n| n.kind() == "identifier")
                    .map(|n| text_of(n, bytes).to_string())
                    .unwrap_or_else(|| "*".into());
                symbols.push(("*".into(), alias, stmt_is_type));
                continue;
            }
            "import_clause" => {
                let mut c = cur.walk();
                for sub in cur.children(&mut c) {
                    if sub.kind() == "identifier" {
                        symbols.push(("default".into(), text_of(sub, bytes).to_string(), stmt_is_type));
                    } else {
                        stack.push(sub);
                    }
                }
                continue;
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            if ch.kind() != "string" {
                stack.push(ch);
            }
        }
    }

    if symbols.is_empty() {
        // Side-effect import `import "./side_effect.ts"`
        raw_refs.push(RawRefRecord {
            source_file: rel_path.to_string(),
            source_id: f_id.to_string(),
            ref_kind: if stmt_is_type { "type_import" } else { "import" }.into(),
            target_name: String::new(),
            target_hint: target_rel,
            alias: specifier,
            line,
            col,
        });
    } else {
        for (orig, local, is_type) in symbols {
            raw_refs.push(RawRefRecord {
                source_file: rel_path.to_string(),
                source_id: f_id.to_string(),
                ref_kind: if is_type { "type_import" } else { "import" }.into(),
                target_name: orig,
                target_hint: target_rel.clone(),
                alias: local,
                line,
                col,
            });
        }
    }
}

fn extract_ts_reexport(
    stmt: tree_sitter::Node,
    source_node: tree_sitter::Node,
    bytes: &[u8],
    abs_path: &Path,
    rel_path: &str,
    f_id: &str,
    canonical_root: &Path,
    js_resolver: &Resolver,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let specifier = unquote(text_of(source_node, bytes));
    if specifier.is_empty() {
        return;
    }
    let Some(resolved) = ModuleResolver::resolve_workspace_specifier(
        js_resolver,
        abs_path,
        &specifier,
        canonical_root,
    ) else {
        return;
    };
    let target_rel = rel_posix(&resolved, canonical_root);
    let line = stmt.start_position().row as u32 + 1;
    let col = stmt.start_position().column as u32;
    let stmt_is_type = has_type_keyword_child(stmt);

    let mut found_clause = false;
    let mut c = stmt.walk();
    for sub in stmt.children(&mut c) {
        if sub.kind() == "export_clause" {
            found_clause = true;
            let mut c2 = sub.walk();
            for spec in sub.children(&mut c2) {
                if spec.kind() == "export_specifier" {
                    let orig = spec
                        .child_by_field_name("name")
                        .map(|n| text_of(n, bytes).to_string())
                        .unwrap_or_default();
                    let exported = spec
                        .child_by_field_name("alias")
                        .map(|n| text_of(n, bytes).to_string())
                        .unwrap_or_else(|| orig.clone());
                    let is_type = stmt_is_type || has_type_keyword_child(spec);
                    if !orig.is_empty() {
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: f_id.to_string(),
                            ref_kind: if is_type { "type_reexport" } else { "reexport" }.into(),
                            target_name: orig,
                            target_hint: target_rel.clone(),
                            alias: exported,
                            line: spec.start_position().row as u32 + 1,
                            col: spec.start_position().column as u32,
                        });
                    }
                }
            }
        } else if sub.kind() == "namespace_export" {
            found_clause = true;
            let mut c2 = sub.walk();
            let alias = sub
                .children(&mut c2)
                .find(|n| n.kind() == "identifier")
                .map(|n| text_of(n, bytes).to_string())
                .unwrap_or_else(|| "*".into());
            raw_refs.push(RawRefRecord {
                source_file: rel_path.to_string(),
                source_id: f_id.to_string(),
                ref_kind: if stmt_is_type { "type_reexport" } else { "reexport" }.into(),
                target_name: "*".into(),
                target_hint: target_rel.clone(),
                alias,
                line,
                col,
            });
        }
    }
    if !found_clause {
        // `export * from "./mod"` or `export type * from "./mod"`
        raw_refs.push(RawRefRecord {
            source_file: rel_path.to_string(),
            source_id: f_id.to_string(),
            ref_kind: if stmt_is_type { "type_reexport" } else { "reexport" }.into(),
            target_name: "*".into(),
            target_hint: target_rel,
            alias: "*".into(),
            line,
            col,
        });
    }
}

fn extract_ts_object_type_fields(
    body: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    type_name: &str,
    is_exported: bool,
    nodes: &mut Vec<NodeRecord>,
) {
    let mut c = body.walk();
    for prop in body.children(&mut c) {
        if prop.kind() == "property_signature" {
            if let Some(pname_node) = prop.child_by_field_name("name") {
                let pname = text_of(pname_node, bytes).to_string();
                let ptype = prop
                    .child_by_field_name("type")
                    .map(|t| {
                        text_of(t, bytes)
                            .trim()
                            .trim_start_matches(':')
                            .trim()
                            .split(['<', '|', '&', '[', ' '])
                            .next()
                            .unwrap_or("")
                            .to_string()
                    })
                    .unwrap_or_default();
                if !pname.is_empty() {
                    let pline = prop.start_position().row as u32 + 1;
                    let qname = format!("{type_name}.{pname}");
                    nodes.push(NodeRecord {
                        id: format!("{rel_path}::{qname}@{pline}"),
                        file_path: rel_path.to_string(),
                        kind: "field".into(),
                        name: pname,
                        qualified_name: qname,
                        receiver_type: Some(type_name.to_string()),
                        signature: ptype,
                        is_exported,
                        start_line: pline,
                        end_line: prop.end_position().row as u32 + 1,
                        start_column: prop.start_position().column as u32,
                        end_column: prop.end_position().column as u32,
                    });
                }
            }
        }
    }
}

fn extract_ts_decl(
    decl: tree_sitter::Node,
    bytes: &[u8],
    abs_path: &Path,
    rel_path: &str,
    canonical_root: &Path,
    js_resolver: &Resolver,
    is_exported: bool,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    match decl.kind() {
        "function_declaration" => {
            let Some(name_node) = decl.child_by_field_name("name") else {
                return;
            };
            let name = text_of(name_node, bytes).to_string();
            if name.is_empty() {
                return;
            }
            let start_line = decl.start_position().row as u32 + 1;
            let end_line = decl.end_position().row as u32 + 1;
            let id = format!("{rel_path}::{name}@{start_line}");
            nodes.push(NodeRecord {
                id: id.clone(),
                file_path: rel_path.to_string(),
                kind: "function".into(),
                name: name.clone(),
                qualified_name: name,
                receiver_type: None,
                signature: first_line_sig(decl, bytes),
                is_exported,
                start_line,
                end_line,
                start_column: decl.start_position().column as u32,
                end_column: decl.end_position().column as u32,
            });
            let param_types = decl
                .child_by_field_name("parameters")
                .map(|p| extract_ts_param_types(p, bytes))
                .unwrap_or_default();
            walk_ts_refs(decl, bytes, abs_path, rel_path, canonical_root, js_resolver, &id, &param_types, raw_refs);
        }
        "class_declaration" | "abstract_class_declaration" => {
            let Some(name_node) = decl.child_by_field_name("name") else {
                return;
            };
            let name = text_of(name_node, bytes).to_string();
            if name.is_empty() {
                return;
            }
            let start_line = decl.start_position().row as u32 + 1;
            let end_line = decl.end_position().row as u32 + 1;
            let id = format!("{rel_path}::{name}@{start_line}");
            nodes.push(NodeRecord {
                id: id.clone(),
                file_path: rel_path.to_string(),
                kind: "class".into(),
                name: name.clone(),
                qualified_name: name.clone(),
                receiver_type: None,
                signature: first_line_sig(decl, bytes),
                is_exported,
                start_line,
                end_line,
                start_column: decl.start_position().column as u32,
                end_column: decl.end_position().column as u32,
            });
            // Extract `extends` / `implements`
            extract_ts_heritage(decl, bytes, rel_path, &id, &name, raw_refs);
            // Extract methods & fields
            if let Some(body) = decl.child_by_field_name("body") {
                let mut c = body.walk();
                for member in body.children(&mut c) {
                    if member.kind() == "method_definition" {
                        if let Some(mname_node) = member.child_by_field_name("name") {
                            let mname = text_of(mname_node, bytes).to_string();
                            if !mname.is_empty() {
                                let mstart = member.start_position().row as u32 + 1;
                                let qname = format!("{name}.{mname}");
                                let mid = format!("{rel_path}::{qname}@{mstart}");
                                let mut is_nonpublic = mname == "constructor" || mname.starts_with('#');
                                {
                                    let mut mc = member.walk();
                                    for sub in member.children(&mut mc) {
                                        if sub.kind() == "accessibility_modifier" {
                                            let acc = text_of(sub, bytes);
                                            if acc == "private" || acc == "protected" {
                                                is_nonpublic = true;
                                            }
                                        }
                                    }
                                }
                                nodes.push(NodeRecord {
                                    id: mid.clone(),
                                    file_path: rel_path.to_string(),
                                    kind: "method".into(),
                                    name: mname,
                                    qualified_name: qname,
                                    receiver_type: Some(name.clone()),
                                    signature: first_line_sig(member, bytes),
                                    is_exported: is_exported && !is_nonpublic,
                                    start_line: mstart,
                                    end_line: member.end_position().row as u32 + 1,
                                    start_column: member.start_position().column as u32,
                                    end_column: member.end_position().column as u32,
                                });
                                let mut ptypes = member
                                    .child_by_field_name("parameters")
                                    .map(|p| extract_ts_param_types(p, bytes))
                                    .unwrap_or_default();
                                ptypes.insert("this".into(), name.clone());
                                walk_ts_refs(member, bytes, abs_path, rel_path, canonical_root, js_resolver, &mid, &ptypes, raw_refs);
                            }
                        }
                    } else if member.kind() == "public_field_definition" {
                        if let Some(fname_node) = member.child_by_field_name("name") {
                            let fname = text_of(fname_node, bytes).to_string();
                            let ftype = member
                                .child_by_field_name("type")
                                .map(|t| {
                                    text_of(t, bytes)
                                        .trim()
                                        .trim_start_matches(':')
                                        .trim()
                                        .split(['<', '|', '&', '[', ' '])
                                        .next()
                                        .unwrap_or("")
                                        .to_string()
                                })
                                .unwrap_or_default();
                            if !fname.is_empty() {
                                let fline = member.start_position().row as u32 + 1;
                                let qname = format!("{name}.{fname}");
                                nodes.push(NodeRecord {
                                    id: format!("{rel_path}::{qname}@{fline}"),
                                    file_path: rel_path.to_string(),
                                    kind: "field".into(),
                                    name: fname,
                                    qualified_name: qname,
                                    receiver_type: Some(name.clone()),
                                    signature: ftype,
                                    is_exported,
                                    start_line: fline,
                                    end_line: member.end_position().row as u32 + 1,
                                    start_column: member.start_position().column as u32,
                                    end_column: member.end_position().column as u32,
                                });
                            }
                        }
                    }
                }
            }
        }
        "interface_declaration" | "type_alias_declaration" | "enum_declaration" => {
            let Some(name_node) = decl.child_by_field_name("name") else {
                return;
            };
            let name = text_of(name_node, bytes).to_string();
            if name.is_empty() {
                return;
            }
            let kind = match decl.kind() {
                "interface_declaration" => "interface",
                "type_alias_declaration" => "type",
                _ => "enum",
            };
            let start_line = decl.start_position().row as u32 + 1;
            let end_line = decl.end_position().row as u32 + 1;
            let id = format!("{rel_path}::{name}@{start_line}");
            nodes.push(NodeRecord {
                id: id.clone(),
                file_path: rel_path.to_string(),
                kind: kind.into(),
                name: name.clone(),
                qualified_name: name.clone(),
                receiver_type: None,
                signature: first_line_sig(decl, bytes),
                is_exported,
                start_line,
                end_line,
                start_column: decl.start_position().column as u32,
                end_column: decl.end_position().column as u32,
            });
            if decl.kind() == "interface_declaration" {
                extract_ts_heritage(decl, bytes, rel_path, &id, &name, raw_refs);
                if let Some(body) = decl.child_by_field_name("body") {
                    extract_ts_object_type_fields(body, bytes, rel_path, &name, is_exported, nodes);
                }
            } else if decl.kind() == "type_alias_declaration" {
                if let Some(val) = decl.child_by_field_name("value") {
                    let mut tstack = vec![val];
                    while let Some(cur) = tstack.pop() {
                        if cur.kind() == "object_type" {
                            extract_ts_object_type_fields(cur, bytes, rel_path, &name, is_exported, nodes);
                        } else if cur.kind() == "intersection_type" || cur.kind() == "parenthesized_type" {
                            let mut tc = cur.walk();
                            for ch in cur.children(&mut tc) {
                                tstack.push(ch);
                            }
                        }
                    }
                }
            } else if decl.kind() == "enum_declaration" {
                if let Some(body) = decl.child_by_field_name("body") {
                    extract_ts_enum_members(body, bytes, rel_path, &name, is_exported, nodes);
                }
            }
            let empty = HashMap::new();
            walk_ts_refs(decl, bytes, abs_path, rel_path, canonical_root, js_resolver, &id, &empty, raw_refs);
        }
        "lexical_declaration" | "variable_declaration" => {
            let mut c = decl.walk();
            for sub in decl.children(&mut c) {
                if sub.kind() != "variable_declarator" {
                    continue;
                }
                let Some(name_node) = sub.child_by_field_name("name") else {
                    continue;
                };
                if name_node.kind() != "identifier" {
                    continue;
                }
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let val = sub.child_by_field_name("value");
                let is_fn = val.is_some_and(|v| is_ts_callable_component_expr(v, bytes));
                let start_line = sub.start_position().row as u32 + 1;
                let end_line = sub.end_position().row as u32 + 1;
                let id = format!("{rel_path}::{name}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: if is_fn { "function" } else { "const" }.into(),
                    name: name.clone(),
                    qualified_name: name,
                    receiver_type: None,
                    signature: first_line_sig(decl, bytes),
                    is_exported,
                    start_line,
                    end_line,
                    start_column: sub.start_position().column as u32,
                    end_column: sub.end_position().column as u32,
                });
                let ptypes = val
                    .and_then(|v| v.child_by_field_name("parameters"))
                    .map(|p| extract_ts_param_types(p, bytes))
                    .unwrap_or_default();
                walk_ts_refs(sub, bytes, abs_path, rel_path, canonical_root, js_resolver, &id, &ptypes, raw_refs);
            }
        }
        _ => {}
    }
}

fn is_ts_callable_component_expr(node: tree_sitter::Node, bytes: &[u8]) -> bool {
    let mut cur = node;
    for _ in 0..6 {
        match cur.kind() {
            "arrow_function" | "function_expression" => return true,
            "parenthesized_expression" | "as_expression" | "satisfies_expression" | "type_assertion" => {
                let mut next = None;
                let mut c = cur.walk();
                for ch in cur.named_children(&mut c) {
                    if !matches!(ch.kind(), "type_identifier" | "generic_type" | "predefined_type" | "object_type" | "union_type" | "intersection_type") {
                        next = Some(ch);
                        break;
                    }
                }
                let Some(n) = next else { return false };
                cur = n;
            }
            "call_expression" => {
                let Some(callee) = cur.child_by_field_name("function") else {
                    return false;
                };
                let callee_text = text_of(callee, bytes).trim();
                let leaf = callee_text.rsplit('.').next().unwrap_or(callee_text);
                if matches!(leaf, "memo" | "forwardRef") {
                    return true;
                }
                return false;
            }
            _ => return false,
        }
    }
    false
}

fn extract_ts_heritage(
    decl: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    decl_id: &str,
    decl_name: &str,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![decl];
    while let Some(cur) = stack.pop() {
        match cur.kind() {
            "class_body" | "object_type" | "interface_body" => continue,
            "extends_clause" | "implements_clause" | "extends_type_clause" => {
                let mut hstack = vec![cur];
                while let Some(h) = hstack.pop() {
                    if matches!(h.kind(), "type_identifier" | "identifier") {
                        let tname = text_of(h, bytes);
                        if !tname.is_empty() && tname != decl_name {
                            raw_refs.push(RawRefRecord {
                                source_file: rel_path.to_string(),
                                source_id: decl_id.to_string(),
                                ref_kind: "implements".into(),
                                target_name: tname.to_string(),
                                target_hint: decl_name.to_string(),
                                alias: String::new(),
                                line: h.start_position().row as u32 + 1,
                                col: h.start_position().column as u32,
                            });
                        }
                        continue;
                    }
                    let mut hc = h.walk();
                    for ch in h.children(&mut hc) {
                        if ch.kind() != "type_arguments" {
                            hstack.push(ch);
                        }
                    }
                }
                continue;
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

fn emit_ts_value_ref_expr(
    mut expr: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    enclosing_id: &str,
    param_types: &HashMap<String, String>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    // Unwrap transparent wrappers (`(fn)`, `fn as any`, `fn satisfies Fn`, `fn!`)
    loop {
        match expr.kind() {
            "parenthesized_expression"
            | "as_expression"
            | "satisfies_expression"
            | "non_null_expression"
            | "type_assertion" => {
                if let Some(inner) = expr.named_child(0) {
                    expr = inner;
                    continue;
                }
                return;
            }
            _ => break,
        }
    }
    match expr.kind() {
        "identifier" | "shorthand_property_identifier" => {
            let name = text_of(expr, bytes);
            if !name.is_empty()
                && !matches!(
                    name,
                    "true" | "false" | "null" | "undefined" | "this" | "super" | "NaN" | "Infinity" | "arguments"
                )
            {
                raw_refs.push(RawRefRecord {
                    source_file: rel_path.to_string(),
                    source_id: enclosing_id.to_string(),
                    ref_kind: "value_ref".into(),
                    target_name: name.to_string(),
                    target_hint: String::new(),
                    alias: String::new(),
                    line: expr.start_position().row as u32 + 1,
                    col: expr.start_position().column as u32,
                });
            }
        }
        "member_expression" => {
            if let (Some(obj), Some(prop)) = (
                expr.child_by_field_name("object"),
                expr.child_by_field_name("property"),
            ) {
                let obj_text = text_of(obj, bytes);
                let prop_text = text_of(prop, bytes);
                if !prop_text.is_empty() && !obj_text.contains('(') {
                    let hint = param_types
                        .get(obj_text)
                        .cloned()
                        .unwrap_or_else(|| obj_text.to_string());
                    raw_refs.push(RawRefRecord {
                        source_file: rel_path.to_string(),
                        source_id: enclosing_id.to_string(),
                        ref_kind: "value_ref".into(),
                        target_name: prop_text.to_string(),
                        target_hint: hint,
                        alias: obj_text.to_string(),
                        line: expr.start_position().row as u32 + 1,
                        col: expr.start_position().column as u32,
                    });
                }
            }
        }
        _ => {}
    }
}

fn walk_ts_refs(
    node: tree_sitter::Node,
    bytes: &[u8],
    abs_path: &Path,
    rel_path: &str,
    canonical_root: &Path,
    js_resolver: &Resolver,
    enclosing_id: &str,
    param_types: &HashMap<String, String>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "string" | "template_string" | "comment" | "regex" => continue,
            "call_expression" | "new_expression" => {
                let target = cur
                    .child_by_field_name("function")
                    .or_else(|| cur.child_by_field_name("constructor"));
                let mut handled_dynamic_import = false;
                if let Some(func_node) = target {
                    let line = func_node.start_position().row as u32 + 1;
                    let col = func_node.start_position().column as u32;
                    match func_node.kind() {
                        "identifier" | "import" => {
                            let name = text_of(func_node, bytes);
                            if name == "require" || func_node.kind() == "import" {
                                if let Some(args_node) = cur.child_by_field_name("arguments") {
                                    let mut ac = args_node.walk();
                                    if let Some(first_str) = args_node.children(&mut ac).find(|n| n.kind() == "string") {
                                        let spec = unquote(text_of(first_str, bytes));
                                        if !spec.is_empty() {
                                            if let Some(resolved) = ModuleResolver::resolve_workspace_specifier(
                                                js_resolver,
                                                abs_path,
                                                &spec,
                                                canonical_root,
                                            ) {
                                                raw_refs.push(RawRefRecord {
                                                    source_file: rel_path.to_string(),
                                                    source_id: enclosing_id.to_string(),
                                                    ref_kind: "import".into(),
                                                    target_name: String::new(),
                                                    target_hint: rel_posix(&resolved, canonical_root),
                                                    alias: spec,
                                                    line,
                                                    col,
                                                });
                                                handled_dynamic_import = true;
                                            }
                                        }
                                    };
                                }
                            } else if !name.is_empty() {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "call".into(),
                                    target_name: name.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line,
                                    col,
                                });
                            }
                        }
                        "member_expression" => {
                            if let (Some(obj), Some(prop)) = (
                                func_node.child_by_field_name("object"),
                                func_node.child_by_field_name("property"),
                            ) {
                                let obj_text = text_of(obj, bytes);
                                let prop_text = text_of(prop, bytes);
                                if !prop_text.is_empty() {
                                    let hint = param_types
                                        .get(obj_text)
                                        .cloned()
                                        .unwrap_or_else(|| obj_text.to_string());
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "call".into(),
                                        target_name: prop_text.to_string(),
                                        target_hint: hint,
                                        alias: obj_text.to_string(),
                                        line,
                                        col,
                                    });
                                }
                                stack.push(obj);
                            }
                        }
                        _ => stack.push(func_node),
                    }
                }
                if !handled_dynamic_import {
                    if let Some(args_node) = cur.child_by_field_name("arguments") {
                        // Extract callback / route handler value_ref arguments:
                        // e.g. `app.get("/api", handleGet)`, `router.use(ctrl.auth)`
                        let mut ac = args_node.walk();
                        for arg in args_node.children(&mut ac) {
                            match arg.kind() {
                                "identifier" => {
                                    let name = text_of(arg, bytes);
                                    if !name.is_empty() && !matches!(name, "true" | "false" | "null" | "undefined" | "this") {
                                        raw_refs.push(RawRefRecord {
                                            source_file: rel_path.to_string(),
                                            source_id: enclosing_id.to_string(),
                                            ref_kind: "value_ref".into(),
                                            target_name: name.to_string(),
                                            target_hint: String::new(),
                                            alias: String::new(),
                                            line: arg.start_position().row as u32 + 1,
                                            col: arg.start_position().column as u32,
                                        });
                                    }
                                }
                                "member_expression" => {
                                    if let (Some(obj), Some(prop)) = (
                                        arg.child_by_field_name("object"),
                                        arg.child_by_field_name("property"),
                                    ) {
                                        let obj_text = text_of(obj, bytes);
                                        let prop_text = text_of(prop, bytes);
                                        if !prop_text.is_empty() && !obj_text.contains('(') {
                                            let hint = param_types
                                                .get(obj_text)
                                                .cloned()
                                                .unwrap_or_else(|| obj_text.to_string());
                                            raw_refs.push(RawRefRecord {
                                                source_file: rel_path.to_string(),
                                                source_id: enclosing_id.to_string(),
                                                ref_kind: "value_ref".into(),
                                                target_name: prop_text.to_string(),
                                                target_hint: hint,
                                                alias: obj_text.to_string(),
                                                line: arg.start_position().row as u32 + 1,
                                                col: arg.start_position().column as u32,
                                            });
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        stack.push(args_node);
                    }
                }
                continue;
            }
            "member_expression" => {
                if let (Some(obj), Some(prop)) = (
                    cur.child_by_field_name("object"),
                    cur.child_by_field_name("property"),
                ) {
                    let obj_text = text_of(obj, bytes);
                    let prop_text = text_of(prop, bytes);
                    if !prop_text.is_empty() && param_types.contains_key(obj_text) {
                        let hint = param_types
                            .get(obj_text)
                            .cloned()
                            .unwrap_or_else(|| obj_text.to_string());
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: enclosing_id.to_string(),
                            ref_kind: "field_access".into(),
                            target_name: prop_text.to_string(),
                            target_hint: hint,
                            alias: obj_text.to_string(),
                            line: cur.start_position().row as u32 + 1,
                            col: cur.start_position().column as u32,
                        });
                    }
                    stack.push(obj);
                }
                continue;
            }
            "jsx_closing_element" => continue,
            "jsx_opening_element" | "jsx_self_closing_element" => {
                let name_node = cur.child_by_field_name("name");
                if let Some(nn) = name_node {
                    let line = nn.start_position().row as u32 + 1;
                    let col = nn.start_position().column as u32;
                    match nn.kind() {
                        "identifier" => {
                            let name = text_of(nn, bytes);
                            // React/JSX components are PascalCase; lowercase tags (div, span, input) are intrinsic DOM elements.
                            if name.chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "call".into(),
                                    target_name: name.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line,
                                    col,
                                });
                            }
                        }
                        "member_expression" | "nested_identifier" => {
                            let obj_opt = nn.child_by_field_name("object");
                            let prop_opt = nn.child_by_field_name("property");
                            let (obj_text, prop_text) = if let (Some(obj), Some(prop)) = (obj_opt, prop_opt) {
                                (text_of(obj, bytes), text_of(prop, bytes))
                            } else {
                                let full = text_of(nn, bytes);
                                full.rsplit_once('.').unwrap_or(("", full))
                            };
                            if !prop_text.is_empty() {
                                let hint = param_types
                                    .get(obj_text)
                                    .cloned()
                                    .unwrap_or_else(|| obj_text.to_string());
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "call".into(),
                                    target_name: prop_text.to_string(),
                                    target_hint: hint,
                                    alias: obj_text.to_string(),
                                    line,
                                    col,
                                });
                            }
                        }
                        _ => {}
                    }
                }
                let name_id = name_node.map(|n| n.id());
                let mut c = cur.walk();
                for ch in cur.children(&mut c) {
                    if name_id != Some(ch.id()) {
                        stack.push(ch);
                    }
                }
                continue;
            }
            "jsx_expression" => {
                // Callback or component references passed via JSX prop/child expression:
                // e.g. `onCurrencyReset={handleReset}` or `component={AmountInput}`
                let mut jc = cur.walk();
                for ch in cur.children(&mut jc) {
                    match ch.kind() {
                        "identifier" => {
                            let name = text_of(ch, bytes);
                            if !name.is_empty()
                                && !matches!(name, "true" | "false" | "null" | "undefined" | "this")
                            {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "value_ref".into(),
                                    target_name: name.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line: ch.start_position().row as u32 + 1,
                                    col: ch.start_position().column as u32,
                                });
                            }
                        }
                        "member_expression" => {
                            if let (Some(obj), Some(prop)) = (
                                ch.child_by_field_name("object"),
                                ch.child_by_field_name("property"),
                            ) {
                                let obj_text = text_of(obj, bytes);
                                let prop_text = text_of(prop, bytes);
                                if !prop_text.is_empty() && !obj_text.contains('(') {
                                    let hint = param_types
                                        .get(obj_text)
                                        .cloned()
                                        .unwrap_or_else(|| obj_text.to_string());
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "value_ref".into(),
                                        target_name: prop_text.to_string(),
                                        target_hint: hint,
                                        alias: obj_text.to_string(),
                                        line: ch.start_position().row as u32 + 1,
                                        col: ch.start_position().column as u32,
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "type_identifier" => {
                let tname = text_of(cur, bytes);
                if !tname.is_empty() && !is_ts_builtin_type(tname) {
                    raw_refs.push(RawRefRecord {
                        source_file: rel_path.to_string(),
                        source_id: enclosing_id.to_string(),
                        ref_kind: "type_ref".into(),
                        target_name: tname.to_string(),
                        target_hint: String::new(),
                        alias: String::new(),
                        line: cur.start_position().row as u32 + 1,
                        col: cur.start_position().column as u32,
                    });
                }
                continue;
            }
            "variable_declarator" => {
                if let Some(val) = cur.child_by_field_name("value") {
                    emit_ts_value_ref_expr(val, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "assignment_expression" => {
                if let Some(rhs) = cur.child_by_field_name("right") {
                    emit_ts_value_ref_expr(rhs, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "pair" => {
                if let Some(val) = cur.child_by_field_name("value") {
                    emit_ts_value_ref_expr(val, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "shorthand_property_identifier" => {
                if cur.parent().is_some_and(|p| p.kind() == "object") {
                    emit_ts_value_ref_expr(cur, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "array" => {
                let mut ac = cur.walk();
                for ch in cur.named_children(&mut ac) {
                    emit_ts_value_ref_expr(ch, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "return_statement" => {
                if let Some(expr) = cur.named_child(0) {
                    emit_ts_value_ref_expr(expr, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "arrow_function" => {
                if let Some(body) = cur.child_by_field_name("body") {
                    if body.kind() != "statement_block" {
                        emit_ts_value_ref_expr(body, bytes, rel_path, enclosing_id, param_types, raw_refs);
                    }
                }
            }
            "ternary_expression" => {
                if let Some(c) = cur.child_by_field_name("consequence") {
                    emit_ts_value_ref_expr(c, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
                if let Some(a) = cur.child_by_field_name("alternative") {
                    emit_ts_value_ref_expr(a, bytes, rel_path, enclosing_id, param_types, raw_refs);
                }
            }
            "binary_expression" => {
                if let Some(op) = cur.child_by_field_name("operator") {
                    if matches!(text_of(op, bytes), "||" | "??" | "&&") {
                        if let Some(l) = cur.child_by_field_name("left") {
                            emit_ts_value_ref_expr(l, bytes, rel_path, enclosing_id, param_types, raw_refs);
                        }
                        if let Some(r) = cur.child_by_field_name("right") {
                            emit_ts_value_ref_expr(r, bytes, rel_path, enclosing_id, param_types, raw_refs);
                        }
                    }
                }
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// Python Extractor
// ---------------------------------------------------------------------------

fn extract_python(
    root: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let f_id = file_node_id(rel_path);
    extract_python_block(root, bytes, rel_path, &f_id, None, nodes, raw_refs);
}

fn extract_python_block(
    parent: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    f_id: &str,
    class_name: Option<&str>,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut cursor = parent.walk();
    for child in parent.children(&mut cursor) {
        if child.is_error() || child.is_missing() {
            continue;
        }
        let actual = if child.kind() == "decorated_definition" {
            child.child_by_field_name("definition").unwrap_or(child)
        } else {
            child
        };
        match actual.kind() {
            "import_statement" | "import_from_statement" => {
                let line = actual.start_position().row as u32 + 1;
                let col = actual.start_position().column as u32;
                let stmt = text_of(actual, bytes).trim().to_string();
                raw_refs.push(RawRefRecord {
                    source_file: rel_path.to_string(),
                    source_id: f_id.to_string(),
                    ref_kind: "import".into(),
                    target_name: stmt.clone(),
                    target_hint: "py_import".into(),
                    alias: String::new(),
                    line,
                    col,
                });
                // Also record `from pkg import orig as alias` mappings
                if actual.kind() == "import_from_statement" {
                    let mut ic = actual.walk();
                    for sub in actual.children(&mut ic) {
                        if sub.kind() == "aliased_import" {
                            let orig = sub.child_by_field_name("name").map(|n| text_of(n, bytes)).unwrap_or("");
                            let local = sub.child_by_field_name("alias").map(|n| text_of(n, bytes)).unwrap_or("");
                            if !orig.is_empty() && !local.is_empty() {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: f_id.to_string(),
                                    ref_kind: "import".into(),
                                    target_name: format!("{stmt}::{orig}"),
                                    target_hint: "py_alias".into(),
                                    alias: local.to_string(),
                                    line,
                                    col,
                                });
                            }
                        }
                    }
                }
            }
            "function_definition" => {
                let Some(name_node) = actual.child_by_field_name("name") else {
                    continue;
                };
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let start_line = actual.start_position().row as u32 + 1;
                let end_line = actual.end_position().row as u32 + 1;
                let (kind, qname, recv) = match class_name {
                    Some(cls) => ("method", format!("{cls}.{name}"), Some(cls.to_string())),
                    None => ("function", name.clone(), None),
                };
                let id = format!("{rel_path}::{qname}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: kind.into(),
                    name: name.clone(),
                    qualified_name: qname,
                    receiver_type: recv,
                    signature: first_line_sig(actual, bytes),
                    is_exported: !name.starts_with('_'),
                    start_line,
                    end_line,
                    start_column: actual.start_position().column as u32,
                    end_column: actual.end_position().column as u32,
                });
                walk_python_refs(actual, bytes, rel_path, &id, raw_refs);
            }
            "class_definition" => {
                let Some(name_node) = actual.child_by_field_name("name") else {
                    continue;
                };
                let name = text_of(name_node, bytes).to_string();
                if name.is_empty() {
                    continue;
                }
                let start_line = actual.start_position().row as u32 + 1;
                let end_line = actual.end_position().row as u32 + 1;
                let id = format!("{rel_path}::{name}@{start_line}");
                nodes.push(NodeRecord {
                    id: id.clone(),
                    file_path: rel_path.to_string(),
                    kind: "class".into(),
                    name: name.clone(),
                    qualified_name: name.clone(),
                    receiver_type: None,
                    signature: first_line_sig(actual, bytes),
                    is_exported: !name.starts_with('_'),
                    start_line,
                    end_line,
                    start_column: actual.start_position().column as u32,
                    end_column: actual.end_position().column as u32,
                });
                if let Some(supers) = actual.child_by_field_name("superclasses") {
                    let mut sc = supers.walk();
                    for arg in supers.children(&mut sc) {
                        if matches!(arg.kind(), "identifier" | "attribute") {
                            let base = text_of(arg, bytes)
                                .rsplit('.')
                                .next()
                                .unwrap_or("")
                                .to_string();
                            if !base.is_empty() && base != "object" {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: id.clone(),
                                    ref_kind: "implements".into(),
                                    target_name: base,
                                    target_hint: name.clone(),
                                    alias: String::new(),
                                    line: arg.start_position().row as u32 + 1,
                                    col: arg.start_position().column as u32,
                                });
                            }
                        }
                    }
                }
                if let Some(body) = actual.child_by_field_name("body") {
                    extract_python_block(body, bytes, rel_path, f_id, Some(&name), nodes, raw_refs);
                }
            }
            _ => {
                walk_python_refs(actual, bytes, rel_path, f_id, raw_refs);
            }
        }
    }
}

fn walk_python_refs(
    node: tree_sitter::Node,
    bytes: &[u8],
    rel_path: &str,
    enclosing_id: &str,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let mut stack = vec![node];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        match cur.kind() {
            "string" | "comment" => continue,
            "call" => {
                if let Some(func_node) = cur.child_by_field_name("function") {
                    let line = func_node.start_position().row as u32 + 1;
                    let col = func_node.start_position().column as u32;
                    match func_node.kind() {
                        "identifier" => {
                            let name = text_of(func_node, bytes);
                            if !name.is_empty() {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enclosing_id.to_string(),
                                    ref_kind: "call".into(),
                                    target_name: name.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line,
                                    col,
                                });
                            }
                        }
                        "attribute" => {
                            if let (Some(obj), Some(attr)) = (
                                func_node.child_by_field_name("object"),
                                func_node.child_by_field_name("attribute"),
                            ) {
                                let obj_text = text_of(obj, bytes);
                                let attr_text = text_of(attr, bytes);
                                if !attr_text.is_empty() {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "call".into(),
                                        target_name: attr_text.to_string(),
                                        target_hint: obj_text.to_string(),
                                        alias: obj_text.to_string(),
                                        line,
                                        col,
                                    });
                                }
                                stack.push(obj);
                            }
                        }
                        _ => stack.push(func_node),
                    }
                }
                if let Some(args_node) = cur.child_by_field_name("arguments") {
                    let mut ac = args_node.walk();
                    for arg in args_node.children(&mut ac) {
                        match arg.kind() {
                            "identifier" => {
                                let name = text_of(arg, bytes);
                                if !name.is_empty() && !matches!(name, "True" | "False" | "None" | "self" | "cls") {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enclosing_id.to_string(),
                                        ref_kind: "value_ref".into(),
                                        target_name: name.to_string(),
                                        target_hint: String::new(),
                                        alias: String::new(),
                                        line: arg.start_position().row as u32 + 1,
                                        col: arg.start_position().column as u32,
                                    });
                                }
                            }
                            "attribute" => {
                                if let (Some(obj), Some(attr)) = (
                                    arg.child_by_field_name("object"),
                                    arg.child_by_field_name("attribute"),
                                ) {
                                    let obj_text = text_of(obj, bytes);
                                    let attr_text = text_of(attr, bytes);
                                    if !attr_text.is_empty() && !obj_text.contains('(') {
                                        raw_refs.push(RawRefRecord {
                                            source_file: rel_path.to_string(),
                                            source_id: enclosing_id.to_string(),
                                            ref_kind: "value_ref".into(),
                                            target_name: attr_text.to_string(),
                                            target_hint: obj_text.to_string(),
                                            alias: obj_text.to_string(),
                                            line: arg.start_position().row as u32 + 1,
                                            col: arg.start_position().column as u32,
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                    stack.push(args_node);
                }
                continue;
            }
            "attribute" => {
                if let (Some(obj), Some(attr)) = (
                    cur.child_by_field_name("object"),
                    cur.child_by_field_name("attribute"),
                ) {
                    let obj_text = text_of(obj, bytes);
                    let attr_text = text_of(attr, bytes);
                    if !attr_text.is_empty() {
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: enclosing_id.to_string(),
                            ref_kind: "field_access".into(),
                            target_name: attr_text.to_string(),
                            target_hint: obj_text.to_string(),
                            alias: obj_text.to_string(),
                            line: cur.start_position().row as u32 + 1,
                            col: cur.start_position().column as u32,
                        });
                    }
                    stack.push(obj);
                }
                continue;
            }
            _ => {}
        }
        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// Generic Tree-Sitter Fallback (Remaining 11 Grammars)
// ---------------------------------------------------------------------------

fn outline_kind_str(kind: OutlineKind) -> &'static str {
    match kind {
        OutlineKind::Function => "function",
        OutlineKind::Class => "class",
        OutlineKind::Struct => "struct",
        OutlineKind::Interface => "interface",
        OutlineKind::Enum => "enum",
        OutlineKind::TypeAlias => "type",
        OutlineKind::Constant => "const",
        OutlineKind::Variable | OutlineKind::ImmutableVariable | OutlineKind::Property => "var",
        OutlineKind::Module => "module",
        _ => "symbol",
    }
}

fn push_outline_entries(
    entries: &[OutlineEntry],
    rel_path: &str,
    parent_name: Option<&str>,
    nodes: &mut Vec<NodeRecord>,
) {
    for entry in entries {
        let kind = outline_kind_str(entry.kind);
        let qname = parent_name
            .map_or_else(|| entry.name.clone(), |p| format!("{p}.{}", entry.name));
        let id = format!("{rel_path}::{qname}@{}", entry.start_line);
        nodes.push(NodeRecord {
            id,
            file_path: rel_path.to_string(),
            kind: kind.into(),
            name: entry.name.clone(),
            qualified_name: qname,
            receiver_type: parent_name.map(str::to_string),
            signature: entry
                .signature
                .clone()
                .unwrap_or_else(|| entry.name.clone()),
            is_exported: true,
            start_line: entry.start_line,
            end_line: entry.end_line,
            start_column: 0,
            end_column: 0,
        });
        if !entry.children.is_empty() {
            push_outline_entries(&entry.children, rel_path, Some(&entry.name), nodes);
        }
    }
}

fn extract_generic(
    root: tree_sitter::Node,
    content: &str,
    abs_path: &Path,
    rel_path: &str,
    canonical_root: &Path,
    lang: Lang,
    nodes: &mut Vec<NodeRecord>,
    raw_refs: &mut Vec<RawRefRecord>,
) {
    let lines: Vec<&str> = content.lines().collect();
    let entries = walk_top_level(root, &lines, lang);
    push_outline_entries(&entries, rel_path, None, nodes);

    // Populate `raw_refs` for C/C++ and JVM/C# languages so `callers` works zero-config!
    let bytes = content.as_bytes();
    let f_id = file_node_id(rel_path);
    let enclosing_for_line = |line: u32, nodes: &[NodeRecord]| -> String {
        nodes
            .iter()
            .rev()
            .find(|n| n.start_line <= line && line <= n.end_line)
            .map(|n| n.id.clone())
            .unwrap_or_else(|| f_id.clone())
    };

    let is_c_cpp = matches!(lang, Lang::C | Lang::Cpp);
    let is_jvm_or_cs = matches!(lang, Lang::Java | Lang::Kotlin | Lang::Scala | Lang::CSharp);
    if !is_c_cpp && !is_jvm_or_cs {
        return;
    }

    let mut stack = vec![root];
    while let Some(cur) = stack.pop() {
        if cur.is_error() || cur.is_missing() {
            continue;
        }
        let kind = cur.kind();
        if matches!(
            kind,
            "string_literal" | "char_literal" | "comment" | "line_comment" | "block_comment"
        ) {
            continue;
        }
        let line = cur.start_position().row as u32 + 1;
        let col = cur.start_position().column as u32;
        if is_c_cpp {
            match kind {
                "declaration" => {
                    // Capture C/C++ header function prototypes (e.g. `int computeSum(int a, int b);`)
                    let mut decl_node = cur.child_by_field_name("declarator");
                    while let Some(dn) = decl_node {
                        if dn.kind() == "function_declarator" {
                            if let Some(fn_name_node) = dn.child_by_field_name("declarator") {
                                let fname = text_of(fn_name_node, bytes)
                                    .trim_start_matches('*')
                                    .trim_start_matches('&')
                                    .trim();
                                if !fname.is_empty()
                                    && fname.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                                    && !nodes.iter().any(|n| n.name == fname && n.start_line == line)
                                {
                                    nodes.push(NodeRecord {
                                        id: format!("{rel_path}::{fname}@{line}"),
                                        file_path: rel_path.to_string(),
                                        kind: "function".into(),
                                        name: fname.to_string(),
                                        qualified_name: fname.to_string(),
                                        receiver_type: None,
                                        signature: first_line_sig(cur, bytes),
                                        is_exported: true,
                                        start_line: line,
                                        end_line: cur.end_position().row as u32 + 1,
                                        start_column: col,
                                        end_column: cur.end_position().column as u32,
                                    });
                                }
                            }
                            break;
                        } else if matches!(dn.kind(), "pointer_declarator" | "reference_declarator") {
                            decl_node = dn.child_by_field_name("declarator");
                        } else {
                            break;
                        }
                    }
                }
                "preproc_include" => {
                    if let Some(path_node) = cur.child_by_field_name("path") {
                        let raw = unquote(text_of(path_node, bytes).trim().trim_matches(|c| c == '<' || c == '>'));
                        if !raw.is_empty() {
                            let mut resolved: Option<PathBuf> = None;
                            if let Some(parent) = abs_path.parent() {
                                let cand = parent.join(&raw);
                                if cand.is_file() {
                                    resolved = Some(cand);
                                }
                            }
                            if resolved.is_none() {
                                for base in [canonical_root.to_path_buf(), canonical_root.join("include"), canonical_root.join("src")] {
                                    let cand = base.join(&raw);
                                    if cand.is_file() {
                                        resolved = Some(cand);
                                        break;
                                    }
                                }
                            }
                            if let Some(res_path) = resolved {
                                let canon = res_path.canonicalize().unwrap_or(res_path);
                                if canon.starts_with(canonical_root) {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: f_id.clone(),
                                        ref_kind: "import".into(),
                                        target_name: String::new(),
                                        target_hint: rel_posix(&canon, canonical_root),
                                        alias: raw,
                                        line,
                                        col,
                                    });
                                }
                            }
                        }
                    }
                    continue;
                }
                "call_expression" => {
                    let enc = enclosing_for_line(line, nodes);
                    if let Some(func_node) = cur.child_by_field_name("function") {
                        let fname = match func_node.kind() {
                            "identifier" => text_of(func_node, bytes),
                            "field_expression" => func_node
                                .child_by_field_name("field")
                                .map(|n| text_of(n, bytes))
                                .unwrap_or(""),
                            "qualified_identifier" => func_node
                                .child_by_field_name("name")
                                .map(|n| text_of(n, bytes))
                                .unwrap_or(""),
                            _ => "",
                        };
                        if !fname.is_empty() {
                            raw_refs.push(RawRefRecord {
                                source_file: rel_path.to_string(),
                                source_id: enc.clone(),
                                ref_kind: "call".into(),
                                target_name: fname.to_string(),
                                target_hint: String::new(),
                                alias: String::new(),
                                line,
                                col,
                            });
                        }
                    }
                    if let Some(args) = cur.child_by_field_name("arguments") {
                        let mut ac = args.walk();
                        for arg in args.children(&mut ac) {
                            if arg.kind() == "identifier" {
                                let name = text_of(arg, bytes);
                                if !name.is_empty() && !matches!(name, "true" | "false" | "NULL" | "nullptr") {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enc.clone(),
                                        ref_kind: "value_ref".into(),
                                        target_name: name.to_string(),
                                        target_hint: String::new(),
                                        alias: String::new(),
                                        line: arg.start_position().row as u32 + 1,
                                        col: arg.start_position().column as u32,
                                    });
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        } else if is_jvm_or_cs {
            match kind {
                "import_declaration" | "import_header" | "using_directive" => {
                    let txt = text_of(cur, bytes)
                        .trim()
                        .trim_start_matches("import ")
                        .trim_start_matches("static ")
                        .trim_start_matches("using ")
                        .trim_end_matches(';')
                        .trim();
                    if !txt.is_empty() {
                        raw_refs.push(RawRefRecord {
                            source_file: rel_path.to_string(),
                            source_id: f_id.clone(),
                            ref_kind: "import".into(),
                            target_name: txt.to_string(),
                            target_hint: "jvm_import".into(),
                            alias: txt.rsplit('.').next().unwrap_or("").to_string(),
                            line,
                            col,
                        });
                    }
                    continue;
                }
                "method_invocation" | "call_expression" | "invocation_expression" => {
                    let enc = enclosing_for_line(line, nodes);
                    let name_node = cur
                        .child_by_field_name("name")
                        .or_else(|| cur.child_by_field_name("function"));
                    if let Some(nn) = name_node {
                        let raw_name = text_of(nn, bytes);
                        let fname = raw_name.rsplit('.').next().unwrap_or(raw_name).trim();
                        let obj_hint = cur
                            .child_by_field_name("object")
                            .map(|o| text_of(o, bytes).to_string())
                            .unwrap_or_else(|| {
                                raw_name
                                    .rsplit_once('.')
                                    .map(|(p, _)| p.to_string())
                                    .unwrap_or_default()
                            });
                        if !fname.is_empty() && fname.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                            raw_refs.push(RawRefRecord {
                                source_file: rel_path.to_string(),
                                source_id: enc.clone(),
                                ref_kind: "call".into(),
                                target_name: fname.to_string(),
                                target_hint: obj_hint,
                                alias: String::new(),
                                line,
                                col,
                            });
                        }
                    }
                    if let Some(args) = cur.child_by_field_name("arguments") {
                        let mut ac = args.walk();
                        for arg in args.children(&mut ac) {
                            if matches!(arg.kind(), "identifier" | "simple_identifier") {
                                let name = text_of(arg, bytes);
                                if !name.is_empty() && !matches!(name, "true" | "false" | "null" | "this") {
                                    raw_refs.push(RawRefRecord {
                                        source_file: rel_path.to_string(),
                                        source_id: enc.clone(),
                                        ref_kind: "value_ref".into(),
                                        target_name: name.to_string(),
                                        target_hint: String::new(),
                                        alias: String::new(),
                                        line: arg.start_position().row as u32 + 1,
                                        col: arg.start_position().column as u32,
                                    });
                                }
                            }
                        }
                    }
                }
                "object_creation_expression" => {
                    let enc = enclosing_for_line(line, nodes);
                    if let Some(tn) = cur.child_by_field_name("type") {
                        let tname = text_of(tn, bytes)
                            .split('<')
                            .next()
                            .unwrap_or("")
                            .rsplit('.')
                            .next()
                            .unwrap_or("")
                            .trim();
                        if !tname.is_empty() {
                            raw_refs.push(RawRefRecord {
                                source_file: rel_path.to_string(),
                                source_id: enc,
                                ref_kind: "type_ref".into(),
                                target_name: tname.to_string(),
                                target_hint: String::new(),
                                alias: String::new(),
                                line,
                                col,
                            });
                        }
                    }
                }
                "superclass" | "super_interfaces" | "delegation_specifier" => {
                    let enc = enclosing_for_line(line, nodes);
                    let mut hc = cur.walk();
                    for ch in cur.children(&mut hc) {
                        if matches!(ch.kind(), "type_identifier" | "user_type" | "identifier") {
                            let tname = text_of(ch, bytes)
                                .split(['<', '('])
                                .next()
                                .unwrap_or("")
                                .rsplit('.')
                                .next()
                                .unwrap_or("")
                                .trim();
                            if !tname.is_empty() {
                                raw_refs.push(RawRefRecord {
                                    source_file: rel_path.to_string(),
                                    source_id: enc.clone(),
                                    ref_kind: "implements".into(),
                                    target_name: tname.to_string(),
                                    target_hint: String::new(),
                                    alias: String::new(),
                                    line,
                                    col,
                                });
                            }
                        }
                    }
                }
                _ => {}
            }
        }

        let mut c = cur.walk();
        for ch in cur.children(&mut c) {
            stack.push(ch);
        }
    }
}

// ---------------------------------------------------------------------------
// Resolution Engine (raw_refs -> edges + Go structural implements + HITS)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct SymbolIndexEntry {
    id: String,
    file_path: String,
    kind: String,
    name: String,
    receiver_type: Option<String>,
    signature: String,
    is_exported: bool,
}

struct SymbolCatalog {
    /// symbol name -> nodes with that name
    by_name: HashMap<String, Vec<SymbolIndexEntry>>,
    /// file_path -> nodes in that file
    by_file: HashMap<String, Vec<SymbolIndexEntry>>,
    /// (receiver_type, field_or_method_name) -> nodes
    by_recv_member: HashMap<(String, String), Vec<SymbolIndexEntry>>,
    /// file_path -> package_key
    file_pkg: HashMap<String, String>,
    /// dir_rel (for Go) -> non-test file paths in that dir
    go_dir_files: HashMap<String, Vec<String>>,
    /// file_path -> role
    file_role: HashMap<String, String>,
    /// all known file paths
    all_files: HashSet<String>,
    /// barrel source_file -> [(exported_alias, orig_sym, target_file)]
    reexports: HashMap<String, Vec<(String, String, String)>>,
}

impl SymbolCatalog {
    fn from_extracts(extracts: &[FileExtract]) -> Self {
        let mut by_name: HashMap<String, Vec<SymbolIndexEntry>> = HashMap::with_capacity(extracts.len() * 4);
        let mut by_file: HashMap<String, Vec<SymbolIndexEntry>> = HashMap::with_capacity(extracts.len());
        let mut by_recv_member: HashMap<(String, String), Vec<SymbolIndexEntry>> = HashMap::with_capacity(extracts.len() * 2);
        let mut file_pkg: HashMap<String, String> = HashMap::with_capacity(extracts.len());
        let mut go_dir_files: HashMap<String, Vec<String>> = HashMap::new();
        let mut file_role: HashMap<String, String> = HashMap::with_capacity(extracts.len());
        let mut all_files: HashSet<String> = HashSet::with_capacity(extracts.len());
        let mut reexports: HashMap<String, Vec<(String, String, String)>> = HashMap::new();

        for ext in extracts {
            let path = &ext.rel_path;
            if path.ends_with(".go") && !path.ends_with("_test.go") {
                let dir = path.rsplit_once('/').map_or("", |(d, _)| d).to_string();
                go_dir_files.entry(dir).or_default().push(path.clone());
            }
            file_pkg.insert(path.clone(), ext.package_key.clone());
            file_role.insert(path.clone(), ext.role.to_string());
            all_files.insert(path.clone());

            for r in &ext.raw_refs {
                if matches!(r.ref_kind.as_str(), "reexport" | "type_reexport") && !r.target_hint.is_empty() {
                    reexports.entry(path.clone()).or_default().push((
                        r.alias.clone(),
                        r.target_name.clone(),
                        r.target_hint.clone(),
                    ));
                }
            }

            let mut f_entries = Vec::with_capacity(ext.nodes.len());
            for n in &ext.nodes {
                let entry = SymbolIndexEntry {
                    id: n.id.clone(),
                    file_path: n.file_path.clone(),
                    kind: n.kind.clone(),
                    name: n.name.clone(),
                    receiver_type: n.receiver_type.clone(),
                    signature: n.signature.clone(),
                    is_exported: n.is_exported,
                };
                if let Some(ref recv) = entry.receiver_type {
                    by_recv_member
                        .entry((recv.clone(), entry.name.clone()))
                        .or_default()
                        .push(entry.clone());
                }
                by_name
                    .entry(entry.name.clone())
                    .or_default()
                    .push(entry.clone());
                f_entries.push(entry);
            }
            by_file.insert(path.clone(), f_entries);
        }
        for list in go_dir_files.values_mut() {
            list.sort();
        }
        Self {
            by_name,
            by_file,
            by_recv_member,
            file_pkg,
            go_dir_files,
            file_role,
            all_files,
            reexports,
        }
    }
    /// Lightweight catalog loader for targeted 1-file incremental sync: loads ONLY the files
    /// and symbol names actually referenced by `refs_by_file` instead of scanning all 100K nodes!
    fn load_scoped(
        conn: &Connection,
        files_to_resolve: &HashSet<String>,
        refs_by_file: &HashMap<String, Vec<RawRefRecord>>,
    ) -> Result<Self, String> {
        let mut by_name: HashMap<String, Vec<SymbolIndexEntry>> = HashMap::new();
        let mut by_file: HashMap<String, Vec<SymbolIndexEntry>> = HashMap::new();
        let mut by_recv_member: HashMap<(String, String), Vec<SymbolIndexEntry>> = HashMap::new();
        let mut file_pkg: HashMap<String, String> = HashMap::new();
        let mut go_dir_files: HashMap<String, Vec<String>> = HashMap::new();
        let mut file_role: HashMap<String, String> = HashMap::new();
        let mut all_files: HashSet<String> = HashSet::new();

        let mut needed_names: HashSet<String> = HashSet::new();
        let mut needed_files: HashSet<String> = files_to_resolve.clone();
        let mut needed_go_dirs: HashSet<String> = HashSet::new();
        for sf in files_to_resolve {
            if sf.ends_with(".go") {
                let dir = sf.rsplit_once('/').map_or("", |(d, _)| d).to_string();
                needed_go_dirs.insert(dir);
            }
        }
        for refs in refs_by_file.values() {
            for r in refs {
                if !r.target_name.is_empty() && !matches!(r.ref_kind.as_str(), "import" | "type_import") {
                    needed_names.insert(r.target_name.clone());
                }
                if let Some(go_dir) = r.target_hint.strip_prefix("godir:") {
                    needed_go_dirs.insert(go_dir.to_string());
                } else if r.target_hint.contains('/') || r.target_hint.contains('.') {
                    needed_files.insert(r.target_hint.clone());
                }
            }
        }

        {
            let mut stmt = conn
                .prepare("SELECT path, role, package_key FROM files")
                .map_err(|e| format!("scoped files: {e}"))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| format!("scoped files map: {e}"))?;
            for (path, role, pkg) in rows.flatten() {
                if path.ends_with(".go") && !path.ends_with("_test.go") {
                    let dir = path.rsplit_once('/').map_or("", |(d, _)| d);
                    if needed_go_dirs.contains(dir) {
                        go_dir_files.entry(dir.to_string()).or_default().push(path.clone());
                        needed_files.insert(path.clone());
                    }
                }
                file_pkg.insert(path.clone(), pkg);
                file_role.insert(path.clone(), role);
                all_files.insert(path);
            }
        }
        for list in go_dir_files.values_mut() {
            list.sort();
        }

        let mut seen_node_ids: HashSet<String> = HashSet::new();
        let mut insert_entry = |entry: SymbolIndexEntry| {
            if !seen_node_ids.insert(entry.id.clone()) {
                return;
            }
            if let Some(ref recv) = entry.receiver_type {
                by_recv_member
                    .entry((recv.clone(), entry.name.clone()))
                    .or_default()
                    .push(entry.clone());
            }
            by_name
                .entry(entry.name.clone())
                .or_default()
                .push(entry.clone());
            by_file
                .entry(entry.file_path.clone())
                .or_default()
                .push(entry);
        };

        {
            let mut stmt = conn
                .prepare("SELECT id, file_path, kind, name, receiver_type, signature, is_exported FROM nodes WHERE file_path = ?1")
                .map_err(|e| format!("scoped nodes_file: {e}"))?;
            for f in &needed_files {
                if let Ok(rows) = stmt.query_map(params![f], |row| {
                    Ok(SymbolIndexEntry {
                        id: row.get(0)?,
                        file_path: row.get(1)?,
                        kind: row.get(2)?,
                        name: row.get(3)?,
                        receiver_type: row.get(4)?,
                        signature: row.get(5)?,
                        is_exported: row.get::<_, i64>(6)? != 0,
                    })
                }) {
                    for entry in rows.flatten() {
                        insert_entry(entry);
                    }
                }
            }
        }

        {
            let mut stmt = conn
                .prepare("SELECT id, file_path, kind, name, receiver_type, signature, is_exported FROM nodes WHERE name = ?1 LIMIT 64")
                .map_err(|e| format!("scoped nodes_name: {e}"))?;
            for name in &needed_names {
                if let Ok(rows) = stmt.query_map(params![name], |row| {
                    Ok(SymbolIndexEntry {
                        id: row.get(0)?,
                        file_path: row.get(1)?,
                        kind: row.get(2)?,
                        name: row.get(3)?,
                        receiver_type: row.get(4)?,
                        signature: row.get(5)?,
                        is_exported: row.get::<_, i64>(6)? != 0,
                    })
                }) {
                    for entry in rows.flatten() {
                        insert_entry(entry);
                    }
                }
            }
        }
        let mut reexports: HashMap<String, Vec<(String, String, String)>> = HashMap::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT source_file, alias, target_name, target_hint FROM raw_refs WHERE ref_kind = 'reexport'",
        ) {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            }) {
                for (sf, alias, orig, hint) in rows.flatten() {
                    if !hint.is_empty() {
                        reexports.entry(sf).or_default().push((alias, orig, hint));
                    }
                }
            }
        }

        Ok(Self {
            by_name,
            by_file,
            by_recv_member,
            file_pkg,
            go_dir_files,
            file_role,
            all_files,
            reexports,
        })
    }
    fn load(conn: &Connection) -> Result<Self, String> {
        let mut by_name: HashMap<String, Vec<SymbolIndexEntry>> = HashMap::new();
        let mut by_file: HashMap<String, Vec<SymbolIndexEntry>> = HashMap::new();
        let mut by_recv_member: HashMap<(String, String), Vec<SymbolIndexEntry>> = HashMap::new();
        let mut file_pkg: HashMap<String, String> = HashMap::new();
        let mut go_dir_files: HashMap<String, Vec<String>> = HashMap::new();
        let mut file_role: HashMap<String, String> = HashMap::new();
        let mut all_files: HashSet<String> = HashSet::new();

        {
            let mut stmt = conn
                .prepare("SELECT path, role, package_key FROM files")
                .map_err(|e| format!("prepare files load: {e}"))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .map_err(|e| format!("query files load: {e}"))?;
            for row in rows.flatten() {
                let (path, role, pkg) = row;
                if path.ends_with(".go") && !path.ends_with("_test.go") {
                    let dir = path.rsplit_once('/').map_or("", |(d, _)| d).to_string();
                    go_dir_files.entry(dir).or_default().push(path.clone());
                }
                file_pkg.insert(path.clone(), pkg);
                file_role.insert(path.clone(), role);
                all_files.insert(path);
            }
        }
        for list in go_dir_files.values_mut() {
            list.sort();
        }

        {
            let mut stmt = conn
                .prepare("SELECT id, file_path, kind, name, receiver_type, signature, is_exported FROM nodes")
                .map_err(|e| format!("prepare nodes load: {e}"))?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(SymbolIndexEntry {
                        id: row.get(0)?,
                        file_path: row.get(1)?,
                        kind: row.get(2)?,
                        name: row.get(3)?,
                        receiver_type: row.get(4)?,
                        signature: row.get(5)?,
                        is_exported: row.get::<_, i64>(6)? != 0,
                    })
                })
                .map_err(|e| format!("query nodes load: {e}"))?;
            for entry in rows.flatten() {
                if let Some(ref recv) = entry.receiver_type {
                    by_recv_member
                        .entry((recv.clone(), entry.name.clone()))
                        .or_default()
                        .push(entry.clone());
                }
                by_name
                    .entry(entry.name.clone())
                    .or_default()
                    .push(entry.clone());
                by_file
                    .entry(entry.file_path.clone())
                    .or_default()
                    .push(entry);
            }
        }
        let mut reexports: HashMap<String, Vec<(String, String, String)>> = HashMap::new();
        if let Ok(mut stmt) = conn.prepare(
            "SELECT source_file, alias, target_name, target_hint FROM raw_refs WHERE ref_kind = 'reexport'",
        ) {
            if let Ok(rows) = stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            }) {
                for (sf, alias, orig, hint) in rows.flatten() {
                    if !hint.is_empty() {
                        reexports.entry(sf).or_default().push((alias, orig, hint));
                    }
                }
            }
        }

        Ok(Self {
            by_name,
            by_file,
            by_recv_member,
            file_pkg,
            go_dir_files,
            file_role,
            all_files,
            reexports,
        })
    }

    fn resolve_through_barrels(
        &self,
        start_file: &str,
        sym_name: &str,
        depth: usize,
        visited: &mut HashSet<(String, String)>,
    ) -> Option<&SymbolIndexEntry> {
        if depth > MAX_BARREL_HOPS
            || !visited.insert((start_file.to_string(), sym_name.to_string()))
        {
            return None;
        }
        if let Some(nodes) = self.by_file.get(start_file) {
            if let Some(hit) = nodes.iter().find(|n| n.name == sym_name) {
                return Some(hit);
            }
        }
        if let Some(clauses) = self.reexports.get(start_file) {
            // Exact named re-export first (`export { Orig as Alias } from "./mod"`)
            for (exported_alias, orig_sym, target_file) in clauses {
                if orig_sym != "*" && exported_alias == sym_name {
                    if let Some(hit) =
                        self.resolve_through_barrels(target_file, orig_sym, depth + 1, visited)
                    {
                        return Some(hit);
                    }
                }
            }
            // Star re-exports (`export * from "./mod"`)
            for (exported_alias, orig_sym, target_file) in clauses {
                if orig_sym == "*" && (exported_alias == "*" || exported_alias.is_empty()) {
                    if let Some(hit) =
                        self.resolve_through_barrels(target_file, sym_name, depth + 1, visited)
                    {
                        return Some(hit);
                    }
                }
            }
        }
        None
    }

    fn resolve_jvm_import(&self, import_spec: &str) -> Option<String> {
        let trimmed = import_spec.trim().trim_end_matches(".*").trim_end_matches("._");
        if trimmed.is_empty() {
            return None;
        }
        let slash_path = trimmed.replace('.', "/");
        for ext in [".java", ".kt", ".scala", ".cs"] {
            let suffix = format!("{slash_path}{ext}");
            if self.all_files.contains(&suffix) {
                return Some(suffix);
            }
            let ending = format!("/{suffix}");
            if let Some(hit) = self.all_files.iter().find(|p| p.ends_with(&ending)) {
                return Some(hit.clone());
            }
        }
        // Fallback by terminal class name matching a single workspace file
        let cls = trimmed.rsplit('.').next().unwrap_or("");
        if !cls.is_empty() {
            if let Some(entries) = self.by_name.get(cls) {
                if entries.len() == 1 {
                    return Some(entries[0].file_path.clone());
                }
            }
        }
        None
    }
    fn resolve_rust_use(&self, source_file: &str, use_spec: &str) -> Option<String> {
        let base_dir = source_file.rsplit_once('/').map_or("", |(d, _)| d);
        let crate_src = find_rust_src_root(source_file);
        let (anchor, rest) = if let Some(r) = use_spec.strip_prefix("crate::") {
            (crate_src.as_str(), r)
        } else if let Some(r) = use_spec.strip_prefix("self::") {
            (base_dir, r)
        } else if let Some(r) = use_spec.strip_prefix("super::") {
            let parent = base_dir.rsplit_once('/').map_or("", |(p, _)| p);
            (parent, r)
        } else {
            return None;
        };
        let parts: Vec<&str> = rest
            .split("::")
            .take_while(|p| !p.contains('{') && *p != "*")
            .collect();
        for len in (1..=parts.len()).rev() {
            let seg = parts[..len].join("/");
            let candidates = if anchor.is_empty() {
                vec![format!("{seg}.rs"), format!("{seg}/mod.rs")]
            } else {
                vec![
                    format!("{anchor}/{seg}.rs"),
                    format!("{anchor}/{seg}/mod.rs"),
                ]
            };
            for cand in candidates {
                if self.all_files.contains(&cand) {
                    return Some(cand);
                }
            }
        }
        let root_fallbacks = if anchor.is_empty() {
            vec!["lib.rs".to_string(), "main.rs".to_string(), "mod.rs".to_string()]
        } else {
            vec![
                format!("{anchor}/lib.rs"),
                format!("{anchor}/main.rs"),
                format!("{anchor}/mod.rs"),
            ]
        };
        for cand in root_fallbacks {
            if cand != source_file && self.all_files.contains(&cand) {
                return Some(cand);
            }
        }
        None
    }

    fn resolve_python_import(&self, source_file: &str, stmt: &str) -> Option<String> {
        let base_dir = source_file.rsplit_once('/').map_or("", |(d, _)| d);
        let mod_spec = if let Some(rest) = stmt.strip_prefix("from ") {
            rest.split_whitespace().next().unwrap_or("")
        } else if let Some(rest) = stmt.strip_prefix("import ") {
            rest.split([',', ' ']).next().unwrap_or("")
        } else {
            return None;
        };
        if mod_spec.is_empty() {
            return None;
        }
        let dots = mod_spec.chars().take_while(|&c| c == '.').count();
        let tail = &mod_spec[dots..];
        let mut dir = if dots == 0 {
            String::new()
        } else {
            let mut cur = base_dir.to_string();
            for _ in 1..dots {
                cur = cur.rsplit_once('/').map_or(String::new(), |(p, _)| p.to_string());
            }
            cur
        };
        if !tail.is_empty() {
            let seg = tail.replace('.', "/");
            if dir.is_empty() {
                dir = seg;
            } else {
                dir = format!("{dir}/{seg}");
            }
        }
        for cand in [format!("{dir}.py"), format!("{dir}/__init__.py")] {
            if self.all_files.contains(&cand) {
                return Some(cand);
            }
        }
        None
    }
}

fn find_rust_src_root(rel_path: &str) -> String {
    if let Some(idx) = rel_path.find("/src/") {
        return rel_path[..idx + 4].to_string();
    }
    if rel_path.starts_with("src/") {
        return "src".to_string();
    }
    rel_path.rsplit_once('/').map_or(String::new(), |(d, _)| d.to_string())
}

fn resolve_file_refs(
    source_file: &str,
    refs: &[RawRefRecord],
    catalog: &SymbolCatalog,
    out_edges: &mut Vec<EdgeRecord>,
) {
    // 1. Collect per-file import map:
    //    - TS/JS: local_alias -> (target_file, original_symbol)
    //    - Go: pkg_alias -> target_go_dir
    //    - General: set of imported target files
    let mut ts_imported_syms: HashMap<String, (String, String)> = HashMap::new();
    let mut go_pkg_aliases: HashMap<String, String> = HashMap::new();
    let mut imported_files: HashSet<String> = HashSet::new();
    let mut rust_explicit_use_names: HashSet<String> = HashSet::new();
    let mut go_import_lines: HashMap<String, (u32, u32)> = HashMap::new();
    let source_pkg = catalog
        .file_pkg
        .get(source_file)
        .map(String::as_str)
        .unwrap_or("");
    let is_go = source_file.ends_with(".go");

    // Pre-pass: imports & reexports
    for r in refs {
        if r.ref_kind == "import" || r.ref_kind == "type_import" {
            if let Some(go_dir) = r.target_hint.strip_prefix("godir:") {
                if !r.alias.is_empty() && r.alias != "_" {
                    go_pkg_aliases.insert(r.alias.clone(), go_dir.to_string());
                }
                go_import_lines
                    .entry(go_dir.to_string())
                    .or_insert((r.line, r.col));
            } else if r.target_hint == "rust_use" || r.target_hint == "rust_mod" {
                if r.target_hint == "rust_use" {
                    if !r.alias.is_empty() && r.alias != "*" && r.alias != "_" {
                        rust_explicit_use_names.insert(r.alias.clone());
                    } else if let Some(brace_start) = r.target_name.find('{') {
                        if let Some(brace_end) = r.target_name.rfind('}') {
                            for raw_item in r.target_name[brace_start + 1..brace_end].split(',') {
                                let item = raw_item.trim();
                                let local = item
                                    .split_once(" as ")
                                    .map_or(item, |(_, a)| a.trim())
                                    .rsplit("::")
                                    .next()
                                    .unwrap_or("")
                                    .trim();
                                if !local.is_empty() && local != "*" && local != "self" && local != "_" {
                                    rust_explicit_use_names.insert(local.to_string());
                                }
                            }
                        }
                    } else if let Some(last) = r.target_name.rsplit("::").next() {
                        let last = last.trim();
                        if !last.is_empty() && last != "*" && last != "self" && last != "_" {
                            rust_explicit_use_names.insert(last.to_string());
                        }
                    }
                }
                if let Some(target_file) = catalog.resolve_rust_use(source_file, &r.target_name) {
                    imported_files.insert(target_file.clone());
                    if !r.alias.is_empty() {
                        if let Some(orig) = r.target_name.rsplit("::").next().filter(|s| !s.is_empty() && !s.contains('{')) {
                            ts_imported_syms.insert(r.alias.clone(), (target_file.clone(), orig.to_string()));
                        }
                    }
                    out_edges.push(EdgeRecord {
                        source_id: r.source_id.clone(),
                        target_id: file_node_id(&target_file),
                        source_file: source_file.to_string(),
                        target_file,
                        kind: "imports".into(),
                        line: r.line,
                        col: r.col,
                        confidence: 0.95,
                        target_symbol: String::new(),
                    });
                }
            } else if r.target_hint == "py_import" {
                if let Some(target_file) = catalog.resolve_python_import(source_file, &r.target_name) {
                    imported_files.insert(target_file.clone());
                    out_edges.push(EdgeRecord {
                        source_id: r.source_id.clone(),
                        target_id: file_node_id(&target_file),
                        source_file: source_file.to_string(),
                        target_file,
                        kind: "imports".into(),
                        line: r.line,
                        col: r.col,
                        confidence: 0.9,
                        target_symbol: String::new(),
                    });
                }
            } else if r.target_hint == "py_alias" {
                if let Some((stmt, orig)) = r.target_name.rsplit_once("::") {
                    if let Some(target_file) = catalog.resolve_python_import(source_file, stmt) {
                        imported_files.insert(target_file.clone());
                        if !r.alias.is_empty() && !orig.is_empty() {
                            ts_imported_syms.insert(r.alias.clone(), (target_file, orig.to_string()));
                        }
                    }
                }
            } else if r.target_hint == "jvm_import" {
                if let Some(target_file) = catalog.resolve_jvm_import(&r.target_name) {
                    imported_files.insert(target_file.clone());
                    if !r.alias.is_empty() && r.alias != "*" && r.alias != "_" {
                        ts_imported_syms.insert(r.alias.clone(), (target_file.clone(), r.alias.clone()));
                    }
                    out_edges.push(EdgeRecord {
                        source_id: r.source_id.clone(),
                        target_id: file_node_id(&target_file),
                        source_file: source_file.to_string(),
                        target_file,
                        kind: "imports".into(),
                        line: r.line,
                        col: r.col,
                        confidence: 0.9,
                        target_symbol: r.alias.clone(),
                    });
                }
            } else if !r.target_hint.is_empty() && catalog.all_files.contains(&r.target_hint) {
                let target_file = r.target_hint.clone();
                imported_files.insert(target_file.clone());
                if !r.target_name.is_empty() && !r.alias.is_empty() {
                    ts_imported_syms.insert(
                        r.alias.clone(),
                        (target_file.clone(), r.target_name.clone()),
                    );
                }
                // Resolve exact target node (chasing barrels!) if symbol named
                let target_node_id = if r.target_name.is_empty() || r.target_name == "*" {
                    file_node_id(&target_file)
                } else {
                    let mut vis = HashSet::new();
                    catalog
                        .resolve_through_barrels(&target_file, &r.target_name, 0, &mut vis)
                        .map(|n| n.id.clone())
                        .unwrap_or_else(|| file_node_id(&target_file))
                };
                out_edges.push(EdgeRecord {
                    source_id: r.source_id.clone(),
                    target_id: target_node_id,
                    source_file: source_file.to_string(),
                    target_file,
                    kind: if r.ref_kind == "type_import" { "type_import" } else { "imports" }.into(),
                    line: r.line,
                    col: r.col,
                    confidence: 1.0,
                    target_symbol: r.target_name.clone(),
                });
            }
        } else if (r.ref_kind == "reexport" || r.ref_kind == "type_reexport")
            && !r.target_hint.is_empty()
            && catalog.all_files.contains(&r.target_hint)
        {
            let target_file = r.target_hint.clone();
            imported_files.insert(target_file.clone());
            // Encode `exported:original` in `target_symbol` so barrel queries bind each clause to its EXACT target!
            let sym_tag = if r.target_name == "*" {
                format!("*:{}", r.alias)
            } else if r.alias == r.target_name {
                r.target_name.clone()
            } else {
                format!("{}:{}", r.alias, r.target_name)
            };
            let target_node_id = if r.target_name == "*" {
                file_node_id(&target_file)
            } else {
                let mut vis = HashSet::new();
                catalog
                    .resolve_through_barrels(&target_file, &r.target_name, 0, &mut vis)
                    .map(|n| n.id.clone())
                    .unwrap_or_else(|| file_node_id(&target_file))
            };
            out_edges.push(EdgeRecord {
                source_id: r.source_id.clone(),
                target_id: target_node_id,
                source_file: source_file.to_string(),
                target_file,
                kind: if r.ref_kind == "type_reexport" { "type_reexport" } else { "reexports" }.into(),
                line: r.line,
                col: r.col,
                confidence: 1.0,
                target_symbol: sym_tag,
            });
        }
    }

    // Track which Go packages got explicit symbol-level edges so we emit a fallback package import edge only for untouched packages.
    let mut go_dir_touched_files: HashMap<String, HashSet<String>> = HashMap::new();

    // Main resolution pass: calls, type_ref, field_access, implements
    for r in refs {
        if matches!(r.ref_kind.as_str(), "import" | "type_import" | "reexport" | "type_reexport") {
            continue;
        }
        let target_name = r.target_name.as_str();
        if target_name.is_empty() {
            continue;
        }
        if matches!(r.ref_kind.as_str(), "contract_write" | "contract_read") {
            out_edges.push(EdgeRecord {
                source_id: r.source_id.clone(),
                target_id: format!("{}::{target_name}", super::contracts::CONTRACT_TARGET_FILE),
                source_file: source_file.to_string(),
                target_file: super::contracts::CONTRACT_TARGET_FILE.into(),
                kind: r.ref_kind.clone(),
                line: r.line,
                col: r.col,
                confidence: 1.0,
                target_symbol: target_name.to_string(),
            });
            continue;
        }

        // Fast path A: Go qualified reference (`pkgAlias.Symbol`)
        if is_go && !r.target_hint.is_empty() {
            // Case A1: `target_hint` is a Go package alias (e.g. `authguard.WithSkipAuth`, `cfg.RootSettings`)
            if let Some(go_dir) = go_pkg_aliases.get(&r.target_hint) {
                if let Some(dir_files) = catalog.go_dir_files.get(go_dir) {
                    if let Some(target_entry) = find_symbol_in_files(dir_files, target_name, catalog) {
                        go_dir_touched_files
                            .entry(go_dir.clone())
                            .or_default()
                            .insert(target_entry.file_path.clone());
                        let edge_kind = match r.ref_kind.as_str() {
                            "call" => "calls",
                            "value_ref" => "value_ref",
                            "type_ref" if r.alias == "embedded" => "embeds",
                            "type_ref" => "type_ref",
                            "field_access" => {
                                if target_entry.kind == "function" || target_entry.kind == "method" {
                                    "calls"
                                } else {
                                    "type_ref"
                                }
                            }
                            other => other,
                        };
                        out_edges.push(EdgeRecord {
                            source_id: r.source_id.clone(),
                            target_id: target_entry.id.clone(),
                            source_file: source_file.to_string(),
                            target_file: target_entry.file_path.clone(),
                            kind: edge_kind.into(),
                            line: r.line,
                            col: r.col,
                            confidence: 0.98,
                            target_symbol: target_entry.name.clone(),
                        });
                        continue;
                    }
                }
            }
            // Case A2: `target_hint` is a resolved Go parameter/local type like `"config.Config"` or `"Config"` for field_access / method call / callback (`cfg.Cors`, `h.Evaluate`)!
            let (type_pkg_alias, type_name) = match r.target_hint.split_once('.') {
                Some((p, t)) => (Some(p), t),
                None => (None, r.target_hint.as_str()),
            };
            if let Some(members) = catalog
                .by_recv_member
                .get(&(type_name.to_string(), target_name.to_string()))
            {
                let preferred = pick_member_target(
                    members,
                    source_file,
                    source_pkg,
                    type_pkg_alias.and_then(|p| go_pkg_aliases.get(p).map(String::as_str)),
                    catalog,
                );
                if let Some(target_entry) = preferred {
                    let edge_kind = match r.ref_kind.as_str() {
                        "call" => "calls",
                        "value_ref" => "value_ref",
                        _ => "field_access",
                    };
                    if let Some(p) = type_pkg_alias.and_then(|pa| go_pkg_aliases.get(pa)) {
                        go_dir_touched_files
                            .entry(p.clone())
                            .or_default()
                            .insert(target_entry.file_path.clone());
                    }
                    out_edges.push(EdgeRecord {
                        source_id: r.source_id.clone(),
                        target_id: target_entry.id.clone(),
                        source_file: source_file.to_string(),
                        target_file: target_entry.file_path.clone(),
                        kind: edge_kind.into(),
                        line: r.line,
                        col: r.col,
                        confidence: 0.95,
                        target_symbol: target_entry.qualified_name_or_name(),
                    });
                    // If this is a struct field (`cfg.Cors` with signature `CorsConfig`), ALSO emit a direct `field_access` / `type_ref` edge to the field's target type definition (`CorsConfig`)!
                    if target_entry.kind == "field" && !target_entry.signature.is_empty() {
                        let (_, ftype_base) = match target_entry.signature.split_once('.') {
                            Some((p, t)) => (Some(p), t),
                            None => (None, target_entry.signature.as_str()),
                        };
                        let field_pkg_dir = target_entry
                            .file_path
                            .rsplit_once('/')
                            .map_or("", |(d, _)| d);
                        if let Some(dir_files) = catalog.go_dir_files.get(field_pkg_dir) {
                            if let Some(ftype_node) = find_symbol_in_files(dir_files, ftype_base, catalog) {
                                out_edges.push(EdgeRecord {
                                    source_id: r.source_id.clone(),
                                    target_id: ftype_node.id.clone(),
                                    source_file: source_file.to_string(),
                                    target_file: ftype_node.file_path.clone(),
                                    kind: "field_access".into(),
                                    line: r.line,
                                    col: r.col,
                                    confidence: 0.92,
                                    target_symbol: ftype_node.name.clone(),
                                });
                            }
                        }
                    }
                    continue;
                }
            }
            // Case A3: Go untyped local-variable method/handler call (`s.GetFlag()`, `h.Evaluate`) —
            // when `r.target_hint` is non-empty and NOT in `go_pkg_aliases`, NEVER match package-level
            // `function` declarations (a Go package function cannot be called on a receiver variable;
            // only `method` declarations can — prevents `errors.New("boom")` from matching `evaluation.New`!).
            if matches!(r.ref_kind.as_str(), "call" | "value_ref") && go_is_exported(target_name) {
                let mut matched: Vec<&SymbolIndexEntry> = Vec::new();
                for go_dir in go_import_lines.keys() {
                    if let Some(dir_files) = catalog.go_dir_files.get(go_dir) {
                        if let Some(hit) = find_symbol_in_files(dir_files, target_name, catalog) {
                            if hit.kind == "method" {
                                matched.push(hit);
                            }
                        }
                    }
                }
                if matched.is_empty() {
                    if let Some(candidates) = catalog.by_name.get(target_name) {
                        for c in candidates {
                            if catalog.file_pkg.get(&c.file_path).map(String::as_str) == Some(source_pkg)
                                && c.kind == "method"
                            {
                                matched.push(c);
                            }
                        }
                    }
                }
                if matched.len() == 1 {
                    let target_entry = matched[0];
                    let edge_kind = if r.ref_kind == "value_ref" { "value_ref" } else { "calls" };
                    let tdir = target_entry.file_path.rsplit_once('/').map_or("", |(d, _)| d);
                    if go_import_lines.contains_key(tdir) {
                        go_dir_touched_files
                            .entry(tdir.to_string())
                            .or_default()
                            .insert(target_entry.file_path.clone());
                    }
                    out_edges.push(EdgeRecord {
                        source_id: r.source_id.clone(),
                        target_id: target_entry.id.clone(),
                        source_file: source_file.to_string(),
                        target_file: target_entry.file_path.clone(),
                        kind: edge_kind.into(),
                        line: r.line,
                        col: r.col,
                        confidence: 0.85,
                        target_symbol: target_entry.qualified_name_or_name(),
                    });
                    continue;
                }
            }
        }

        // Fast path B: Explicit imported symbol (chasing TS/JS barrel re-exports up to MAX_BARREL_HOPS!)
        if let Some((imp_file, orig_sym)) = ts_imported_syms.get(target_name) {
            let mut vis = HashSet::new();
            let resolved_target = catalog
                .resolve_through_barrels(imp_file, orig_sym, 0, &mut vis)
                .or_else(|| {
                    if orig_sym == "default" {
                        let stem = imp_file
                            .rsplit('/')
                            .next()
                            .and_then(|f| f.split('.').next())
                            .unwrap_or("");
                        catalog.by_file.get(imp_file).and_then(|nodes| {
                            nodes
                                .iter()
                                .find(|n| n.is_exported && n.receiver_type.is_none() && (n.name == target_name || n.name == stem))
                                .or_else(|| {
                                    let exps: Vec<_> = nodes
                                        .iter()
                                        .filter(|n| n.is_exported && n.receiver_type.is_none() && matches!(n.kind.as_str(), "function" | "class" | "const"))
                                        .collect();
                                    if exps.len() == 1 { Some(exps[0]) } else { None }
                                })
                        })
                    } else {
                        None
                    }
                });
            if let Some(target_entry) = resolved_target {
                let edge_kind = match r.ref_kind.as_str() {
                    "call" => "calls",
                    "value_ref" => "value_ref",
                    "type_ref" => "type_ref",
                    "implements" => "implements",
                    _ => "field_access",
                };
                out_edges.push(EdgeRecord {
                    source_id: r.source_id.clone(),
                    target_id: target_entry.id.clone(),
                    source_file: source_file.to_string(),
                    target_file: target_entry.file_path.clone(),
                    kind: edge_kind.into(),
                    line: r.line,
                    col: r.col,
                    confidence: if orig_sym == "default" { 0.95 } else { 0.99 },
                    target_symbol: target_entry.name.clone(),
                });
                continue;
            }
        }

        // Fast path B2: Namespace-imported member (`import * as Inputs from "./inputs"` -> `<Inputs.AmountInput />` / `Inputs.foo()`)
        if !is_go && !r.target_hint.is_empty() {
            if let Some((imp_file, orig_sym)) = ts_imported_syms.get(&r.target_hint) {
                if orig_sym == "*" {
                    let mut vis = HashSet::new();
                    if let Some(target_entry) = catalog.resolve_through_barrels(imp_file, target_name, 0, &mut vis) {
                        let edge_kind = match r.ref_kind.as_str() {
                            "call" => "calls",
                            "value_ref" => "value_ref",
                            "type_ref" => "type_ref",
                            "implements" => "implements",
                            _ => "field_access",
                        };
                        out_edges.push(EdgeRecord {
                            source_id: r.source_id.clone(),
                            target_id: target_entry.id.clone(),
                            source_file: source_file.to_string(),
                            target_file: target_entry.file_path.clone(),
                            kind: edge_kind.into(),
                            line: r.line,
                            col: r.col,
                            confidence: 0.99,
                            target_symbol: target_entry.name.clone(),
                        });
                        continue;
                    }
                }
            }
        }
        // Fast path C: Receiver-typed member access/call for Rust/TS (`policy.maxBurst`, `self.resolver`, `cfg.cors`)
        if !is_go && !r.target_hint.is_empty() {
            let recv_members = catalog
                .by_recv_member
                .get(&(r.target_hint.clone(), target_name.to_string()))
                .or_else(|| {
                    if source_file.ends_with(".rs") && r.alias == "::" {
                        r.target_hint.rsplit_once("::").and_then(|(_, last)| {
                            catalog
                                .by_recv_member
                                .get(&(last.to_string(), target_name.to_string()))
                        })
                    } else {
                        None
                    }
                });
            if let Some(members) = recv_members {
                if let Some(target_entry) = pick_best_candidate(
                    members,
                    source_file,
                    source_pkg,
                    &imported_files,
                    catalog,
                    r.ref_kind == "implements",
                    true,
                    true,
                ) {
                    let edge_kind = match r.ref_kind.as_str() {
                        "call" => "calls",
                        "value_ref" => "value_ref",
                        _ => "field_access",
                    };
                    out_edges.push(EdgeRecord {
                        source_id: r.source_id.clone(),
                        target_id: target_entry.id.clone(),
                        source_file: source_file.to_string(),
                        target_file: target_entry.file_path.clone(),
                        kind: edge_kind.into(),
                        line: r.line,
                        col: r.col,
                        confidence: 0.9,
                        target_symbol: target_entry.qualified_name_or_name(),
                    });
                    // For enum variants/members (`State::SubmoduleShort`, `Mode.Fast`), also link the parent enum node.
                    if matches!(target_entry.kind.as_str(), "enum_variant" | "enum_member") {
                        if let Some(ref recv) = target_entry.receiver_type {
                            if let Some(parent_enum) = catalog.by_file.get(&target_entry.file_path).and_then(|nodes| {
                                nodes.iter().find(|n| n.kind == "enum" && n.name == *recv)
                            }) {
                                out_edges.push(EdgeRecord {
                                    source_id: r.source_id.clone(),
                                    target_id: parent_enum.id.clone(),
                                    source_file: source_file.to_string(),
                                    target_file: parent_enum.file_path.clone(),
                                    kind: "value_ref".into(),
                                    line: r.line,
                                    col: r.col,
                                    confidence: 0.9,
                                    target_symbol: parent_enum.name.clone(),
                                });
                            }
                        }
                    }
                    // 1-hop field -> field type expansion for TS/JS & Rust (matching Go Case A2!):
                    // e.g. `cfg.cors` where `Config.cors: CorsConfig` emits direct `field_access` edge to `CorsConfig`!
                    if target_entry.kind == "field" && !target_entry.signature.is_empty() {
                        let ftype_base = target_entry
                            .signature
                            .rsplit("::")
                            .next()
                            .unwrap_or(&target_entry.signature)
                            .rsplit('.')
                            .next()
                            .unwrap_or(&target_entry.signature)
                            .trim();
                        if !ftype_base.is_empty()
                            && !is_ts_builtin_type(ftype_base)
                            && !is_rust_builtin_type(ftype_base)
                        {
                            let mut ftype_scope = imported_files.clone();
                            ftype_scope.insert(target_entry.file_path.clone());
                            let field_pkg = catalog
                                .file_pkg
                                .get(&target_entry.file_path)
                                .map(String::as_str)
                                .unwrap_or(source_pkg);
                            if let Some(type_cands) = catalog.by_name.get(ftype_base) {
                                if let Some(ftype_node) = pick_best_candidate(
                                    type_cands,
                                    &target_entry.file_path,
                                    field_pkg,
                                    &ftype_scope,
                                    catalog,
                                    true,
                                    false,
                                    false,
                                ) {
                                    out_edges.push(EdgeRecord {
                                        source_id: r.source_id.clone(),
                                        target_id: ftype_node.id.clone(),
                                        source_file: source_file.to_string(),
                                        target_file: ftype_node.file_path.clone(),
                                        kind: "field_access".into(),
                                        line: r.line,
                                        col: r.col,
                                        confidence: 0.90,
                                        target_symbol: ftype_node.name.clone(),
                                    });
                                }
                            }
                        }
                    }
                    continue;
                }
            }
        }

        // Rust explicit type-path `::` calls (`String::new`, `Vec::new`, `HashMap::new`, `Self::...`
        // from another type/file, `std::...`) that missed `by_recv_member` must NEVER fall through
        // to untyped symbol-name or crate-wide `exact_receiver = false` matching!
        let is_rust_path_qualified =
            source_file.ends_with(".rs")
                && matches!(r.ref_kind.as_str(), "call" | "value_ref" | "type_ref")
                && r.alias == "::";
        if is_rust_path_qualified {
            let last_seg = r
                .target_hint
                .rsplit_once("::")
                .map_or(r.target_hint.as_str(), |(_, last)| last);
            let is_stdlib_path = r.target_hint.starts_with("std::")
                || r.target_hint.starts_with("core::")
                || r.target_hint.starts_with("alloc::");
            let is_type_path = last_seg
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_uppercase());
            if is_stdlib_path || is_type_path {
                continue;
            }
        }

        // General path D: Symbol table lookup prioritized by (1) imported files, (2) same package, (3) unique prod workspace def
        let is_rust_untyped_receiver_call = source_file.ends_with(".rs")
            && r.ref_kind == "call"
            && !r.target_hint.is_empty()
            && !is_rust_path_qualified
            && !is_rust_ubiquitous_method_name(target_name);
        if let Some(candidates) = catalog.by_name.get(target_name) {
            // Exclude `enum_variant` / `enum_member` from unqualified `catalog.by_name` fallback
            // unless that variant name itself was explicitly imported via `use ...::<Variant>`.
            let allow_unqualified_enum_variant =
                rust_explicit_use_names.contains(target_name) || ts_imported_syms.contains_key(target_name);
            let filtered_candidates: Vec<SymbolIndexEntry>;
            let eff_candidates: &[SymbolIndexEntry] = if !allow_unqualified_enum_variant
                && candidates.iter().any(|c| matches!(c.kind.as_str(), "enum_variant" | "enum_member"))
            {
                filtered_candidates = candidates
                    .iter()
                    .filter(|c| !matches!(c.kind.as_str(), "enum_variant" | "enum_member"))
                    .cloned()
                    .collect();
                &filtered_candidates
            } else {
                candidates
            };
            if let Some(target_entry) = pick_best_candidate(
                eff_candidates,
                source_file,
                source_pkg,
                &imported_files,
                catalog,
                r.ref_kind == "implements",
                is_rust_untyped_receiver_call,
                false,
            ) {
                // Avoid emitting noisy self-file field_access unless cross-file or implements
                if target_entry.file_path == source_file
                    && r.ref_kind == "field_access"
                    && target_entry.kind == "field"
                {
                    continue;
                }
                // For `value_ref`, avoid false-positive cross-file matches on common local variable names:
                // require imported file, same package, or unique exported workspace symbol.
                let in_imported = imported_files.contains(&target_entry.file_path)
                    || (is_go
                        && go_import_lines.contains_key(
                            target_entry
                                .file_path
                                .rsplit_once('/')
                                .map_or("", |(d, _)| d),
                        ));
                let in_same_pkg = catalog.file_pkg.get(&target_entry.file_path).map(String::as_str)
                    == Some(source_pkg);
                if r.ref_kind == "value_ref"
                    && !in_imported
                    && !in_same_pkg
                    && !(eff_candidates.len() == 1 && target_entry.is_exported)
                {
                    continue;
                }
                // Bare local variable `value_ref` (no receiver/member access) must not bind to class methods
                // (e.g. `const record = ...; foo(record)` must never pollute `SnapshotStore.record`).
                if r.ref_kind == "value_ref" && r.alias.is_empty() && target_entry.kind == "method" {
                    continue;
                }
                // For Rust `impl Trait for Type`, resolve source_id to actual struct/enum node if present
                let source_id = if r.ref_kind == "implements" && !r.target_hint.is_empty() {
                    catalog
                        .by_file
                        .get(source_file)
                        .and_then(|nodes| {
                            nodes
                                .iter()
                                .find(|n| n.name == r.target_hint)
                                .map(|n| n.id.clone())
                        })
                        .unwrap_or_else(|| r.source_id.clone())
                } else {
                    r.source_id.clone()
                };
                let edge_kind = match r.ref_kind.as_str() {
                    "call" => "calls",
                    "value_ref" => "value_ref",
                    "type_ref" if r.alias == "embedded" => "embeds",
                    "type_ref" => "type_ref",
                    "implements" => "implements",
                    "field_access" => "field_access",
                    other => other,
                };
                out_edges.push(EdgeRecord {
                    source_id,
                    target_id: target_entry.id.clone(),
                    source_file: source_file.to_string(),
                    target_file: target_entry.file_path.clone(),
                    kind: edge_kind.into(),
                    line: r.line,
                    col: r.col,
                    confidence: if in_imported {
                        0.92
                    } else if in_same_pkg {
                        0.88
                    } else {
                        0.65
                    },
                    target_symbol: target_entry.name.clone(),
                });
            }
        }
    }
    // Emit Go package-level `imports` edges for each imported workspace Go package
    if is_go {
        for (go_dir, (line, col)) in &go_import_lines {
            let touched = go_dir_touched_files.get(go_dir);
            if let Some(files) = touched {
                for tf in files {
                    out_edges.push(EdgeRecord {
                        source_id: file_node_id(source_file),
                        target_id: file_node_id(tf),
                        source_file: source_file.to_string(),
                        target_file: tf.clone(),
                        kind: "imports".into(),
                        line: *line,
                        col: *col,
                        confidence: 0.95,
                        target_symbol: String::new(),
                    });
                }
            } else if let Some(dir_files) = catalog.go_dir_files.get(go_dir) {
                // Fallback: link to the first non-generated file in that Go package dir
                if let Some(primary) = dir_files
                    .iter()
                    .find(|f| catalog.file_role.get(*f).map(String::as_str) == Some("prod"))
                    .or_else(|| dir_files.first())
                {
                    out_edges.push(EdgeRecord {
                        source_id: file_node_id(source_file),
                        target_id: file_node_id(primary),
                        source_file: source_file.to_string(),
                        target_file: primary.clone(),
                        kind: "imports".into(),
                        line: *line,
                        col: *col,
                        confidence: 0.85,
                        target_symbol: String::new(),
                    });
                }
            }
        }
    }
}

impl SymbolIndexEntry {
    fn qualified_name_or_name(&self) -> String {
        match &self.receiver_type {
            Some(r) => format!("{r}.{}", self.name),
            None => self.name.clone(),
        }
    }
}

fn find_symbol_in_files<'a>(
    files: &[String],
    sym_name: &str,
    catalog: &'a SymbolCatalog,
) -> Option<&'a SymbolIndexEntry> {
    for f in files {
        if let Some(nodes) = catalog.by_file.get(f) {
            if let Some(found) = nodes.iter().find(|n| n.name == sym_name && n.kind != "field") {
                return Some(found);
            }
        }
    }
    None
}

fn pick_member_target<'a>(
    candidates: &'a [SymbolIndexEntry],
    source_file: &str,
    source_pkg: &str,
    preferred_go_dir: Option<&str>,
    catalog: &SymbolCatalog,
) -> Option<&'a SymbolIndexEntry> {
    if let Some(dir) = preferred_go_dir {
        if let Some(hit) = candidates.iter().find(|c| {
            c.file_path.rsplit_once('/').map_or("", |(d, _)| d) == dir
                && !c.file_path.ends_with("_test.go")
        }) {
            return Some(hit);
        }
    }
    if let Some(hit) = candidates
        .iter()
        .find(|c| catalog.file_pkg.get(&c.file_path).map(String::as_str) == Some(source_pkg))
    {
        return Some(hit);
    }
    candidates
        .iter()
        .find(|c| {
            c.file_path != source_file
                && catalog.file_role.get(&c.file_path).map(String::as_str) == Some("prod")
        })
        .or_else(|| candidates.first())
}

fn rust_crate_key(rel_path: &str) -> &str {
    if rel_path.starts_with("src/")
        || rel_path.starts_with("tests/")
        || rel_path.starts_with("benches/")
        || rel_path.starts_with("examples/")
    {
        return "";
    }
    for marker in ["/src/", "/tests/", "/benches/", "/examples/"] {
        if let Some(idx) = rel_path.find(marker) {
            return &rel_path[..idx];
        }
    }
    rel_path.rsplit_once('/').map_or("", |(d, _)| d)
}

fn is_rust_ubiquitous_method_name(name: &str) -> bool {
    matches!(
        name,
        "new"
            | "default"
            | "fmt"
            | "from"
            | "into"
            | "try_from"
            | "try_into"
            | "len"
            | "is_empty"
            | "get"
            | "get_mut"
            | "push"
            | "pop"
            | "insert"
            | "remove"
            | "clear"
            | "clone"
            | "to_string"
            | "as_str"
            | "as_bytes"
            | "parse"
            | "iter"
            | "iter_mut"
            | "into_iter"
            | "map"
            | "and_then"
            | "unwrap"
            | "expect"
            | "ok"
            | "err"
            | "build"
            | "read"
            | "write"
            | "flush"
            | "close"
            | "next"
    )
}

fn pick_best_candidate<'a>(
    candidates: &'a [SymbolIndexEntry],
    source_file: &str,
    source_pkg: &str,
    imported_files: &HashSet<String>,
    catalog: &SymbolCatalog,
    prefer_type_like: bool,
    is_receiver_member: bool,
    exact_receiver: bool,
) -> Option<&'a SymbolIndexEntry> {
    let type_ok = |c: &SymbolIndexEntry| {
        if prefer_type_like {
            matches!(c.kind.as_str(), "trait" | "interface" | "class" | "struct" | "type")
        } else {
            true
        }
    };
    let same_ext_family = |a: &str, b: &str| {
        let ea = a.rsplit('.').next().unwrap_or("");
        let eb = b.rsplit('.').next().unwrap_or("");
        if ea == eb {
            return true;
        }
        matches!(
            (ea, eb),
            ("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs",
             "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs")
        )
    };
    // 1. Same file MUST take precedence over unimported symbols living in imported files
    //    (explicitly imported symbols already resolved in Fast Path B `ts_imported_syms`).
    if let Some(hit) = candidates
        .iter()
        .find(|c| type_ok(c) && c.file_path == source_file)
    {
        return Some(hit);
    }
    // 2. Explicitly imported file
    if let Some(hit) = candidates
        .iter()
        .find(|c| type_ok(c) && imported_files.contains(&c.file_path))
    {
        return Some(hit);
    }
    // 3. Same-package implicit visibility (Go package-level)
    if source_file.ends_with(".go") && !source_pkg.is_empty() {
        if let Some(hit) = candidates.iter().find(|c| {
            type_ok(c)
                && c.file_path != source_file
                && catalog.file_pkg.get(&c.file_path).map(String::as_str) == Some(source_pkg)
                && catalog.file_role.get(&c.file_path).map(String::as_str) == Some("prod")
        }) {
            return Some(hit);
        }
        if let Some(hit) = candidates.iter().find(|c| {
            type_ok(c)
                && c.file_path != source_file
                && catalog.file_pkg.get(&c.file_path).map(String::as_str) == Some(source_pkg)
        }) {
            return Some(hit);
        }
    }
    // 3b. Rust crate-wide inherent `impl` receiver-method visibility (`impl StateMachine` in another module)
    if source_file.ends_with(".rs") && is_receiver_member {
        let src_crate = rust_crate_key(source_file);
        let same_crate_prod_methods: Vec<&SymbolIndexEntry> = candidates
            .iter()
            .filter(|c| {
                type_ok(c)
                    && c.file_path.ends_with(".rs")
                    && rust_crate_key(&c.file_path) == src_crate
                    && catalog.file_role.get(&c.file_path).map(String::as_str) == Some("prod")
                    && matches!(c.kind.as_str(), "method" | "enum_variant" | "enum_member")
            })
            .collect();
        if exact_receiver {
            if let Some(hit) = same_crate_prod_methods.first().copied() {
                return Some(hit);
            }
            if let Some(hit) = candidates.iter().find(|c| {
                type_ok(c)
                    && c.file_path.ends_with(".rs")
                    && rust_crate_key(&c.file_path) == src_crate
                    && catalog.file_role.get(&c.file_path).map(String::as_str) == Some("prod")
            }) {
                return Some(hit);
            }
            if let Some(hit) = candidates.iter().find(|c| {
                type_ok(c)
                    && c.file_path.ends_with(".rs")
                    && rust_crate_key(&c.file_path) == src_crate
            }) {
                return Some(hit);
            }
            let workspace_prod_methods: Vec<&SymbolIndexEntry> = candidates
                .iter()
                .filter(|c| {
                    type_ok(c)
                        && c.file_path.ends_with(".rs")
                        && catalog.file_role.get(&c.file_path).map(String::as_str) == Some("prod")
                        && c.kind == "method"
                })
                .collect();
            if workspace_prod_methods.len() == 1 {
                return workspace_prod_methods.first().copied();
            }
        } else if same_crate_prod_methods.len() == 1 {
            return same_crate_prod_methods.first().copied();
        }
    }
    // 4. Unique exported prod trait/interface fallback (strictly for `implements`, never cross-file unimported calls!)
    if prefer_type_like {
        let prod_same_lang: Vec<&SymbolIndexEntry> = candidates
            .iter()
            .filter(|c| {
                type_ok(c)
                    && c.is_exported
                    && c.kind != "field"
                    && same_ext_family(source_file, &c.file_path)
                    && catalog.file_role.get(&c.file_path).map(String::as_str) == Some("prod")
            })
            .collect();
        if prod_same_lang.len() <= 2 {
            return prod_same_lang.first().copied();
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Go Structural Interface Implementation Matching
// ---------------------------------------------------------------------------

fn go_method_sig_arity(sig: &str) -> Option<usize> {
    // Parse `func (r *Recv) MethodName(a, b int, c string) error` -> param count after MethodName(
    let after_func = sig.strip_prefix("func")?.trim_start();
    let rest = if after_func.starts_with('(') {
        let mut depth = 0usize;
        let mut end = None;
        for (i, ch) in after_func.char_indices() {
            match ch {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = Some(i + 1);
                        break;
                    }
                }
                _ => {}
            }
        }
        &after_func[end?..]
    } else {
        after_func
    };
    let open = rest.find('(')?;
    let after_open = &rest[open + 1..];
    let mut depth = 1usize;
    let mut close = None;
    for (i, ch) in after_open.char_indices() {
        match ch {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(i);
                    break;
                }
            }
            _ => {}
        }
    }
    let params_str = after_open[..close?].trim();
    if params_str.is_empty() {
        return Some(0);
    }
    // Split top-level commas (outside nested parens/brackets/braces)
    let mut parts = Vec::new();
    let mut start = 0usize;
    let mut d = 0usize;
    for (i, ch) in params_str.char_indices() {
        match ch {
            '(' | '[' | '{' => d += 1,
            ')' | ']' | '}' => d = d.saturating_sub(1),
            ',' if d == 0 => {
                parts.push(params_str[start..i].trim());
                start = i + 1;
            }
            _ => {}
        }
    }
    parts.push(params_str[start..].trim());
    Some(parts.iter().filter(|p| !p.is_empty()).count())
}

fn compute_go_structural_implements(catalog: &SymbolCatalog) -> Vec<EdgeRecord> {
    // 1. Collect all Go interfaces with >= 1 method (optionally with `/arity`)
    struct GoIface<'a> {
        entry: &'a SymbolIndexEntry,
        methods: Vec<(&'a str, Option<usize>)>,
    }
    let mut interfaces: Vec<GoIface<'_>> = Vec::new();
    for (file_path, nodes) in &catalog.by_file {
        if !file_path.ends_with(".go") {
            continue;
        }
        let role = catalog.file_role.get(file_path).map(String::as_str).unwrap_or("prod");
        if matches!(role, "generated" | "mock") {
            continue;
        }
        for n in nodes {
            if n.kind == "interface" {
                if let Some(rest) = n.signature.strip_prefix("methods:") {
                    let methods: Vec<(&str, Option<usize>)> = rest
                        .split(',')
                        .filter(|m| !m.is_empty())
                        .map(|m| match m.split_once('/') {
                            Some((name, a)) => (name, a.parse::<usize>().ok()),
                            None => (m, None),
                        })
                        .collect();
                    if !methods.is_empty() {
                        interfaces.push(GoIface { entry: n, methods });
                    }
                }
            }
        }
    }
    if interfaces.is_empty() {
        return Vec::new();
    }

    // 2. Collect method sets (name -> Option<arity>) per (package_key, receiver_type)
    let mut type_methods: HashMap<(String, String), HashMap<&str, Option<usize>>> = HashMap::new();
    let mut type_nodes: HashMap<(String, String), &SymbolIndexEntry> = HashMap::new();

    for (file_path, nodes) in &catalog.by_file {
        if !file_path.ends_with(".go") {
            continue;
        }
        let pkg = catalog
            .file_pkg
            .get(file_path)
            .cloned()
            .unwrap_or_default();
        for n in nodes {
            if matches!(n.kind.as_str(), "struct" | "type") {
                type_nodes
                    .entry((pkg.clone(), n.name.clone()))
                    .or_insert(n);
            } else if n.kind == "method" {
                if let Some(ref recv) = n.receiver_type {
                    type_methods
                        .entry((pkg.clone(), recv.clone()))
                        .or_default()
                        .insert(n.name.as_str(), go_method_sig_arity(&n.signature));
                }
            }
        }
    }

    // Inverted index: method_name -> list of (pkg, type_name)
    let mut by_method: HashMap<&str, Vec<&(String, String)>> = HashMap::new();
    for (key, mset) in &type_methods {
        for m in mset.keys() {
            by_method.entry(*m).or_default().push(key);
        }
    }

    let mut edges = Vec::new();
    for iface in &interfaces {
        let is_generic_single_method = iface.methods.len() == 1
            && matches!(
                iface.methods[0].0,
                "String" | "Error" | "Close" | "Read" | "Write" | "Len" | "Less" | "Swap" | "ServeHTTP"
            );
        // Start from the rarest method in the interface for O(1) candidate intersection!
        let rarest = iface
            .methods
            .iter()
            .map(|(name, _)| *name)
            .min_by_key(|m| by_method.get(*m).map_or(0, Vec::len));
        let Some(rarest) = rarest else {
            continue;
        };
        let Some(cands) = by_method.get(rarest) else {
            continue;
        };
        if iface.methods.len() == 1 && cands.len() > 64 {
            continue;
        }
        for key in cands {
            let Some(mset) = type_methods.get(*key) else {
                continue;
            };
            let all_match = iface.methods.iter().all(|(mname, req_arity)| {
                match mset.get(*mname) {
                    Some(actual_arity) => match (req_arity, actual_arity) {
                        (Some(r), Some(a)) => r == a,
                        _ => true,
                    },
                    None => false,
                }
            });
            if all_match {
                if let Some(type_entry) = type_nodes.get(*key) {
                    if type_entry.id == iface.entry.id {
                        continue;
                    }
                    edges.push(EdgeRecord {
                        source_id: type_entry.id.clone(),
                        target_id: iface.entry.id.clone(),
                        source_file: type_entry.file_path.clone(),
                        target_file: iface.entry.file_path.clone(),
                        kind: "implements".into(),
                        line: type_entry.id.rsplit('@').next().and_then(|s| s.parse().ok()).unwrap_or(1),
                        col: 0,
                        confidence: if is_generic_single_method {
                            0.55
                        } else if iface.methods.len() >= 2 {
                            0.96
                        } else {
                            0.85
                        },
                        target_symbol: iface.entry.name.clone(),
                    });
                }
            }
        }
    }
    edges
}

// ---------------------------------------------------------------------------
// Iterative HITS (`authority`, `hub`) in Rust (~15 iterations in <20ms)
// ---------------------------------------------------------------------------

fn compute_hits_in_memory(
    extracts: &[FileExtract],
    edges: &[EdgeRecord],
) -> (HashMap<String, (f64, f64)>, usize) {
    let mut node_index: HashMap<String, usize> = HashMap::with_capacity(extracts.len() * 6);
    let mut node_ids: Vec<String> = Vec::with_capacity(extracts.len() * 6);
    let mut file_role: HashMap<&str, &str> = HashMap::with_capacity(extracts.len());

    for ext in extracts {
        file_role.insert(ext.rel_path.as_str(), ext.role);
        for n in &ext.nodes {
            let idx = node_ids.len();
            node_ids.push(n.id.clone());
            node_index.insert(n.id.clone(), idx);
        }
    }
    let real_node_count = node_ids.len();
    let mut file_to_idx: HashMap<&str, usize> = HashMap::with_capacity(extracts.len());
    for ext in extracts {
        let fid = file_node_id(&ext.rel_path);
        let idx = node_ids.len();
        node_ids.push(fid.clone());
        node_index.insert(fid, idx);
        file_to_idx.insert(ext.rel_path.as_str(), idx);
    }
    let n = node_ids.len();
    if n == 0 || edges.is_empty() {
        return (HashMap::new(), 0);
    }

    let mut edges_weighted: Vec<(usize, usize, f64)> = Vec::with_capacity(edges.len() * 2);
    for e in edges {
        if e.source_file == e.target_file || e.target_file == super::contracts::CONTRACT_TARGET_FILE {
            continue;
        }
        let base_w = match e.kind.as_str() {
            "implements" => 1.2,
            "calls" => 1.0,
            "type_ref" => 0.8,
            "field_access" => 0.7,
            "imports" => 0.5,
            "reexports" => 0.3,
            _ => 0.4,
        };
        let src_role = file_role.get(e.source_file.as_str()).copied().unwrap_or("prod");
        let tgt_role = file_role.get(e.target_file.as_str()).copied().unwrap_or("prod");
        let role_mult = if src_role != "prod" { 0.1 } else { 1.0 }
            * if tgt_role != "prod" { 0.15 } else { 1.0 };
        let w = base_w * role_mult;
        if let (Some(&u), Some(&v)) = (node_index.get(&e.source_id), node_index.get(&e.target_id)) {
            if u != v {
                edges_weighted.push((u, v, w));
            }
        }
        if let (Some(&fu), Some(&fv)) = (
            file_to_idx.get(e.source_file.as_str()),
            file_to_idx.get(e.target_file.as_str()),
        ) {
            if fu != fv {
                edges_weighted.push((fu, fv, w * 0.5));
            }
        }
    }
    if edges_weighted.is_empty() {
        return (HashMap::new(), 0);
    }

    let mut auth = vec![1.0_f64 / (n as f64).sqrt(); n];
    let mut hub = vec![1.0_f64 / (n as f64).sqrt(); n];
    let mut auth_next = vec![0.0_f64; n];
    let mut hub_next = vec![0.0_f64; n];

    for _ in 0..HITS_ITERATIONS {
        auth_next.fill(0.0);
        hub_next.fill(0.0);
        for &(u, v, w) in &edges_weighted {
            auth_next[v] += w * hub[u];
        }
        let a_norm = auth_next.iter().map(|x| x * x).sum::<f64>().sqrt();
        if a_norm > 1e-12 {
            for x in &mut auth_next {
                *x /= a_norm;
            }
        }
        for &(u, v, w) in &edges_weighted {
            hub_next[u] += w * auth_next[v];
        }
        let h_norm = hub_next.iter().map(|x| x * x).sum::<f64>().sqrt();
        if h_norm > 1e-12 {
            for x in &mut hub_next {
                *x /= h_norm;
            }
        }
        std::mem::swap(&mut auth, &mut auth_next);
        std::mem::swap(&mut hub, &mut hub_next);
    }

    let mut file_auth_hub: HashMap<&str, (f64, f64)> = HashMap::with_capacity(file_to_idx.len());
    for (path, &idx) in &file_to_idx {
        file_auth_hub.insert(*path, (auth[idx], hub[idx]));
    }
    let mut scores: HashMap<String, (f64, f64)> = HashMap::with_capacity(real_node_count);
    for idx in 0..real_node_count {
        let id = &node_ids[idx];
        let fpath = id.split("::").next().unwrap_or("");
        let (fa, fh) = file_auth_hub.get(fpath).copied().unwrap_or((0.0, 0.0));
        let a = auth[idx].max(fa * 0.5);
        let h = hub[idx].max(fh * 0.5);
        if a > 0.0 || h > 0.0 {
            scores.insert(id.clone(), (a, h));
        }
    }
    (scores, HITS_ITERATIONS)
}

fn compute_and_store_hits(conn: &Connection) -> Result<usize, String> {
    let mut node_index: HashMap<String, usize> = HashMap::new();
    let mut node_ids: Vec<String> = Vec::new();
    let mut file_role: HashMap<String, String> = HashMap::new();

    {
        let mut stmt = conn
            .prepare("SELECT path, role FROM files")
            .map_err(|e| format!("hits files: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("hits files map: {e}"))?;
        for (p, role) in rows.flatten() {
            file_role.insert(p, role);
        }
    }

    {
        let mut stmt = conn
            .prepare("SELECT id FROM nodes")
            .map_err(|e| format!("hits nodes: {e}"))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| format!("hits nodes map: {e}"))?;
        for id in rows.flatten() {
            let idx = node_ids.len();
            node_ids.push(id.clone());
            node_index.insert(id, idx);
        }
    }

    // Also allocate virtual indices for `<file>` nodes so file-level `imports` flow into HITS
    let mut file_to_idx: HashMap<String, usize> = HashMap::new();
    for path in file_role.keys() {
        let fid = file_node_id(path);
        let idx = node_ids.len();
        node_ids.push(fid.clone());
        node_index.insert(fid, idx);
        file_to_idx.insert(path.clone(), idx);
    }

    let n = node_ids.len();
    if n == 0 {
        return Ok(0);
    }

    let mut edges_weighted: Vec<(usize, usize, f64)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT source_id, target_id, source_file, target_file, kind FROM edges")
            .map_err(|e| format!("hits edges: {e}"))?;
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
            .map_err(|e| format!("hits edges map: {e}"))?;
        for (src_id, tgt_id, src_file, tgt_file, kind) in rows.flatten() {
            if src_file == tgt_file || tgt_file == super::contracts::CONTRACT_TARGET_FILE {
                continue;
            }
            let base_w = match kind.as_str() {
                "implements" => 1.2,
                "calls" => 1.0,
                "type_ref" => 0.8,
                "field_access" => 0.7,
                "imports" => 0.5,
                "reexports" => 0.3,
                _ => 0.4,
            };
            let src_role = file_role.get(&src_file).map(String::as_str).unwrap_or("prod");
            let tgt_role = file_role.get(&tgt_file).map(String::as_str).unwrap_or("prod");
            let role_mult = if src_role != "prod" { 0.1 } else { 1.0 }
                * if tgt_role != "prod" { 0.15 } else { 1.0 };
            let w = base_w * role_mult;

            if let (Some(&u), Some(&v)) = (node_index.get(&src_id), node_index.get(&tgt_id)) {
                if u != v {
                    edges_weighted.push((u, v, w));
                }
            }
            // Mirror onto file-level nodes so file-level HITS scores are always meaningful
            if let (Some(&fu), Some(&fv)) = (file_to_idx.get(&src_file), file_to_idx.get(&tgt_file)) {
                if fu != fv {
                    edges_weighted.push((fu, fv, w * 0.5));
                }
            }
        }
    }

    if edges_weighted.is_empty() {
        return Ok(0);
    }

    let mut auth = vec![1.0_f64 / (n as f64).sqrt(); n];
    let mut hub = vec![1.0_f64 / (n as f64).sqrt(); n];
    let mut auth_next = vec![0.0_f64; n];
    let mut hub_next = vec![0.0_f64; n];

    for _ in 0..HITS_ITERATIONS {
        auth_next.fill(0.0);
        hub_next.fill(0.0);

        for &(u, v, w) in &edges_weighted {
            auth_next[v] += w * hub[u];
        }
        let a_norm = auth_next.iter().map(|x| x * x).sum::<f64>().sqrt();
        if a_norm > 1e-12 {
            for x in &mut auth_next {
                *x /= a_norm;
            }
        }

        for &(u, v, w) in &edges_weighted {
            hub_next[u] += w * auth_next[v];
        }
        let h_norm = hub_next.iter().map(|x| x * x).sum::<f64>().sqrt();
        if h_norm > 1e-12 {
            for x in &mut hub_next {
                *x /= h_norm;
            }
        }

        std::mem::swap(&mut auth, &mut auth_next);
        std::mem::swap(&mut hub, &mut hub_next);
    }

    // Store computed authority & hub back into `nodes` (and file-level fallback max into nodes of that file if node score is 0)
    let mut file_auth_hub: HashMap<&str, (f64, f64)> = HashMap::new();
    for (path, &idx) in &file_to_idx {
        file_auth_hub.insert(path.as_str(), (auth[idx], hub[idx]));
    }

    let mut update_stmt = conn
        .prepare("UPDATE nodes SET authority = ?1, hub = ?2 WHERE id = ?3")
        .map_err(|e| format!("prepare hits update: {e}"))?;

    // Only update real nodes (not virtual `<file>` indices)
    let real_node_count = n - file_to_idx.len();
    for idx in 0..real_node_count {
        let id = &node_ids[idx];
        let fpath = id.split("::").next().unwrap_or("");
        let (fa, fh) = file_auth_hub.get(fpath).copied().unwrap_or((0.0, 0.0));
        let a = auth[idx].max(fa * 0.5);
        let h = hub[idx].max(fh * 0.5);
        if a > 0.0 || h > 0.0 {
            let _ = update_stmt.execute(params![a, h, id]);
        }
    }

    Ok(HITS_ITERATIONS)
}

// ---------------------------------------------------------------------------
// Sync Entry Points (`graph_sync` full incremental & targeted `paths`)
// ---------------------------------------------------------------------------

pub(crate) fn graph_status(root: &Path) -> Result<GraphStatusResult, String> {
    let db_path = graph_db_path(root);
    let Some(conn) = open_graph_reader(&db_path)? else {
        return Ok(GraphStatusResult {
            ready: false,
            db_path: db_path.to_string_lossy().into_owned(),
            files: 0,
            partial_files: 0,
            nodes: 0,
            edges: 0,
            last_sync_epoch_ms: None,
        });
    };
    let files: usize = conn
        .query_row("SELECT COUNT(*) FROM files", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;
    let partial_files: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM files WHERE parse_state = 'partial'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0) as usize;
    let nodes: usize = conn
        .query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;
    let edges: usize = conn
        .query_row("SELECT COUNT(*) FROM edges", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;
    let last_sync_epoch_ms: Option<i64> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'last_sync_epoch_ms'",
            [],
            |r| r.get::<_, String>(0),
        )
        .ok()
        .and_then(|v| v.parse().ok());

    Ok(GraphStatusResult {
        ready: files > 0,
        db_path: db_path.to_string_lossy().into_owned(),
        files,
        partial_files,
        nodes,
        edges,
        last_sync_epoch_ms,
    })
}

#[cfg(test)]
pub(crate) fn graph_sync(
    root: &Path,
    resolver: &ModuleResolver,
    targeted_paths: Option<&[PathBuf]>,
    force: bool,
    context: Option<&OperationContext>,
) -> Result<GraphSyncResult, String> {
    graph_sync_with_limits(
        root,
        resolver,
        targeted_paths,
        force,
        None,
        None,
        context,
    )
}

pub(crate) fn graph_sync_with_limits(
    root: &Path,
    resolver: &ModuleResolver,
    targeted_paths: Option<&[PathBuf]>,
    force: bool,
    max_files_override: Option<usize>,
    max_bytes_override: Option<u64>,
    context: Option<&OperationContext>,
) -> Result<GraphSyncResult, String> {
    graph_sync_internal(
        root,
        resolver,
        targeted_paths,
        None,
        false,
        force,
        max_files_override,
        max_bytes_override,
        context,
    )
}

pub(crate) fn graph_sync_if_stale(
    root: &Path,
    resolver: &ModuleResolver,
    targeted_paths: Option<&[PathBuf]>,
    check_dir: Option<&str>,
    max_files_override: Option<usize>,
    max_bytes_override: Option<u64>,
    context: Option<&OperationContext>,
) -> Result<GraphSyncResult, String> {
    graph_sync_internal(
        root,
        resolver,
        targeted_paths,
        check_dir,
        true,
        false,
        max_files_override,
        max_bytes_override,
        context,
    )
}

fn graph_sync_internal(
    root: &Path,
    resolver: &ModuleResolver,
    targeted_paths: Option<&[PathBuf]>,
    check_dir: Option<&str>,
    skip_unchanged: bool,
    force: bool,
    max_files_override: Option<usize>,
    max_bytes_override: Option<u64>,
    context: Option<&OperationContext>,
) -> Result<GraphSyncResult, String> {
    let started = Instant::now();
    let canonical_root = root
        .canonicalize()
        .unwrap_or_else(|_| normalize_path(root));
    let db_path = graph_db_path(&canonical_root);

    // Refuse unsafe roots (`$HOME`, `/`, `~/Downloads`, `/Users`, `/var`, `/etc`, multi-repo hubs)
    // while allowing `/tmp/<valid-repo>` and `/var/folders/...`.
    if let Some(reason) = check_safe_graph_root(&canonical_root) {
        return Ok(GraphSyncResult {
            ok: false,
            status: "skipped_unsafe_root",
            partial: false,
            reason: Some(reason),
            capped: false,
            seeded_from_worktree: false,
            db_path: db_path.to_string_lossy().into_owned(),
            total_files: 0,
            files_parsed: 0,
            files_deleted: 0,
            partial_files: 0,
            nodes: 0,
            edges: 0,
            elapsed_ms: started.elapsed().as_millis() as u64,
            hits_iterations: 0,
            targeted: targeted_paths.is_some_and(|p| !p.is_empty()),
        });
    }

    // Execute graph sync on the dedicated 2-thread background QoS pool so foreground
    // `read`/`grep`/`refs` calls are never starved!
    graph_bg_pool().install(|| {
        if skip_unchanged {
            if let Some(paths) = targeted_paths {
                if !paths.is_empty() || check_dir.is_some() {
                    // Fast read-only staleness check BEFORE opening any write connection!
                    if let Some(reader) = open_graph_reader(&db_path)? {
                        let existing_total: usize = reader
                            .query_row("SELECT COUNT(*) FROM files", [], |r| r.get::<_, i64>(0))
                            .unwrap_or(0) as usize;
                        if existing_total > 0 {
                            let mut stale: Vec<PathBuf> = Vec::new();
                            let mut seen_rel: HashSet<String> = HashSet::new();
                            if let Ok(mut stmt) = reader
                                .prepare("SELECT mtime_ns, byte_len FROM files WHERE path = ?1")
                            {
                                for raw in paths {
                                    let abs = if raw.is_absolute() {
                                        raw.canonicalize().unwrap_or_else(|_| normalize_path(raw))
                                    } else {
                                        let joined = canonical_root.join(raw);
                                        joined.canonicalize().unwrap_or_else(|_| normalize_path(&joined))
                                    };
                                    if !abs.starts_with(&canonical_root) {
                                        continue;
                                    }
                                    let rel = rel_posix(&abs, &canonical_root);
                                    if !seen_rel.insert(rel.clone()) {
                                        continue;
                                    }
                                    let db_row: Option<(i64, i64)> = stmt
                                        .query_row(params![&rel], |r| {
                                            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
                                        })
                                        .ok();
                                    match fs::metadata(&abs) {
                                        Ok(meta) if meta.is_file() => {
                                            let indexable = is_sql_file(&abs)
                                                || matches!(detect_file_type(&abs), FileType::Code(lang) if is_graph_indexable_lang(lang));
                                            if !indexable || meta.len() > MAX_GRAPH_FILE_BYTES {
                                                continue;
                                            }
                                            let cur_mtime = mtime_ns_of(&meta);
                                            let cur_len = meta.len() as i64;
                                            if db_row != Some((cur_mtime, cur_len)) {
                                                stale.push(abs);
                                            }
                                        }
                                        _ => {
                                            if db_row.is_some() {
                                                stale.push(abs);
                                            }
                                        }
                                    }
                                }
                            }
                            if let Some(raw_dir) = check_dir {
                                let clean_dir = raw_dir
                                    .trim()
                                    .trim_start_matches("./")
                                    .trim_matches('/')
                                    .replace('\\', "/");
                                let db_dir_paths: Vec<String> = if clean_dir.is_empty() || clean_dir == "." {
                                    reader
                                        .prepare("SELECT path FROM files LIMIT 600")
                                        .ok()
                                        .and_then(|mut s| {
                                            s.query_map([], |r| r.get::<_, String>(0))
                                                .ok()
                                                .map(|rows| rows.flatten().collect())
                                        })
                                        .unwrap_or_default()
                                } else {
                                    let prefix_like = format!("{clean_dir}/%");
                                    reader
                                        .prepare("SELECT path FROM files WHERE path = ?1 OR path LIKE ?2 LIMIT 600")
                                        .ok()
                                        .and_then(|mut s| {
                                            s.query_map(params![&clean_dir, &prefix_like], |r| r.get::<_, String>(0))
                                                .ok()
                                                .map(|rows| rows.flatten().collect())
                                        })
                                        .unwrap_or_default()
                                };
                                for rel in db_dir_paths {
                                    if seen_rel.contains(&rel) {
                                        continue;
                                    }
                                    let abs = canonical_root.join(&rel);
                                    if !abs.is_file() {
                                        seen_rel.insert(rel);
                                        stale.push(abs);
                                    }
                                }
                            }
                            if stale.is_empty() {
                                let partial_files: usize = reader
                                    .query_row("SELECT COUNT(*) FROM files WHERE parse_state = 'partial'", [], |r| r.get::<_, i64>(0))
                                    .unwrap_or(0) as usize;
                                let nodes: usize = reader
                                    .query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get::<_, i64>(0))
                                    .unwrap_or(0) as usize;
                                let edges: usize = reader
                                    .query_row("SELECT COUNT(*) FROM edges", [], |r| r.get::<_, i64>(0))
                                    .unwrap_or(0) as usize;
                                return Ok(GraphSyncResult {
                                    ok: true,
                                    status: "ok",
                                    partial: false,
                                    reason: None,
                                    capped: false,
                                    seeded_from_worktree: false,
                                    db_path: db_path.to_string_lossy().into_owned(),
                                    total_files: existing_total,
                                    files_parsed: 0,
                                    files_deleted: 0,
                                    partial_files,
                                    nodes,
                                    edges,
                                    elapsed_ms: started.elapsed().as_millis() as u64,
                                    hits_iterations: 0,
                                    targeted: true,
                                });
                            }
                            drop(reader);
                            if stale.len() <= 32 {
                                let writer_lock = graph_writer_mutex(&db_path);
                                let _writer_guard = writer_lock.lock().unwrap_or_else(|e| e.into_inner());
                                let mut conn = open_graph_writer(&db_path)?;
                                let js_resolver = resolver.get(&canonical_root);
                                return sync_targeted_paths(
                                    &mut conn,
                                    &db_path,
                                    &canonical_root,
                                    &js_resolver,
                                    &stale,
                                    started,
                                );
                            }
                            // >32 stale files: fall through to full parallel incremental sync!
                        }
                    }
                }
            }
        }

        let writer_lock = graph_writer_mutex(&db_path);
        let _writer_guard = writer_lock.lock().unwrap_or_else(|e| e.into_inner());
        let seeded_from_worktree = try_seed_from_sibling_worktree(&canonical_root, &db_path);
        let mut conn = open_graph_writer(&db_path)?;
        let js_resolver = resolver.get(&canonical_root);

        if !skip_unchanged {
          if let Some(paths) = targeted_paths {
            if !paths.is_empty() {
                let mut res = sync_targeted_paths(
                    &mut conn,
                    &db_path,
                    &canonical_root,
                    &js_resolver,
                    paths,
                    started,
                )?;
                res.seeded_from_worktree = seeded_from_worktree;
                return Ok(res);
            }
          }
        }

        // Full incremental sync via `walk::walk_with_extra_ignored` (pruning `.venv`, `Pods`, etc. at dir entry!)
        let walk_report = walk::walk_with_extra_ignored(
            &canonical_root,
            &WalkOptions {
                visibility: Visibility::Project,
                policy_root: Some(canonical_root.clone()),
                min_depth: 1,
                max_depth: None,
                patterns: Vec::new(),
                deadline: context.and_then(|c| c.deadline),
                cancelled: context.map(|c| Arc::clone(&c.cancelled)),
                candidate_cap: None,
            },
            GRAPH_SKIP_DIRS,
        )?;

        if !walk_report.complete {
            // Bounded sync hit its deadline or was cancelled mid-walk: NEVER compute `deleted` or
            // prune unwalked files from `graph.sqlite`! Preserve all existing graph rows intact.
            let st = graph_status(&canonical_root)?;
            return Ok(GraphSyncResult {
                ok: false,
                status: "partial_deadline",
                partial: true,
                reason: Some(format!(
                    "Walk stopped before completing ({}); preserved existing graph ({} files) without pruning.",
                    walk_report
                        .reason
                        .map(|r| format!("{r:?}"))
                        .unwrap_or_else(|| "deadline_or_cancelled".to_string()),
                    st.files
                )),
                capped: false,
                seeded_from_worktree,
                db_path: db_path.to_string_lossy().into_owned(),
                total_files: st.files,
                files_parsed: 0,
                files_deleted: 0,
                partial_files: st.partial_files,
                nodes: st.nodes,
                edges: st.edges,
                elapsed_ms: started.elapsed().as_millis() as u64,
                hits_iterations: 0,
                targeted: false,
            });
        }

        let max_files = max_files_override.unwrap_or(MAX_AUTO_SYNC_FILES);
        let max_bytes = max_bytes_override.unwrap_or(MAX_AUTO_SYNC_BYTES);
        let enforce_cap = !force;

        let mut walked_code_files: Vec<(PathBuf, String, i64, i64)> = Vec::new();
        let mut all_walked_paths: Vec<PathBuf> = Vec::new();
        let mut total_source_bytes: u64 = 0;

        for entry in &walk_report.entries {
            if entry.kind != EntryKind::File {
                continue;
            }
            let abs_path = if entry.path.is_absolute() {
                entry.path.clone()
            } else {
                canonical_root.join(&entry.path)
            };
            let rel = rel_posix(&abs_path, &canonical_root);
            if is_graph_skipped_rel_path(&rel) {
                continue;
            }
            all_walked_paths.push(abs_path.clone());
            let indexable = is_sql_file(&abs_path)
                || matches!(detect_file_type(&abs_path), FileType::Code(lang) if is_graph_indexable_lang(lang));
            if !indexable || entry.size > MAX_GRAPH_FILE_BYTES {
                continue;
            }
            total_source_bytes = total_source_bytes.saturating_add(entry.size);
            let mtime_ns = entry.modified_ns.unwrap_or(0) as i64;
            walked_code_files.push((abs_path, rel, mtime_ns, entry.size as i64));
            if enforce_cap && (walked_code_files.len() > max_files || total_source_bytes > max_bytes) {
                return Ok(GraphSyncResult {
                    ok: false,
                    status: "capped_background_limit",
                    partial: false,
                    reason: Some(format!(
                        "Workspace exceeds background auto-sync cap ({max_files} files / {} MiB); falling back to scoped on-demand indexing",
                        max_bytes / (1024 * 1024)
                    )),
                    capped: true,
                    seeded_from_worktree,
                    db_path: db_path.to_string_lossy().into_owned(),
                    total_files: walked_code_files.len(),
                    files_parsed: 0,
                    files_deleted: 0,
                    partial_files: 0,
                    nodes: 0,
                    edges: 0,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    hits_iterations: 0,
                    targeted: false,
                });
            }
        }

        // Load existing (path -> (mtime_ns, byte_len, content_hash)) from DB
        let mut existing: HashMap<String, (i64, i64, String)> = HashMap::new();
        if !force {
            let mut stmt = conn
                .prepare("SELECT path, mtime_ns, byte_len, content_hash FROM files")
                .map_err(|e| format!("read existing files: {e}"))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| format!("map existing files: {e}"))?;
            for (p, m, b, h) in rows.flatten() {
                existing.insert(p, (m, b, h));
            }
        }

        let current_set: HashSet<&str> = walked_code_files
            .iter()
            .map(|(_, rel, _, _)| rel.as_str())
            .collect();

        let deleted: Vec<String> = existing
            .keys()
            .filter(|p| !current_set.contains(p.as_str()))
            .cloned()
            .collect();

        // Split mtime-different candidates into:
        // (a) definitely changed (new file, force, or byte_len differs), vs.
        // (b) same byte_len with different mtime (typical fresh git worktree seed!) — verify by content_hash in parallel!
        let mut definitely_changed: Vec<(PathBuf, String, i64, i64)> = Vec::new();
        let mut hash_check_candidates: Vec<(PathBuf, String, i64, i64, String)> = Vec::new();

        for (abs_path, rel, mtime, size) in walked_code_files {
            if force {
                definitely_changed.push((abs_path, rel, mtime, size));
            } else if let Some((em, es, eh)) = existing.get(&rel) {
                if *em == mtime && *es == size {
                    continue;
                } else if *es == size && !eh.is_empty() {
                    hash_check_candidates.push((abs_path, rel, mtime, size, eh.clone()));
                } else {
                    definitely_changed.push((abs_path, rel, mtime, size));
                }
            } else {
                definitely_changed.push((abs_path, rel, mtime, size));
            }
        }

        let mut mtime_only_updates: Vec<(String, i64)> = Vec::new();
        if !hash_check_candidates.is_empty() {
            let checked: Vec<(bool, PathBuf, String, i64, i64)> = hash_check_candidates
                .into_par_iter()
                .map(|(abs_path, rel, mtime, size, prev_hash)| {
                    let same = fs::read(&abs_path)
                        .ok()
                        .is_some_and(|b| sha256_short(&b) == prev_hash);
                    (same, abs_path, rel, mtime, size)
                })
                .collect();
            for (same, abs_path, rel, mtime, size) in checked {
                if same {
                    mtime_only_updates.push((rel, mtime));
                } else {
                    definitely_changed.push((abs_path, rel, mtime, size));
                }
            }
        }

        if !mtime_only_updates.is_empty() {
            if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
                if let Ok(mut upd) = tx.prepare("UPDATE files SET mtime_ns = ?1 WHERE path = ?2") {
                    for (rel, mtime) in &mtime_only_updates {
                        let _ = upd.execute(params![mtime, rel]);
                    }
                }
                let _ = tx.commit();
            }
        }

        let changed = definitely_changed;

        if deleted.is_empty() && changed.is_empty() && !existing.is_empty() {
            let st = graph_status(&canonical_root)?;
            return Ok(GraphSyncResult {
                ok: true,
                status: "ok",
                partial: false,
                reason: None,
                capped: false,
                seeded_from_worktree,
                db_path: db_path.to_string_lossy().into_owned(),
                total_files: st.files,
                files_parsed: 0,
                files_deleted: 0,
                partial_files: st.partial_files,
                nodes: st.nodes,
                edges: st.edges,
                elapsed_ms: started.elapsed().as_millis() as u64,
                hits_iterations: 0,
                targeted: false,
            });
        }

        let go_mods = GoModMap::scan(&canonical_root, &all_walked_paths);
        let cancelled = context.map(|c| Arc::clone(&c.cancelled));

        // Parallel fault-tolerant AST extraction on the dedicated 2-thread background pool!
        let extracts: Vec<FileExtract> = changed
            .par_iter()
            .filter_map(|(abs_path, rel, mtime, size)| {
                if cancelled
                    .as_ref()
                    .is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed))
                {
                    return None;
                }
                extract_file_graph(
                    abs_path,
                    rel,
                    &canonical_root,
                    *mtime,
                    *size,
                    &js_resolver,
                    &go_mods,
                )
            })
            .collect();

        let files_parsed = extracts.len();
        let files_deleted = deleted.len();
        if cancelled
            .as_ref()
            .is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed))
            && extracts.len() < changed.len()
        {
            let st = graph_status(&canonical_root)?;
            return Ok(GraphSyncResult {
                ok: false,
                status: "partial_deadline",
                partial: true,
                reason: Some(format!(
                    "Graph extraction cancelled mid-sync ({}/{} files); preserved existing graph ({} files) without pruning.",
                    extracts.len(),
                    changed.len(),
                    st.files
                )),
                capped: false,
                seeded_from_worktree,
                db_path: db_path.to_string_lossy().into_owned(),
                total_files: st.files,
                files_parsed: 0,
                files_deleted: 0,
                partial_files: st.partial_files,
                nodes: st.nodes,
                edges: st.edges,
                elapsed_ms: started.elapsed().as_millis() as u64,
                hits_iterations: 0,
                targeted: false,
            });
        }
        // Any non-force sync on a non-empty DB holds only changed/new files in `extracts`;
        // it MUST use the incremental path and NEVER wipe unchanged rows via the cold path.
        let is_incremental = !force && !existing.is_empty();
        let _ = files_parsed + files_deleted;

        let mut res = apply_extracts_and_resolve(
            &mut conn,
            &db_path,
            &canonical_root,
            &extracts,
            &deleted,
            is_incremental,
            false,
            started,
        )?;
        res.seeded_from_worktree = seeded_from_worktree;
        Ok(res)
    })
}

fn sync_targeted_paths(
    conn: &mut Connection,
    db_path: &Path,
    canonical_root: &Path,
    js_resolver: &Resolver,
    paths: &[PathBuf],
    started: Instant,
) -> Result<GraphSyncResult, String> {
    let go_mods = GoModMap::scan(canonical_root, &[]);
    let mut extracts = Vec::new();
    let mut deleted = Vec::new();

    for raw in paths {
        let abs = if raw.is_absolute() {
            raw.canonicalize().unwrap_or_else(|_| normalize_path(raw))
        } else {
            let joined = canonical_root.join(raw);
            joined.canonicalize().unwrap_or_else(|_| normalize_path(&joined))
        };
        if !abs.starts_with(canonical_root) {
            continue;
        }
        let rel = rel_posix(&abs, canonical_root);
        match fs::metadata(&abs) {
            Ok(meta) if meta.is_file() => {
                if let Some(ext) = extract_file_graph(
                    &abs,
                    &rel,
                    canonical_root,
                    mtime_ns_of(&meta),
                    meta.len() as i64,
                    js_resolver,
                    &go_mods,
                ) {
                    extracts.push(ext);
                } else {
                    deleted.push(rel);
                }
            }
            _ => {
                deleted.push(rel);
            }
        }
    }

    if extracts.is_empty() && deleted.is_empty() {
        let st = graph_status(canonical_root)?;
        return Ok(GraphSyncResult {
            ok: true,
            status: "ok",
            partial: false,
            reason: None,
            capped: false,
            seeded_from_worktree: false,
            db_path: db_path.to_string_lossy().into_owned(),
            total_files: st.files,
            files_parsed: 0,
            files_deleted: 0,
            partial_files: st.partial_files,
            nodes: st.nodes,
            edges: st.edges,
            elapsed_ms: started.elapsed().as_millis() as u64,
            hits_iterations: 0,
            targeted: true,
        });
    }
    apply_extracts_and_resolve(
        conn,
        db_path,
        canonical_root,
        &extracts,
        &deleted,
        true,
        true,
        started,
    )
}

/// Filter a file's extracted `raw_refs` to only rows that can participate in cross-file
/// incremental re-resolution (`import`/`reexport`/`implements`, refs that resolved to a
/// cross-file edge, or refs targeting a workspace-imported package alias / symbol).
/// Intra-file local calls and unresolved external/stdlib calls are omitted from SQLite
/// (modified files always re-extract fresh `raw_refs` from disk, and unmodified affected
/// files preserve their intra-file edges).
fn collect_persistable_raw_refs<'a>(
    rel_path: &str,
    raw_refs: &'a [RawRefRecord],
    resolved_edges: &[EdgeRecord],
) -> Vec<&'a RawRefRecord> {
    let mut cross_file_sites: HashSet<(u32, u32)> = HashSet::new();
    for e in resolved_edges {
        if e.target_file != rel_path {
            cross_file_sites.insert((e.line, e.col));
        }
    }
    let mut workspace_import_aliases: HashSet<&str> = HashSet::new();
    let mut workspace_import_names: HashSet<&str> = HashSet::new();
    for r in raw_refs {
        if matches!(r.ref_kind.as_str(), "import" | "type_import") && !r.target_hint.is_empty() {
            if !r.alias.is_empty() {
                workspace_import_aliases.insert(r.alias.as_str());
                workspace_import_names.insert(r.alias.as_str());
            }
            if !r.target_name.is_empty() {
                workspace_import_names.insert(r.target_name.as_str());
            }
        }
    }
    let mut keep: Vec<&'a RawRefRecord> = Vec::with_capacity(raw_refs.len() / 3 + 8);
    for r in raw_refs {
        let should_keep = matches!(
            r.ref_kind.as_str(),
            "import" | "type_import" | "reexport" | "type_reexport" | "implements" | "contract_write" | "contract_read"
        )
            || r.alias == "embedded"
            || cross_file_sites.contains(&(r.line, r.col))
            || (!r.target_hint.is_empty() && workspace_import_aliases.contains(r.target_hint.as_str()))
            || (r.target_hint.is_empty() && workspace_import_names.contains(r.target_name.as_str()));
        if should_keep {
            keep.push(r);
        }
    }
    keep
}

fn apply_extracts_and_resolve(
    conn: &mut Connection,
    db_path: &Path,
    canonical_root: &Path,
    extracts: &[FileExtract],
    deleted: &[String],
    incremental_resolve: bool,
    targeted: bool,
    started: Instant,
) -> Result<GraphSyncResult, String> {
    // FAST COLD / FULL PATH: Resolve edges & HITS completely in RAM, then write SQLite ONCE with 0 UPDATEs!
    if !incremental_resolve && deleted.is_empty() {
        let catalog = SymbolCatalog::from_extracts(extracts);
        let per_file_edges: Vec<Vec<EdgeRecord>> = extracts
            .par_iter()
            .map(|ext| {
                let mut local = Vec::new();
                if !ext.raw_refs.is_empty() {
                    resolve_file_refs(&ext.rel_path, &ext.raw_refs, &catalog, &mut local);
                }
                local
            })
            .collect();
        let mut raw_edges: Vec<EdgeRecord> = Vec::with_capacity(
            per_file_edges.iter().map(Vec::len).sum::<usize>() + 64,
        );
        let mut persistable_refs_by_file: Vec<Vec<&RawRefRecord>> =
            Vec::with_capacity(extracts.len());
        for (ext, local) in extracts.iter().zip(per_file_edges.into_iter()) {
            persistable_refs_by_file.push(collect_persistable_raw_refs(
                &ext.rel_path,
                &ext.raw_refs,
                &local,
            ));
            raw_edges.extend(local);
        }
        raw_edges.extend(compute_go_structural_implements(&catalog));

        let mut seen_edge: HashSet<(String, String, String, String, u32)> =
            HashSet::with_capacity(raw_edges.len());
        let mut deduped_edges: Vec<EdgeRecord> = Vec::with_capacity(raw_edges.len());
        for e in raw_edges {
            let line_key = if e.target_file == super::contracts::CONTRACT_TARGET_FILE {
                e.line
            } else {
                0
            };
            let key = (
                e.source_id.clone(),
                e.target_id.clone(),
                e.kind.clone(),
                e.target_symbol.clone(),
                line_key,
            );
            if seen_edge.insert(key) {
                deduped_edges.push(e);
            }
        }
        let (hits_map, hits_iterations) = compute_hits_in_memory(extracts, &deduped_edges);
        let mut cold_edges_by_file: HashMap<&str, Vec<(u32, &str)>> = HashMap::new();
        for e in &deduped_edges {
            if !e.target_symbol.is_empty() {
                cold_edges_by_file
                    .entry(e.source_file.as_str())
                    .or_default()
                    .push((e.line, e.target_symbol.as_str()));
            }
        }
        for list in cold_edges_by_file.values_mut() {
            list.sort_unstable_by_key(|(line, _)| *line);
        }

        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("begin cold graph tx: {e}"))?;
        let bulk_rebuild = extracts.len() > 200;
        if bulk_rebuild {
            let _ = tx.execute_batch(
                "DROP INDEX IF EXISTS idx_files_pkg;
                 DROP INDEX IF EXISTS idx_nodes_file;
                 DROP INDEX IF EXISTS idx_nodes_name;
                 DROP INDEX IF EXISTS idx_edges_src_file;
                 DROP INDEX IF EXISTS idx_edges_tgt_file;
                 DROP INDEX IF EXISTS idx_edges_tgt_id;
                 DROP INDEX IF EXISTS idx_raw_refs_file;
                 DROP INDEX IF EXISTS idx_raw_refs_target;
                 DROP INDEX IF EXISTS idx_raw_refs_hint;",
            );
        }
        let _ = tx.execute_batch("DELETE FROM files; DELETE FROM nodes; DELETE FROM raw_refs; DELETE FROM edges; DELETE FROM nodes_fts; DELETE FROM node_vectors;");

        let mut partial_files = 0usize;
        let mut total_nodes = 0usize;
        {
            let mut ins_file = tx
                .prepare(
                    "INSERT INTO files (path, mtime_ns, byte_len, content_hash, role, parse_state, package_key)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(|e| format!("ins_file: {e}"))?;
            let mut ins_node = tx
                .prepare(
                    "INSERT OR REPLACE INTO nodes (id, file_path, kind, name, qualified_name, receiver_type, signature, is_exported, start_line, end_line, start_column, end_column, authority, hub)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                )
                .map_err(|e| format!("ins_node: {e}"))?;
            let mut ins_fts = tx
                .prepare(
                    "INSERT INTO nodes_fts (node_id, file_path, name, qualified_name, signature, tokens)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|e| format!("ins_fts: {e}"))?;
            let mut ins_ref = tx
                .prepare(
                    "INSERT INTO raw_refs (source_file, source_id, ref_kind, target_name, target_hint, alias, line, col)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .map_err(|e| format!("ins_ref: {e}"))?;

            for (ext, persistable_refs) in extracts.iter().zip(persistable_refs_by_file.iter()) {
                if ext.parse_state == "partial" {
                    partial_files += 1;
                }
                ins_file
                    .execute(params![
                        ext.rel_path,
                        ext.mtime_ns,
                        ext.byte_len,
                        ext.content_hash,
                        ext.role,
                        ext.parse_state,
                        ext.package_key,
                    ])
                    .map_err(|e| format!("insert file {}: {e}", ext.rel_path))?;
                let mut seen_node_ids: HashSet<&str> = HashSet::with_capacity(ext.nodes.len());
                for n in &ext.nodes {
                    if !seen_node_ids.insert(n.id.as_str()) {
                        continue;
                    }
                    total_nodes += 1;
                    let (a, h) = hits_map.get(&n.id).copied().unwrap_or((0.0, 0.0));
                    ins_node
                        .execute(params![
                            n.id,
                            n.file_path,
                            n.kind,
                            n.name,
                            n.qualified_name,
                            n.receiver_type,
                            n.signature,
                            i64::from(n.is_exported),
                            i64::from(n.start_line),
                            i64::from(n.end_line),
                            i64::from(n.start_column),
                            i64::from(n.end_column),
                            a,
                            h,
                        ])
                        .map_err(|e| format!("insert node {}: {e}", n.id))?;
                    if n.kind != "file" {
                        let callees: Vec<&str> = if matches!(n.kind.as_str(), "function" | "method") {
                            cold_edges_by_file
                                .get(n.file_path.as_str())
                                .map(|list| {
                                    crate::index::graph_wave3a::collect_callee_symbols_in_range(
                                        list,
                                        n.start_line,
                                        n.end_line,
                                        &n.name,
                                    )
                                })
                                .unwrap_or_default()
                        } else {
                            Vec::new()
                        };
                        let toks = crate::index::graph_wave3a::build_node_fts_tokens_with_callees(
                            &n.file_path,
                            &n.name,
                            &n.qualified_name,
                            &n.signature,
                            &callees,
                        );
                        let _ = ins_fts.execute(params![
                            n.id,
                            n.file_path,
                            n.name,
                            n.qualified_name,
                            n.signature,
                            toks,
                        ]);
                    }
                }
                for r in persistable_refs {
                    ins_ref
                        .execute(params![
                            r.source_file,
                            r.source_id,
                            r.ref_kind,
                            r.target_name,
                            r.target_hint,
                            r.alias,
                            i64::from(r.line),
                            i64::from(r.col),
                        ])
                        .map_err(|e| format!("insert ref: {e}"))?;
                }
            }
        }
        let total_edges = deduped_edges.len();
        {
            let mut ins_edge = tx
                .prepare(
                    "INSERT INTO edges (source_id, target_id, source_file, target_file, kind, line, col, confidence, target_symbol)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                )
                .map_err(|e| format!("ins_edge: {e}"))?;
            for e in deduped_edges {
                ins_edge
                    .execute(params![
                        e.source_id,
                        e.target_id,
                        e.source_file,
                        e.target_file,
                        e.kind,
                        i64::from(e.line),
                        i64::from(e.col),
                        e.confidence,
                        e.target_symbol,
                    ])
                    .map_err(|err| format!("insert edge: {err}"))?;
            }
        }
        if bulk_rebuild {
            let _ = tx.execute_batch(
                "CREATE INDEX IF NOT EXISTS idx_files_pkg ON files(package_key);
                 CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_path);
                 CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
                 CREATE INDEX IF NOT EXISTS idx_edges_src_file ON edges(source_file, kind);
                 CREATE INDEX IF NOT EXISTS idx_edges_tgt_file ON edges(target_file, kind);
                 CREATE INDEX IF NOT EXISTS idx_edges_tgt_id ON edges(target_id, kind);
                 CREATE INDEX IF NOT EXISTS idx_raw_refs_file ON raw_refs(source_file);
                 CREATE INDEX IF NOT EXISTS idx_raw_refs_target ON raw_refs(target_name) WHERE ref_kind NOT IN ('import', 'type_import', 'reexport', 'type_reexport');
                 CREATE INDEX IF NOT EXISTS idx_raw_refs_hint ON raw_refs(target_hint) WHERE ref_kind IN ('import', 'type_import', 'reexport', 'type_reexport');",
            );
        }
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        let _ = tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('root', ?1)",
            params![canonical_root.to_string_lossy().as_ref()],
        );
        let _ = tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync_epoch_ms', ?1)",
            params![now_ms.to_string()],
        );
        let _ = tx.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES ('nodes_fts_complete', ?1)",
            params![crate::index::graph_wave3a::NODES_FTS_VERSION],
        );
        tx.commit().map_err(|e| format!("commit cold graph tx: {e}"))?;
        // Never run VACUUM or TRUNCATE checkpoints while concurrent readers may be active in-process.
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
        return Ok(GraphSyncResult {
            ok: true,
            status: "ok",
            partial: false,
            reason: None,
            capped: false,
            seeded_from_worktree: false,
            db_path: db_path.to_string_lossy().into_owned(),
            total_files: extracts.len(),
            files_parsed: extracts.len(),
            files_deleted: 0,
            partial_files,
            nodes: total_nodes,
            edges: total_edges,
            elapsed_ms: started.elapsed().as_millis() as u64,
            hits_iterations,
            targeted: false,
        });
    }

    // INCREMENTAL / TARGETED PATH (<=50ms on 8,005-file repos!)
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("begin graph tx: {e}"))?;

    let mut touched_files: HashSet<String> = HashSet::new();
    let mut new_syms: HashSet<String> = HashSet::new();
    let mut old_syms: HashSet<String> = HashSet::new();
    let mut new_node_ids: HashSet<String> = HashSet::new();
    let mut old_node_ids: HashSet<String> = HashSet::new();
    let mut new_go_sigs: HashSet<(String, String, String)> = HashSet::new();
    let mut old_go_sigs: HashSet<(String, String, String)> = HashSet::new();

    for p in deleted {
        touched_files.insert(p.clone());
    }
    for ext in extracts {
        touched_files.insert(ext.rel_path.clone());
        for n in &ext.nodes {
            new_syms.insert(n.name.clone());
            new_node_ids.insert(n.id.clone());
            if ext.rel_path.ends_with(".go") && matches!(n.kind.as_str(), "interface" | "method" | "struct") {
                new_go_sigs.insert((n.kind.clone(), n.name.clone(), n.signature.clone()));
            }
        }
    }

    let mut prior_incoming_sources: HashSet<String> = HashSet::new();
    if incremental_resolve {
        let mut sym_stmt = tx
            .prepare("SELECT id, kind, name, signature FROM nodes WHERE file_path = ?1")
            .map_err(|e| format!("prepare old syms: {e}"))?;
        let mut incoming_stmt = tx
            .prepare("SELECT DISTINCT source_file FROM edges WHERE target_file = ?1")
            .map_err(|e| format!("prepare prior incoming edges: {e}"))?;
        for f in &touched_files {
            if let Ok(rows) = sym_stmt.query_map(params![f], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            }) {
                for (id, kind, name, sig) in rows.flatten() {
                    old_node_ids.insert(id);
                    old_syms.insert(name.clone());
                    if f.ends_with(".go") && matches!(kind.as_str(), "interface" | "method" | "struct") {
                        old_go_sigs.insert((kind, name, sig));
                    }
                }
            }
            if let Ok(rows) = incoming_stmt.query_map(params![f], |r| r.get::<_, String>(0)) {
                for sf in rows.flatten() {
                    if !touched_files.contains(&sf) {
                        prior_incoming_sources.insert(sf);
                    }
                }
            }
        }
    }

    let changed_syms: HashSet<String> = old_syms
        .symmetric_difference(&new_syms)
        .filter(|s| !matches!(s.as_str(), "main" | "init" | "new") && !s.starts_with("Test"))
        .cloned()
        .collect();
    let node_ids_changed = incremental_resolve && old_node_ids != new_node_ids;
    let go_iface_changed = old_go_sigs != new_go_sigs;

    {
        let mut del_file = tx
            .prepare("DELETE FROM files WHERE path = ?1")
            .map_err(|e| format!("del_file: {e}"))?;
        let mut del_nodes = tx
            .prepare("DELETE FROM nodes WHERE file_path = ?1")
            .map_err(|e| format!("del_nodes: {e}"))?;
        let mut del_refs = tx
            .prepare("DELETE FROM raw_refs WHERE source_file = ?1")
            .map_err(|e| format!("del_refs: {e}"))?;
        let mut del_edges_src = tx
            .prepare("DELETE FROM edges WHERE source_file = ?1")
            .map_err(|e| format!("del_edges_src: {e}"))?;
        let mut del_edges_tgt = tx
            .prepare("DELETE FROM edges WHERE target_file = ?1")
            .map_err(|e| format!("del_edges_tgt: {e}"))?;
        let mut del_fts = tx
            .prepare("DELETE FROM nodes_fts WHERE file_path = ?1")
            .ok();
        let mut del_vecs = tx
            .prepare("DELETE FROM node_vectors WHERE node_id LIKE ?1")
            .ok();
        for f in &touched_files {
            let _ = del_file.execute(params![f]);
            let _ = del_nodes.execute(params![f]);
            let _ = del_refs.execute(params![f]);
            let _ = del_edges_src.execute(params![f]);
            if let Some(ref mut s) = del_fts {
                let _ = s.execute(params![f]);
            }
            if let Some(ref mut s) = del_vecs {
                let _ = s.execute(params![format!("{f}::%")]);
            }
            if !changed_syms.is_empty() || node_ids_changed || deleted.contains(f) {
                let _ = del_edges_tgt.execute(params![f]);
            }
        }
    }

    {
        let mut ins_file = tx
            .prepare(
                "INSERT OR REPLACE INTO files (path, mtime_ns, byte_len, content_hash, role, parse_state, package_key)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )
            .map_err(|e| format!("ins_file: {e}"))?;
        let mut ins_node = tx
            .prepare(
                "INSERT OR REPLACE INTO nodes (id, file_path, kind, name, qualified_name, receiver_type, signature, is_exported, start_line, end_line, start_column, end_column, authority, hub)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                   COALESCE((SELECT authority FROM nodes WHERE id = ?1), 0.0),
                   COALESCE((SELECT hub FROM nodes WHERE id = ?1), 0.0))",
            )
            .map_err(|e| format!("ins_node: {e}"))?;
        for ext in extracts {
            ins_file
                .execute(params![
                    ext.rel_path,
                    ext.mtime_ns,
                    ext.byte_len,
                    ext.content_hash,
                    ext.role,
                    ext.parse_state,
                    ext.package_key,
                ])
                .map_err(|e| format!("insert file {}: {e}", ext.rel_path))?;
            for n in &ext.nodes {
                ins_node
                    .execute(params![
                        n.id,
                        n.file_path,
                        n.kind,
                        n.name,
                        n.qualified_name,
                        n.receiver_type,
                        n.signature,
                        i64::from(n.is_exported),
                        i64::from(n.start_line),
                        i64::from(n.end_line),
                        i64::from(n.start_column),
                        i64::from(n.end_column),
                    ])
                    .map_err(|e| format!("insert node {}: {e}", n.id))?;
            }
        }
    }

    let mut files_to_resolve: HashSet<String> = HashSet::new();
    for ext in extracts {
        files_to_resolve.insert(ext.rel_path.clone());
    }
    if !changed_syms.is_empty() || node_ids_changed || !deleted.is_empty() {
        // Preserve ALL previously linked callers (including barrel-mediated callers like
        // `App.tsx -> panels/index.ts -> MembersPanel.tsx`) whose incoming edges were deleted
        // or whose `target_id` shifted line numbers on edit!
        for sf in &prior_incoming_sources {
            files_to_resolve.insert(sf.clone());
        }
        {
            let mut by_hint = tx
                .prepare("SELECT DISTINCT source_file FROM raw_refs WHERE target_hint = ?1 LIMIT 128")
                .map_err(|e| format!("by_hint: {e}"))?;
            let mut barrel_reexporters = tx
                .prepare("SELECT DISTINCT source_file FROM raw_refs WHERE target_hint = ?1 AND ref_kind IN ('reexport', 'type_reexport') LIMIT 64")
                .map_err(|e| format!("barrel_reexporters: {e}"))?;
            let mut barrel_frontier: Vec<String> = touched_files.iter().cloned().collect();
            let mut visited_barrels: HashSet<String> = touched_files.clone();
            for _hop in 0..2 {
                let mut next_barrels: Vec<String> = Vec::new();
                for f in &barrel_frontier {
                    if let Ok(rows) = barrel_reexporters.query_map(params![f], |r| r.get::<_, String>(0)) {
                        for bf in rows.flatten() {
                            files_to_resolve.insert(bf.clone());
                            if visited_barrels.insert(bf.clone()) {
                                next_barrels.push(bf);
                            }
                        }
                    }
                }
                if next_barrels.is_empty() {
                    break;
                }
                barrel_frontier = next_barrels;
            }
            for f in &visited_barrels {
                if let Ok(rows) = by_hint.query_map(params![f], |r| r.get::<_, String>(0)) {
                    for sf in rows.flatten() {
                        files_to_resolve.insert(sf);
                    }
                }
                if f.ends_with(".go") {
                    let dir = f.rsplit_once('/').map_or("", |(d, _)| d);
                    let godir = format!("godir:{dir}");
                    if let Ok(rows) = by_hint.query_map(params![godir], |r| r.get::<_, String>(0)) {
                        for sf in rows.flatten() {
                            files_to_resolve.insert(sf);
                        }
                    }
                }
            }
        }
        {
            let mut by_target = tx
                .prepare("SELECT DISTINCT source_file FROM raw_refs WHERE target_name = ?1 LIMIT 64")
                .map_err(|e| format!("by_target: {e}"))?;
            for sym in changed_syms.iter().take(64) {
                if let Ok(rows) = by_target.query_map(params![sym], |r| r.get::<_, String>(0)) {
                    for sf in rows.flatten() {
                        files_to_resolve.insert(sf);
                    }
                }
            }
        }
    }

    let extract_by_path: HashMap<&str, &FileExtract> = extracts
        .iter()
        .map(|ext| (ext.rel_path.as_str(), ext))
        .collect();
    {
        let mut del_edges_all = tx
            .prepare("DELETE FROM edges WHERE source_file = ?1")
            .map_err(|e| format!("del_edges affected all: {e}"))?;
        let mut del_edges_cross = tx
            .prepare("DELETE FROM edges WHERE source_file = ?1 AND target_file != ?1")
            .map_err(|e| format!("del_edges affected cross: {e}"))?;
        for sf in &files_to_resolve {
            if extract_by_path.contains_key(sf.as_str()) {
                let _ = del_edges_all.execute(params![sf]);
            } else {
                // Unmodified affected files keep their intra-file edges intact; only
                // cross-file edges are recomputed from persisted cross-file raw_refs.
                let _ = del_edges_cross.execute(params![sf]);
            }
        }
    }

    let mut refs_by_file: HashMap<String, Vec<RawRefRecord>> = HashMap::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT source_file, source_id, ref_kind, target_name, target_hint, alias, line, col
                 FROM raw_refs WHERE source_file = ?1",
            )
            .map_err(|e| format!("load inc raw_refs: {e}"))?;
        for sf in &files_to_resolve {
            if let Some(ext) = extract_by_path.get(sf.as_str()) {
                if !ext.raw_refs.is_empty() {
                    refs_by_file.insert(sf.clone(), ext.raw_refs.clone());
                }
                continue;
            }
            let mut list = Vec::new();
            if let Ok(rows) = stmt.query_map(params![sf], |r| {
                Ok(RawRefRecord {
                    source_file: r.get(0)?,
                    source_id: r.get(1)?,
                    ref_kind: r.get(2)?,
                    target_name: r.get(3)?,
                    target_hint: r.get(4)?,
                    alias: r.get(5)?,
                    line: r.get::<_, i64>(6)? as u32,
                    col: r.get::<_, i64>(7)? as u32,
                })
            }) {
                for row in rows.flatten() {
                    list.push(row);
                }
            }
            if !list.is_empty() {
                refs_by_file.insert(sf.clone(), list);
            }
        }
    }

    let catalog = if targeted && !go_iface_changed {
        SymbolCatalog::load_scoped(&tx, &files_to_resolve, &refs_by_file)?
    } else {
        SymbolCatalog::load(&tx)?
    };

    let pairs: Vec<(String, Vec<RawRefRecord>)> = refs_by_file.into_iter().collect();
    let resolved_pairs: Vec<(String, Vec<EdgeRecord>)> = pairs
        .par_iter()
        .map(|(sf, refs)| {
            let mut local = Vec::new();
            resolve_file_refs(sf, refs, &catalog, &mut local);
            if !extract_by_path.contains_key(sf.as_str()) {
                local.retain(|e| e.target_file != *sf);
            }
            (sf.clone(), local)
        })
        .collect();

    {
        let mut ins_ref = tx
            .prepare(
                "INSERT INTO raw_refs (source_file, source_id, ref_kind, target_name, target_hint, alias, line, col)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(|e| format!("ins_ref inc: {e}"))?;
        let mut ins_fts = tx
            .prepare(
                "INSERT INTO nodes_fts (node_id, file_path, name, qualified_name, signature, tokens)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .ok();
        let edges_by_sf: HashMap<&str, &[EdgeRecord]> = resolved_pairs
            .iter()
            .map(|(sf, edges)| (sf.as_str(), edges.as_slice()))
            .collect();
        for ext in extracts {
            let file_edges = edges_by_sf.get(ext.rel_path.as_str()).copied().unwrap_or(&[]);
            if let Some(ref mut s) = ins_fts {
                let mut sorted_file_edges: Vec<(u32, &str)> = file_edges
                    .iter()
                    .filter(|e| !e.target_symbol.is_empty())
                    .map(|e| (e.line, e.target_symbol.as_str()))
                    .collect();
                sorted_file_edges.sort_unstable_by_key(|(line, _)| *line);
                let mut seen_fts_ids: HashSet<&str> = HashSet::with_capacity(ext.nodes.len());
                for n in &ext.nodes {
                    if n.kind != "file" {
                        if !seen_fts_ids.insert(n.id.as_str()) {
                            continue;
                        }
                        let callees: Vec<&str> = if matches!(n.kind.as_str(), "function" | "method") {
                            crate::index::graph_wave3a::collect_callee_symbols_in_range(
                                &sorted_file_edges,
                                n.start_line,
                                n.end_line,
                                &n.name,
                            )
                        } else {
                            Vec::new()
                        };
                        let toks = crate::index::graph_wave3a::build_node_fts_tokens_with_callees(
                            &n.file_path,
                            &n.name,
                            &n.qualified_name,
                            &n.signature,
                            &callees,
                        );
                        let _ = s.execute(params![
                            n.id,
                            n.file_path,
                            n.name,
                            n.qualified_name,
                            n.signature,
                            toks,
                        ]);
                    }
                }
            }
            for r in collect_persistable_raw_refs(&ext.rel_path, &ext.raw_refs, file_edges) {
                ins_ref
                    .execute(params![
                        r.source_file,
                        r.source_id,
                        r.ref_kind,
                        r.target_name,
                        r.target_hint,
                        r.alias,
                        i64::from(r.line),
                        i64::from(r.col),
                    ])
                    .map_err(|e| format!("insert inc ref: {e}"))?;
            }
        }
    }

    let mut new_edges: Vec<EdgeRecord> = resolved_pairs
        .into_iter()
        .flat_map(|(_, edges)| edges)
        .collect();
    if go_iface_changed {
        let _ = tx.execute(
            "DELETE FROM edges WHERE kind = 'implements' AND source_file LIKE '%.go'",
            [],
        );
        new_edges.extend(compute_go_structural_implements(&catalog));
    }

    let mut seen_edge: HashSet<(String, String, String, String, u32)> =
        HashSet::with_capacity(new_edges.len());
    {
        let mut ins_edge = tx
            .prepare(
                "INSERT INTO edges (source_id, target_id, source_file, target_file, kind, line, col, confidence, target_symbol)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .map_err(|e| format!("ins_edge: {e}"))?;
        for e in new_edges {
            let line_key = if e.target_file == super::contracts::CONTRACT_TARGET_FILE {
                e.line
            } else {
                0
            };
            let key = (
                e.source_id.clone(),
                e.target_id.clone(),
                e.kind.clone(),
                e.target_symbol.clone(),
                line_key,
            );
            if !seen_edge.insert(key) {
                continue;
            }
            ins_edge
                .execute(params![
                    e.source_id,
                    e.target_id,
                    e.source_file,
                    e.target_file,
                    e.kind,
                    i64::from(e.line),
                    i64::from(e.col),
                    e.confidence,
                    e.target_symbol,
                ])
                .map_err(|err| format!("insert edge: {err}"))?;
        }
    }

    let total_files = catalog.all_files.len();
    let hits_iterations = if targeted {
        0
    } else {
        compute_and_store_hits(&tx)?
    };

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let _ = tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('root', ?1)",
        params![canonical_root.to_string_lossy().as_ref()],
    );
    let _ = tx.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync_epoch_ms', ?1)",
        params![now_ms.to_string()],
    );

    let partial_files: usize = tx
        .query_row(
            "SELECT COUNT(*) FROM files WHERE parse_state = 'partial'",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0) as usize;
    let total_nodes: usize = tx
        .query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;
    let total_edges: usize = tx
        .query_row("SELECT COUNT(*) FROM edges", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;

    tx.commit().map_err(|e| format!("commit graph tx: {e}"))?;

    Ok(GraphSyncResult {
        ok: true,
        status: "ok",
        partial: false,
        reason: None,
        capped: false,
        seeded_from_worktree: false,
        db_path: db_path.to_string_lossy().into_owned(),
        total_files,
        files_parsed: extracts.len(),
        files_deleted: deleted.len(),
        partial_files,
        nodes: total_nodes,
        edges: total_edges,
        elapsed_ms: started.elapsed().as_millis() as u64,
        hits_iterations,
        targeted,
    })
}

// ---------------------------------------------------------------------------
// Query Engine (`refs`, `bridge`, `connected`, `sibling_cowiring`, `hits_scores`)
// ---------------------------------------------------------------------------

fn parse_target_spec(raw: &str, canonical_root: &Path) -> (String, Option<String>) {
    let trimmed = raw.trim();
    let is_valid_sym = |s: &str| -> bool {
        !s.is_empty()
            && s.chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$' || c == '(')
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '.' | ':' | '*' | '(' | ')'))
    };
    let looks_like_file = |f: &str| -> bool {
        !f.is_empty() && (f.contains('.') || f.contains('/') || f.contains('\\') || canonical_root.join(f).is_file())
    };
    let mut parsed: Option<(&str, Option<String>)> = None;
    if let Some((f, s)) = trimmed.split_once("::") {
        let f = f.trim();
        let s = s.trim();
        // Only split on `::` if `f` itself doesn't contain a single `:` file-symbol boundary (e.g. `src/delta.rs:State::SubmoduleShort`).
        let single_colon_before = f
            .char_indices()
            .find(|(idx, ch)| *ch == ':' && !(*idx == 1 && f.as_bytes()[0].is_ascii_alphabetic()))
            .map(|(idx, _)| idx);
        if single_colon_before.is_none() && looks_like_file(f) {
            parsed = Some((f, (!s.is_empty()).then(|| s.to_string())));
        }
    }
    if parsed.is_none() {
        for (idx, ch) in trimmed.char_indices() {
            if ch != ':' {
                continue;
            }
            if idx == 1 && trimmed.as_bytes()[0].is_ascii_alphabetic() {
                continue;
            }
            let f = trimmed[..idx].trim();
            let rest = trimmed[idx + 1..].trim();
            let s = rest.strip_prefix(':').unwrap_or(rest).trim();
            if looks_like_file(f) && is_valid_sym(s) {
                parsed = Some((f, Some(s.to_string())));
                break;
            }
        }
    }
    let (file_part, sym) = parsed.unwrap_or((trimmed, None));

    let rel = if Path::new(file_part).is_absolute() {
        let p = Path::new(file_part);
        let canon = p.canonicalize().unwrap_or_else(|_| normalize_path(p));
        rel_posix(&canon, canonical_root)
    } else {
        file_part
            .trim_start_matches("./")
            .replace('\\', "/")
    };
    (rel, sym)
}

pub(crate) fn read_line_preview(canonical_root: &Path, rel_path: &str, line: u32) -> String {
    if line == 0 {
        return String::new();
    }
    let abs = canonical_root.join(rel_path);
    let Ok(content) = fs::read_to_string(abs) else {
        return String::new();
    };
    content
        .lines()
        .nth((line - 1) as usize)
        .map(|l| {
            let t = l.trim();
            if t.len() > 120 {
                let mut end = 117;
                while !t.is_char_boundary(end) && end > 0 {
                    end -= 1;
                }
                format!("{}...", &t[..end])
            } else {
                t.to_string()
            }
        })
        .unwrap_or_default()
}

pub(crate) fn node_display_symbol(node_id: &str) -> Option<String> {
    let rest = node_id.split_once("::")?.1;
    if rest == "<file>" {
        return None;
    }
    let name = rest.rsplit_once('@').map_or(rest, |(n, _)| n);
    (!name.is_empty()).then(|| name.to_string())
}

fn role_priority(role: &str) -> u8 {
    match role {
        "prod" => 0,
        "doc" => 1,
        "test" => 2,
        "mock" => 3,
        "generated" => 4,
        _ => 5,
    }
}

/// Resolve a `:Symbol` endpoint in `file_path`, chasing verified barrel `reexports` edges
/// strictly bound to each clause's exact `target_file` & `target_symbol`!
fn resolve_symbol_endpoint(
    conn: &Connection,
    file_path: &str,
    symbol: &str,
    depth: usize,
    visited: &mut HashSet<(String, String)>,
) -> Option<(String, String, u32)> {
    if depth > MAX_BARREL_HOPS || !visited.insert((file_path.to_string(), symbol.to_string())) {
        return None;
    }
    // 1. Direct declaration in `file_path`
    if let Ok((id, line)) = conn.query_row(
        "SELECT id, start_line FROM nodes WHERE file_path = ?1 AND (name = ?2 OR qualified_name = ?2) LIMIT 1",
        params![file_path, symbol],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u32)),
    ) {
        return Some((file_path.to_string(), id, line));
    }

    // 2. Named re-export clause (`export { orig as exported } from "./target"`)
    let mut stmt = conn
        .prepare(
            "SELECT target_file, target_symbol FROM edges
             WHERE source_file = ?1 AND kind = 'reexports'",
        )
        .ok()?;
    let rows: Vec<(String, String)> = stmt
        .query_map(params![file_path], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .ok()?
        .flatten()
        .collect();

    // First check explicit named re-export clauses matching `symbol`
    let mut saw_named_match = false;
    for (tf, sym_tag) in &rows {
        if sym_tag.starts_with("*:") {
            continue;
        }
        let (exported, orig) = sym_tag
            .split_once(':')
            .map_or((sym_tag.as_str(), sym_tag.as_str()), |(e, o)| (e, o));
        if exported == symbol {
            saw_named_match = true;
            if let Some(hit) = resolve_symbol_endpoint(conn, tf, orig, depth + 1, visited) {
                return Some(hit);
            }
        }
    }
    // If an explicit named re-export clause existed for `symbol` (e.g. `export { Bar as WrongAlias } from "./empty.ts"`)
    // and failed to resolve inside its bound target module, NEVER leak into an unrelated `export *`!
    if saw_named_match {
        return None;
    }

    // Second check `export * from "./target"`
    for (tf, sym_tag) in &rows {
        if sym_tag == "*:*" {
            if let Some(hit) = resolve_symbol_endpoint(conn, tf, symbol, depth + 1, visited) {
                return Some(hit);
            }
        } else if let Some(ns_alias) = sym_tag.strip_prefix("*:") {
            if ns_alias == symbol {
                return Some((tf.clone(), file_node_id(tf), 1));
            }
        }
    }

    None
}

#[cfg(test)]
pub(crate) fn query_graph(
    root: &Path,
    args: &Value,
    context: Option<&OperationContext>,
) -> Result<Value, String> {
    query_graph_with_resolver(root, None, args, context)
}

pub(crate) fn query_graph_with_resolver(
    root: &Path,
    resolver: Option<&ModuleResolver>,
    args: &Value,
    context: Option<&OperationContext>,
) -> Result<Value, String> {
    if let Some(ctx) = context {
        ctx.check().map_err(|e| e.to_string())?;
    }
    let canonical_root = root
        .canonicalize()
        .unwrap_or_else(|_| normalize_path(root));
    let db_path = graph_db_path(&canonical_root);
    let op = args
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing required 'op' parameter".to_string())?;
    let Some(conn) = open_graph_reader(&db_path)? else {
        if op == "did_you_mean" {
            return crate::index::graph_wave3a::query_did_you_mean_cold(&canonical_root, args, context);
        }
        return Ok(json!({ "ready": false, "dbPath": db_path.to_string_lossy() }));
    };
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(15)
        .clamp(1, 200) as usize;

    match op {
        "refs" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing required 'target' parameter".to_string())?;
            let exclude_self = args
                .get("excludeSelf")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let one_per_file = args
                .get("onePerFile")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let runtime_only = args
                .get("runtimeOnly")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let include_type_family = args
                .get("includeTypeFamily")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            query_refs(
                &conn,
                &canonical_root,
                target,
                limit,
                exclude_self,
                one_per_file,
                runtime_only,
                include_type_family,
            )
        }
        "bridge" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing required 'target' parameter".to_string())?;
            let bridge_to = args
                .get("bridgeTo")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing required 'bridgeTo' parameter".to_string())?;
            let max_paths = args
                .get("maxPaths")
                .and_then(Value::as_u64)
                .unwrap_or(3)
                .clamp(1, 10) as usize;
            let max_depth = args
                .get("maxDepth")
                .and_then(Value::as_u64)
                .unwrap_or(6)
                .clamp(1, 12) as usize;
            query_bridge(&conn, &canonical_root, target, bridge_to, max_paths, max_depth)
        }
        "reach" => query_reach(&conn, &canonical_root, resolver, args),
        "connected" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing required 'target' parameter".to_string())?;
            query_connected(&conn, &canonical_root, target, limit)
        }
        "sibling_cowiring" => {
            let target = args
                .get("target")
                .and_then(Value::as_str)
                .ok_or_else(|| "missing required 'target' parameter".to_string())?;
            query_sibling_cowiring(&conn, &canonical_root, target, limit)
        }
        "hits_scores" => {
            let paths: Vec<String> = args
                .get("paths")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(|p| {
                            if Path::new(p).is_absolute() {
                                rel_posix(Path::new(p), &canonical_root)
                            } else {
                                p.trim_start_matches("./").replace('\\', "/")
                            }
                        })
                        .collect()
                })
                .unwrap_or_default();
            query_hits_scores(&conn, &paths)
        }
        "seam_audit" => query_seam_audit(&conn, &canonical_root, resolver, args),
        "affected_tests" => query_affected_tests(&conn, &canonical_root, resolver, args),
        "dir_topology" => crate::index::graph_wave3a::query_dir_topology(&conn, &canonical_root, args),
        "subgraph_fusion" => crate::index::graph_wave3a::query_subgraph_fusion(&conn, &canonical_root, resolver, args),
        "concept_cluster" => crate::index::graph_wave3a::query_concept_cluster(&conn, &db_path, &canonical_root, args, context),
        "file_neighbors" => crate::index::graph_wave3a::query_file_neighbors(&conn, &canonical_root, args),
        "did_you_mean" => crate::index::graph_wave3a::query_did_you_mean(&conn, &canonical_root, args),
        "did_you_mean_cold" => crate::index::graph_wave3a::query_did_you_mean_cold(&canonical_root, args, context),
        "file_symbol_spans" => crate::index::graph_wave3a::query_file_symbol_spans(&conn, &canonical_root, args),
        "ranked_nodes" => crate::index::graph_wave3a::query_ranked_nodes(&conn, &canonical_root, args),
        "contracts" => super::contracts::query_contracts(&conn, &canonical_root, args, GRAPH_SCHEMA_VERSION),
        other => Err(format!("unknown graphQuery op: {other}")),
    }
}

fn camel_to_snake_lower(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 4);
    let chars: Vec<char> = input.chars().collect();
    for (i, &ch) in chars.iter().enumerate() {
        if ch.is_ascii_uppercase() {
            if i > 0 {
                let prev = chars[i - 1];
                let next_lower = chars.get(i + 1).is_some_and(|c| c.is_ascii_lowercase());
                if prev.is_ascii_lowercase() || prev.is_ascii_digit() || (prev.is_ascii_uppercase() && next_lower) {
                    out.push('_');
                }
            }
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

fn is_type_family_constructor_name(candidate: &str, type_name: &str, snake: &str) -> bool {
    let cl = candidate.to_ascii_lowercase();
    let tl = type_name.to_ascii_lowercase();
    cl == format!("new{tl}")
        || cl == format!("new_{snake}")
        || cl == format!("make{tl}")
        || cl == format!("make_{snake}")
        || cl == format!("create{tl}")
        || cl == format!("create_{snake}")
        || cl == format!("{tl}::new")
        || cl == format!("{tl}.new")
}

fn is_barrel_like_path(rel_path: &str) -> bool {
    let base = rel_path.rsplit('/').next().unwrap_or(rel_path);
    matches!(
        base,
        "index.ts"
            | "index.tsx"
            | "index.js"
            | "index.jsx"
            | "index.mts"
            | "index.mjs"
            | "index.cjs"
            | "mod.rs"
            | "lib.rs"
            | "__init__.py"
    )
}

fn parse_graph_overrides(args: &Value, canonical_root: &Path) -> HashMap<String, Option<String>> {
    let mut out: HashMap<String, Option<String>> = HashMap::new();
    let Some(ov) = args.get("overrides") else {
        return out;
    };
    if let Some(arr) = ov.as_array() {
        for item in arr {
            if let Some(p) = item.get("path").and_then(Value::as_str) {
                let rel = seam_normalize_rel(p, canonical_root);
                if rel.is_empty() {
                    continue;
                }
                match item.get("content") {
                    Some(Value::String(c)) => {
                        out.insert(rel, Some(c.clone()));
                    }
                    Some(Value::Null) => {
                        out.insert(rel, None);
                    }
                    _ => {}
                }
            }
        }
    } else if let Some(obj) = ov.as_object() {
        for (k, v) in obj {
            let rel = seam_normalize_rel(k, canonical_root);
            if rel.is_empty() {
                continue;
            }
            match v {
                Value::String(c) => {
                    out.insert(rel, Some(c.clone()));
                }
                Value::Null => {
                    out.insert(rel, None);
                }
                _ => {}
            }
        }
    }
    out
}

fn extract_override_graph(
    conn: &Connection,
    canonical_root: &Path,
    resolver: Option<&ModuleResolver>,
    raw_overrides: &HashMap<String, Option<String>>,
) -> (HashMap<String, FileExtract>, Vec<EdgeRecord>) {
    let mut override_extracts: HashMap<String, FileExtract> = HashMap::new();
    let mut override_edges: Vec<EdgeRecord> = Vec::new();
    if raw_overrides.is_empty() {
        return (override_extracts, override_edges);
    }
    let local_resolver;
    let res_ref = match resolver {
        Some(r) => r,
        None => {
            local_resolver = ModuleResolver::new(canonical_root);
            &local_resolver
        }
    };
    let js_resolver = res_ref.get(canonical_root);
    let go_mods = GoModMap::scan(canonical_root, &[]);
    for (rel, content_opt) in raw_overrides {
        let Some(content) = content_opt else {
            continue;
        };
        let abs = canonical_root.join(rel);
        if let Some(ext) = extract_bytes_graph(
            &abs,
            rel,
            content.as_bytes(),
            canonical_root,
            0,
            content.len() as i64,
            &js_resolver,
            &go_mods,
        ) {
            override_extracts.insert(rel.clone(), ext);
        }
    }
    if let Ok(mut catalog) = SymbolCatalog::load(conn) {
        catalog.by_file.retain(|f, _| !raw_overrides.contains_key(f));
        catalog.all_files.retain(|f| !raw_overrides.contains_key(f));
        catalog.file_pkg.retain(|f, _| !raw_overrides.contains_key(f));
        catalog.file_role.retain(|f, _| !raw_overrides.contains_key(f));
        catalog.reexports.retain(|f, _| !raw_overrides.contains_key(f));
        for list in catalog.by_name.values_mut() {
            list.retain(|e| !raw_overrides.contains_key(&e.file_path));
        }
        for list in catalog.by_recv_member.values_mut() {
            list.retain(|e| !raw_overrides.contains_key(&e.file_path));
        }
        for list in catalog.go_dir_files.values_mut() {
            list.retain(|f| !raw_overrides.contains_key(f));
        }
        for (rel, ext) in &override_extracts {
            catalog.all_files.insert(rel.clone());
            catalog.file_pkg.insert(rel.clone(), ext.package_key.clone());
            catalog.file_role.insert(rel.clone(), ext.role.to_string());
            if rel.ends_with(".go") && !rel.ends_with("_test.go") {
                let dir = rel.rsplit_once('/').map_or("", |(d, _)| d).to_string();
                let list = catalog.go_dir_files.entry(dir).or_default();
                if !list.contains(rel) {
                    list.push(rel.clone());
                    list.sort();
                }
            }
            for r in &ext.raw_refs {
                if matches!(r.ref_kind.as_str(), "reexport" | "type_reexport") && !r.target_hint.is_empty() {
                    catalog.reexports.entry(rel.clone()).or_default().push((
                        r.alias.clone(),
                        r.target_name.clone(),
                        r.target_hint.clone(),
                    ));
                }
            }
            let mut f_entries = Vec::with_capacity(ext.nodes.len());
            for n in &ext.nodes {
                let entry = SymbolIndexEntry {
                    id: n.id.clone(),
                    file_path: n.file_path.clone(),
                    kind: n.kind.clone(),
                    name: n.name.clone(),
                    receiver_type: n.receiver_type.clone(),
                    signature: n.signature.clone(),
                    is_exported: n.is_exported,
                };
                if let Some(ref recv) = entry.receiver_type {
                    catalog
                        .by_recv_member
                        .entry((recv.clone(), entry.name.clone()))
                        .or_default()
                        .push(entry.clone());
                }
                catalog
                    .by_name
                    .entry(entry.name.clone())
                    .or_default()
                    .push(entry.clone());
                f_entries.push(entry);
            }
            catalog.by_file.insert(rel.clone(), f_entries);
        }
        for ext in override_extracts.values() {
            resolve_file_refs(&ext.rel_path, &ext.raw_refs, &catalog, &mut override_edges);
        }
    }
    (override_extracts, override_edges)
}

fn query_reach(
    conn: &Connection,
    canonical_root: &Path,
    resolver: Option<&ModuleResolver>,
    args: &Value,
) -> Result<Value, String> {
    let raw_from = args
        .get("from")
        .or_else(|| args.get("target"))
        .and_then(Value::as_str)
        .ok_or_else(|| "missing required 'from' parameter".to_string())?;
    let raw_to = args
        .get("to")
        .or_else(|| args.get("bridgeTo"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let runtime_only = args
        .get("runtimeOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let detect_cycles = args
        .get("cycles")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let max_depth = args
        .get("maxDepth")
        .and_then(Value::as_u64)
        .unwrap_or(6)
        .clamp(1, 12) as usize;
    let max_paths = args
        .get("maxPaths")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 20) as usize;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(25)
        .clamp(1, 200) as usize;

    let raw_overrides = parse_graph_overrides(args, canonical_root);
    let (override_extracts, override_edges) = if raw_overrides.is_empty() {
        (HashMap::new(), Vec::new())
    } else {
        extract_override_graph(conn, canonical_root, resolver, &raw_overrides)
    };

    // Load file roles once (evicting overridden/tombstoned rows from SQLite and merging virtual extracts)
    let mut all_files: Vec<String> = Vec::new();
    let mut file_role: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, COALESCE(role, 'prod') FROM files ORDER BY path ASC")
            .map_err(|e| format!("reach files: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for (p, role) in rows.flatten() {
                if raw_overrides.contains_key(&p) {
                    continue;
                }
                if runtime_only && role != "prod" {
                    continue;
                }
                file_role.insert(p.clone(), role);
                all_files.push(p);
            }
        };
    }
    for (rel, ext) in &override_extracts {
        let role = ext.role.to_string();
        if runtime_only && role != "prod" {
            continue;
        }
        file_role.insert(rel.clone(), role);
        all_files.push(rel.clone());
    }
    all_files.sort();
    all_files.dedup();
    let admitted_files: HashSet<String> = all_files.iter().cloned().collect();
    let resolve_endpoint = |raw: &str| -> (String, String, Option<String>, Vec<String>) {
        let trimmed = raw.trim();
        // Check if it matches a directory prefix first (avoid misparsing Windows/path colons)
        let (file_part, sym) = parse_target_spec(trimmed, canonical_root);
        let norm = file_part.trim_matches('/').to_string();
        if admitted_files.contains(&norm) {
            return (norm.clone(), "file".into(), sym, vec![norm]);
        }
        if norm.is_empty() || norm == "." {
            return (".".into(), "directory".into(), None, all_files.clone());
        }
        let prefix = format!("{norm}/");
        let matched: Vec<String> = all_files
            .iter()
            .filter(|f| f.starts_with(&prefix))
            .cloned()
            .collect();
        if !matched.is_empty() {
            return (norm, "directory".into(), None, matched);
        }
        // Also check raw normalized without symbol split (in case directory name had something unusual)
        let raw_norm = if Path::new(trimmed).is_absolute() {
            rel_posix(Path::new(trimmed), canonical_root)
        } else {
            trimmed.trim_start_matches("./").replace('\\', "/")
        };
        let raw_norm = raw_norm.trim_matches('/').to_string();
        if admitted_files.contains(&raw_norm) {
            return (raw_norm.clone(), "file".into(), None, vec![raw_norm]);
        }
        let raw_prefix = format!("{raw_norm}/");
        let matched_raw: Vec<String> = all_files
            .iter()
            .filter(|f| f.starts_with(&raw_prefix))
            .cloned()
            .collect();
        if !matched_raw.is_empty() {
            return (raw_norm, "directory".into(), None, matched_raw);
        }
        (norm, "missing".into(), sym, Vec::new())
    };

    let (from_label, from_kind, from_sym, from_files) = resolve_endpoint(raw_from);
    let to_resolved = raw_to.map(&resolve_endpoint);

    // Build directed file adjacency list respecting `runtimeOnly`
    #[derive(Clone)]
    struct ReachEdge {
        to: String,
        kind: String,
        line: u32,
        symbol: String,
    }
    let mut adj: HashMap<String, Vec<ReachEdge>> = HashMap::new();
    {
        let sql = if runtime_only {
            "SELECT source_file, target_file, kind, MIN(line), target_symbol
             FROM edges
             WHERE source_file != target_file
               AND kind IN ('imports', 'reexports', 'calls', 'value_ref', 'field_access', 'embeds')
             GROUP BY source_file, target_file, kind, target_symbol
             ORDER BY source_file ASC, MIN(line) ASC, target_file ASC"
        } else {
            "SELECT source_file, target_file, kind, MIN(line), target_symbol
             FROM edges
             WHERE source_file != target_file
               AND kind IN ('imports', 'reexports', 'type_import', 'type_reexport', 'calls', 'value_ref', 'type_ref', 'field_access', 'implements', 'embeds')
             GROUP BY source_file, target_file, kind, target_symbol
             ORDER BY source_file ASC, MIN(line) ASC, target_file ASC"
        };
        let mut stmt = conn.prepare(sql).map_err(|e| format!("reach edges: {e}"))?;
        let mut best_pair: HashMap<(String, String), ReachEdge> = HashMap::new();
        let kind_rank = |k: &str| -> u8 {
            match k {
                "calls" => 0,
                "value_ref" => 1,
                "reexports" => 2,
                "imports" => 3,
                "field_access" => 4,
                "embeds" => 5,
                "implements" => 6,
                "type_reexport" => 7,
                "type_import" => 8,
                _ => 9,
            }
        };
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)? as u32,
                r.get::<_, String>(4)?,
            ))
        }) {
            let is_jsts_file = |p: &str| -> bool {
                matches!(
                    p.rsplit_once('.').map(|(_, ext)| ext),
                    Some("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs")
                )
            };
            for (sf, tf, kind, line, sym) in rows.flatten() {
                if raw_overrides.contains_key(&sf) {
                    continue;
                }
                if !admitted_files.contains(&sf) || !admitted_files.contains(&tf) {
                    continue;
                }
                // For JS/TS modules under `runtimeOnly`, runtime module dependencies exist
                // strictly through runtime `imports`/`reexports` (including `require`/`import()`),
                // never through type-erased `field_access`/`value_ref` on `import type` interfaces!
                if runtime_only && is_jsts_file(&sf) && !matches!(kind.as_str(), "imports" | "reexports") {
                    continue;
                }
                let candidate = ReachEdge {
                    to: tf.clone(),
                    kind,
                    line,
                    symbol: sym,
                };
                let key = (sf, tf);
                let replace = best_pair
                    .get(&key)
                    .is_none_or(|prev| kind_rank(&candidate.kind) < kind_rank(&prev.kind));
                if replace {
                    best_pair.insert(key, candidate);
                }
            }
        }
        // Merge counterfactual override edges (zero disk mutation)
        let is_jsts_override = |p: &str| -> bool {
            matches!(
                p.rsplit_once('.').map(|(_, ext)| ext),
                Some("ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs")
            )
        };
        for oe in &override_edges {
            if oe.source_file == oe.target_file {
                continue;
            }
            if !admitted_files.contains(&oe.source_file) || !admitted_files.contains(&oe.target_file) {
                continue;
            }
            let allowed_kind = if runtime_only {
                matches!(
                    oe.kind.as_str(),
                    "imports" | "reexports" | "calls" | "value_ref" | "field_access" | "embeds"
                )
            } else {
                matches!(
                    oe.kind.as_str(),
                    "imports"
                        | "reexports"
                        | "type_import"
                        | "type_reexport"
                        | "calls"
                        | "value_ref"
                        | "type_ref"
                        | "field_access"
                        | "implements"
                        | "embeds"
                )
            };
            if !allowed_kind {
                continue;
            }
            if runtime_only
                && is_jsts_override(&oe.source_file)
                && !matches!(oe.kind.as_str(), "imports" | "reexports")
            {
                continue;
            }
            let candidate = ReachEdge {
                to: oe.target_file.clone(),
                kind: oe.kind.clone(),
                line: oe.line,
                symbol: oe.target_symbol.clone(),
            };
            let key = (oe.source_file.clone(), oe.target_file.clone());
            let replace = best_pair
                .get(&key)
                .is_none_or(|prev| kind_rank(&candidate.kind) < kind_rank(&prev.kind));
            if replace {
                best_pair.insert(key, candidate);
            }
        }
        for ((sf, _), edge) in best_pair {
            adj.entry(sf).or_default().push(edge);
        }
        for edges in adj.values_mut() {
            edges.sort_by(|a, b| a.to.cmp(&b.to).then_with(|| a.line.cmp(&b.line)));
        }
    }

    let from_set: HashSet<String> = from_files.iter().cloned().collect();
    let to_set: Option<HashSet<String>> = to_resolved
        .as_ref()
        .map(|(_, _, _, files)| files.iter().cloned().collect());

    // 1. Reachability / shortest paths
    let mut paths_json: Vec<Value> = Vec::new();
    let mut reachable_files_json: Vec<Value> = Vec::new();
    let total_reachable: usize;

    if let Some(ref goal_set) = to_set {
        // Multi-source BFS finding up to `max_paths` shortest/distinct chains from `from_files` -> `goal_set`
        #[derive(Clone)]
        struct PathState {
            nodes: Vec<(String, Option<u32>, String, Option<String>)>, // (path, line, edgeKind, symbol)
        }
        let mut queue: VecDeque<PathState> = VecDeque::new();
        let mut seen_pair: HashSet<(String, String)> = HashSet::new();
        let mut visit_count: HashMap<String, usize> = HashMap::new();
        for sf in &from_files {
            queue.push_back(PathState {
                nodes: vec![(sf.clone(), None, "start".into(), from_sym.clone())],
            });
        }
        let mut expansions = 0usize;
        while let Some(state) = queue.pop_front() {
            if paths_json.len() >= max_paths || expansions > 50_000 {
                break;
            }
            expansions += 1;
            let depth = state.nodes.len() - 1;
            if depth >= max_depth {
                continue;
            }
            let cur = &state.nodes.last().unwrap().0;
            let Some(edges) = adj.get(cur) else {
                continue;
            };
            for e in edges {
                if state.nodes.iter().any(|(p, _, _, _)| p == &e.to) {
                    continue;
                }
                let mut next_nodes = state.nodes.clone();
                // Attach line to the outgoing node or incoming hop
                let sym_opt = (!e.symbol.is_empty()).then(|| e.symbol.clone());
                next_nodes.push((e.to.clone(), Some(e.line), e.kind.clone(), sym_opt));
                if goal_set.contains(&e.to) {
                    let start_file = next_nodes[0].0.clone();
                    if seen_pair.insert((start_file, e.to.clone())) {
                        let hops = next_nodes.len() - 1;
                        let nodes_v: Vec<Value> = next_nodes
                            .iter()
                            .map(|(p, ln, ek, s)| {
                                let mut obj = json!({ "path": p, "edgeKind": ek });
                                if let Some(l) = ln {
                                    obj["line"] = json!(l);
                                }
                                if let Some(sym) = s {
                                    obj["symbol"] = json!(sym);
                                }
                                obj
                            })
                            .collect();
                        paths_json.push(json!({ "hops": hops, "nodes": nodes_v }));
                        if paths_json.len() >= max_paths {
                            break;
                        }
                    }
                } else if !from_set.contains(&e.to) && depth + 1 < max_depth {
                    let vc = visit_count.entry(e.to.clone()).or_insert(0);
                    if *vc < max_paths {
                        *vc += 1;
                        queue.push_back(PathState { nodes: next_nodes });
                    }
                }
            }
        }
        total_reachable = paths_json.len();
    } else {
        // Forward reachability BFS from `from_files`
        let mut dist: HashMap<String, (usize, String, String, u32)> = HashMap::new();
        let mut queue: VecDeque<(String, usize)> = VecDeque::new();
        for sf in &from_files {
            queue.push_back((sf.clone(), 0));
        }
        while let Some((cur, d)) = queue.pop_front() {
            if d >= max_depth {
                continue;
            }
            if let Some(edges) = adj.get(&cur) {
                for e in edges {
                    if from_set.contains(&e.to) {
                        continue;
                    }
                    if !dist.contains_key(&e.to) {
                        dist.insert(e.to.clone(), (d + 1, cur.clone(), e.kind.clone(), e.line));
                        queue.push_back((e.to.clone(), d + 1));
                    }
                }
            }
        }
        let mut items: Vec<(String, usize, String, String, u32)> = dist
            .into_iter()
            .map(|(p, (h, via, k, l))| (p, h, via, k, l))
            .collect();
        items.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        total_reachable = items.len();
        for (p, hops, via, kind, line) in items.into_iter().take(limit) {
            reachable_files_json.push(json!({
                "path": p,
                "hops": hops,
                "via": via,
                "edgeKind": kind,
                "line": line,
            }));
        }
    }

    // 2. Optional Tarjan SCC cycle detection + barrel cut-point identification
    let mut cycles_json: Vec<Value> = Vec::new();
    if detect_cycles {
        // Iterative Tarjan SCC over `all_files` + `adj`
        let n = all_files.len();
        let idx_of: HashMap<&str, usize> = all_files
            .iter()
            .enumerate()
            .map(|(i, p)| (p.as_str(), i))
            .collect();
        let mut g_adj: Vec<Vec<usize>> = vec![Vec::new(); n];
        for (sf, edges) in &adj {
            if let Some(&u) = idx_of.get(sf.as_str()) {
                for e in edges {
                    if let Some(&v) = idx_of.get(e.to.as_str()) {
                        if u != v {
                            g_adj[u].push(v);
                        }
                    }
                }
            }
        }

        let mut index_counter: usize = 0;
        let mut indices: Vec<Option<usize>> = vec![None; n];
        let mut lowlink: Vec<usize> = vec![0; n];
        let mut on_stack: Vec<bool> = vec![false; n];
        let mut tarjan_stack: Vec<usize> = Vec::new();
        let mut sccs: Vec<Vec<usize>> = Vec::new();

        for start in 0..n {
            if indices[start].is_some() {
                continue;
            }
            let mut call_stack: Vec<(usize, usize)> = vec![(start, 0)];
            indices[start] = Some(index_counter);
            lowlink[start] = index_counter;
            index_counter += 1;
            tarjan_stack.push(start);
            on_stack[start] = true;

            while let Some((v, next_i)) = call_stack.last_mut() {
                let v_node = *v;
                if *next_i < g_adj[v_node].len() {
                    let w = g_adj[v_node][*next_i];
                    *next_i += 1;
                    if indices[w].is_none() {
                        indices[w] = Some(index_counter);
                        lowlink[w] = index_counter;
                        index_counter += 1;
                        tarjan_stack.push(w);
                        on_stack[w] = true;
                        call_stack.push((w, 0));
                    } else if on_stack[w] {
                        lowlink[v_node] = lowlink[v_node].min(indices[w].unwrap());
                    }
                } else {
                    if lowlink[v_node] == indices[v_node].unwrap() {
                        let mut comp = Vec::new();
                        while let Some(w) = tarjan_stack.pop() {
                            on_stack[w] = false;
                            comp.push(w);
                            if w == v_node {
                                break;
                            }
                        }
                        if comp.len() >= 2 {
                            sccs.push(comp);
                        }
                    }
                    call_stack.pop();
                    if let Some((parent, _)) = call_stack.last() {
                        lowlink[*parent] = lowlink[*parent].min(lowlink[v_node]);
                    }
                }
            }
        }

        // Filter SCCs relevant to `from_set` (and prioritize SCCs touching both `from_set` and `to_set`)
        let mut scored_sccs: Vec<(bool, Vec<String>)> = Vec::new();
        for comp in sccs {
            let mut files: Vec<String> = comp.into_iter().map(|i| all_files[i].clone()).collect();
            files.sort();
            let touches_from = files.iter().any(|f| from_set.contains(f));
            if !touches_from {
                continue;
            }
            let touches_to = to_set
                .as_ref()
                .is_some_and(|ts| files.iter().any(|f| ts.contains(f)));
            scored_sccs.push((touches_to, files));
        }
        scored_sccs.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.len().cmp(&b.1.len()))
                .then_with(|| a.1[0].cmp(&b.1[0]))
        });

        for (spans_both, comp_files) in scored_sccs.into_iter().take(limit) {
            let comp_set: HashSet<&str> = comp_files.iter().map(String::as_str).collect();
            let mut in_deg: HashMap<&str, usize> = HashMap::new();
            let mut out_deg: HashMap<&str, usize> = HashMap::new();
            let mut has_reexport: HashSet<&str> = HashSet::new();
            let mut scc_edges_json: Vec<Value> = Vec::new();
            for f in &comp_files {
                if let Some(edges) = adj.get(f) {
                    for e in edges {
                        if comp_set.contains(e.to.as_str()) {
                            *out_deg.entry(f.as_str()).or_insert(0) += 1;
                            *in_deg.entry(e.to.as_str()).or_insert(0) += 1;
                            if e.kind == "reexports" || e.kind == "type_reexport" {
                                has_reexport.insert(f.as_str());
                            }
                            if scc_edges_json.len() < 40 {
                                scc_edges_json.push(json!({
                                    "from": f,
                                    "to": e.to,
                                    "kind": e.kind,
                                    "line": e.line,
                                    "symbol": if e.symbol.is_empty() { Value::Null } else { Value::String(e.symbol.clone()) },
                                }));
                            }
                        }
                    }
                }
            }

            // Pinpoint barrel cut-points (prefer barrel/reexport files, then highest in*out hub)
            let mut cut_candidates: Vec<(&str, bool, usize, usize)> = comp_files
                .iter()
                .map(|f| {
                    let s = f.as_str();
                    let is_barrel = is_barrel_like_path(s) || has_reexport.contains(s);
                    let ind = *in_deg.get(s).unwrap_or(&0);
                    let outd = *out_deg.get(s).unwrap_or(&0);
                    (s, is_barrel, ind, outd)
                })
                .collect();
            cut_candidates.sort_by(|a, b| {
                b.1.cmp(&a.1)
                    .then_with(|| (b.2 * b.3).cmp(&(a.2 * a.3)))
                    .then_with(|| (b.2 + b.3).cmp(&(a.2 + a.3)))
                    .then_with(|| a.0.cmp(b.0))
            });
            let cut_points: Vec<Value> = cut_candidates
                .into_iter()
                .take(3)
                .map(|(path, is_barrel, ind, outd)| {
                    json!({
                        "path": path,
                        "reason": if is_barrel { "barrel_reexport" } else { "high_degree_hub" },
                        "inScc": ind,
                        "outScc": outd,
                    })
                })
                .collect();

            // Find shortest cycle witness starting from a `from_set` node inside the SCC
            let witness_start = comp_files
                .iter()
                .find(|f| from_set.contains(*f))
                .unwrap_or(&comp_files[0]);
            let mut witness: Vec<String> = Vec::new();
            let mut parent: HashMap<&str, &str> = HashMap::new();
            let mut q: VecDeque<&str> = VecDeque::new();
            if let Some(edges) = adj.get(witness_start) {
                for e in edges {
                    if comp_set.contains(e.to.as_str()) {
                        let target = comp_files.iter().find(|f| *f == &e.to).unwrap().as_str();
                        if !parent.contains_key(target) {
                            parent.insert(target, witness_start.as_str());
                            q.push_back(target);
                        }
                    }
                }
            }
            while let Some(cur) = q.pop_front() {
                if cur == witness_start.as_str() {
                    let mut chain = vec![witness_start.clone()];
                    let mut back = parent.get(cur).copied();
                    while let Some(p) = back {
                        chain.push(p.to_string());
                        if p == witness_start.as_str() {
                            break;
                        }
                        back = parent.get(p).copied();
                    }
                    chain.reverse();
                    witness = chain;
                    break;
                }
                if let Some(edges) = adj.get(cur) {
                    for e in edges {
                        if comp_set.contains(e.to.as_str()) {
                            let target = comp_files.iter().find(|f| *f == &e.to).unwrap().as_str();
                            if !parent.contains_key(target) {
                                parent.insert(target, cur);
                                q.push_back(target);
                            }
                        }
                    }
                }
            }

            cycles_json.push(json!({
                "size": comp_files.len(),
                "spansFromTo": spans_both,
                "files": comp_files,
                "cutPoints": cut_points,
                "witness": witness,
                "edges": scc_edges_json,
            }));
        }
    }

    let reachable = if to_resolved.is_some() {
        !paths_json.is_empty()
    } else {
        total_reachable > 0
    };

    Ok(json!({
        "ready": true,
        "from": from_label,
        "fromKind": from_kind,
        "fromCount": from_files.len(),
        "to": to_resolved.as_ref().map(|(l, _, _, _)| l.as_str()),
        "toKind": to_resolved.as_ref().map(|(_, k, _, _)| k.as_str()),
        "toCount": to_resolved.as_ref().map(|(_, _, _, f)| f.len()),
        "runtimeOnly": runtime_only,
        "reachable": reachable,
        "paths": paths_json,
        "reachableFiles": reachable_files_json,
        "totalReachable": total_reachable,
        "cycles": cycles_json,
    }))
}
fn query_refs(
    conn: &Connection,
    canonical_root: &Path,
    target: &str,
    limit: usize,
    exclude_self: bool,
    one_per_file: bool,
    runtime_only: bool,
    include_type_family: bool,
) -> Result<Value, String> {
    let (file_path, symbol) = parse_target_spec(target, canonical_root);

    let file_exists: bool = conn
        .query_row(
            "SELECT COUNT(*) FROM files WHERE path = ?1",
            params![file_path],
            |r| r.get::<_, i64>(0),
        )
        .unwrap_or(0)
        > 0;
    if !file_exists {
        return Ok(json!({
            "ready": true,
            "found": false,
            "path": file_path,
            "symbol": symbol,
            "imports": [],
            "callers": [],
            "implements": [],
            "embeddedBy": [],
            "fieldAccesses": [],
            "reexports": [],
        }));
    }

    // 1. Outgoing imports & reexports
    let mut imports = Vec::new();
    let mut reexports = Vec::new();
    {
        let imp_sql = if runtime_only {
            "SELECT target_file, kind, line, target_symbol FROM edges
             WHERE source_file = ?1 AND kind IN ('imports', 'reexports')
             ORDER BY line ASC, target_file ASC"
        } else {
            "SELECT target_file, kind, line, target_symbol FROM edges
             WHERE source_file = ?1 AND kind IN ('imports', 'reexports', 'type_import', 'type_reexport')
             ORDER BY line ASC, target_file ASC"
        };
        let mut stmt = conn
            .prepare(imp_sql)
            .map_err(|e| format!("refs imports: {e}"))?;
        let rows = stmt
            .query_map(params![file_path], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as u32,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| format!("refs imports map: {e}"))?;
        let mut seen = HashSet::new();
        for (tf, kind, line, tsym) in rows.flatten() {
            if kind == "reexports" || kind == "type_reexport" {
                reexports.push(json!({
                    "path": tf,
                    "symbol": tsym,
                    "line": line,
                    "kind": kind,
                }));
            }
            if seen.insert((tf.clone(), tsym.clone(), line)) {
                imports.push(json!({
                    "path": tf,
                    "symbol": if tsym.is_empty() { Value::Null } else { Value::String(tsym) },
                    "specifier": tf,
                    "line": line,
                    "kind": kind,
                }));
            }
        }
    }

    // 2. Incoming callers (prod-first, 0 comments/strings! Includes callback/handler `value_ref` & barrel targets!)
    let mut target_node_ids: Vec<String> = Vec::new();
    let mut target_symbol_names: Vec<(String, String)> = Vec::new(); // (file_path, symbol_name)
    let mut resolved_target_files: HashSet<String> = HashSet::new();
    resolved_target_files.insert(file_path.clone());
    let mut symbol_found = symbol.is_none();
    if let Some(ref sym) = symbol {
        target_symbol_names.push((file_path.clone(), sym.clone()));
        let mut member_method_name: Option<String> = None;
        if let Some((_owner, member)) = sym.rsplit_once('.') {
            if !member.is_empty() {
                member_method_name = Some(member.to_string());
                target_symbol_names.push((file_path.clone(), member.to_string()));
            }
        }
        let mut visited = HashSet::new();
        if let Some((rfile, nid, _)) = resolve_symbol_endpoint(conn, &file_path, sym, 0, &mut visited) {
            resolved_target_files.insert(rfile);
            target_node_ids.push(nid);
        }
        let mut stmt = conn
            .prepare("SELECT id FROM nodes WHERE file_path = ?1 AND (name = ?2 OR qualified_name = ?2)")
            .map_err(|e| format!("refs sym nodes: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path, sym], |r| r.get::<_, String>(0)) {
            for nid in rows.flatten() {
                if !target_node_ids.contains(&nid) {
                    target_node_ids.push(nid);
                }
            }
        };
        if let Some(ref member) = member_method_name {
            if target_node_ids.is_empty() {
                if let Ok(rows) = stmt.query_map(params![file_path, member], |r| r.get::<_, String>(0)) {
                    for nid in rows.flatten() {
                        if !target_node_ids.contains(&nid) {
                            target_node_ids.push(nid);
                        }
                    }
                }
            }
        }
        symbol_found = !target_node_ids.is_empty();
        // When `includeTypeFamily` is requested (e.g. `refs(view: "compare")`), aggregate
        // constructors (`New<Type>`, `<Type>::new`, `make_<type>`, `create<Type>`),
        // methods on `<Type>` (`receiver_type = <Type>`), and direct/value references!
        if include_type_family {
            let snake = camel_to_snake_lower(sym);
            let mut family_files: Vec<String> = vec![file_path.clone()];
            if file_path.ends_with(".go") {
                let dir_prefix = file_path.rsplit_once('/').map_or(String::new(), |(d, _)| format!("{d}/"));
                let mut dir_stmt = conn
                    .prepare("SELECT path FROM files WHERE path LIKE ?1 AND role = 'prod'")
                    .map_err(|e| format!("refs type family go dir: {e}"))?;
                let like_pat = if dir_prefix.is_empty() { "%.go".to_string() } else { format!("{dir_prefix}%.go") };
                if let Ok(rows) = dir_stmt.query_map(params![like_pat], |r| r.get::<_, String>(0)) {
                    for f in rows.flatten() {
                        let same_dir = f.rsplit_once('/').map_or(String::new(), |(d, _)| format!("{d}/")) == dir_prefix;
                        if same_dir && !family_files.contains(&f) {
                            family_files.push(f);
                        }
                    }
                };
            }
            let mut node_stmt = conn
                .prepare("SELECT id, name, qualified_name, receiver_type FROM nodes WHERE file_path = ?1")
                .map_err(|e| format!("refs type family nodes: {e}"))?;
            for ff in &family_files {
                if let Ok(rows) = node_stmt.query_map(params![ff], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                }) {
                    for (nid, name, qname, recv) in rows.flatten() {
                        let is_method_on_type = recv.as_deref() == Some(sym.as_str());
                        let is_ctor = is_type_family_constructor_name(&name, sym, &snake)
                            || is_type_family_constructor_name(&qname, sym, &snake);
                        if is_method_on_type || is_ctor {
                            if !target_node_ids.contains(&nid) {
                                target_node_ids.push(nid);
                            }
                            let pair = (ff.clone(), name.clone());
                            if !target_symbol_names.contains(&pair) {
                                target_symbol_names.push(pair);
                            }
                            if qname != name {
                                let qpair = (ff.clone(), qname);
                                if !target_symbol_names.contains(&qpair) {
                                    target_symbol_names.push(qpair);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    struct CallerRow {
        path: String,
        line: u32,
        symbol: Option<String>,
        role: String,
        edge_kind: String,
    }
    let mut caller_rows: Vec<CallerRow> = Vec::new();
    let mut seen_callers: HashSet<(String, u32)> = HashSet::new();
    let class_member_filter: Option<String> = symbol
        .as_deref()
        .and_then(|s| s.rsplit_once('.'))
        .and_then(|(owner, member)| (!owner.is_empty() && !member.is_empty()).then(|| member.to_string()));
    let line_has_member_access = |line_text: &str, member: &str| -> bool {
        let bytes = line_text.as_bytes();
        let mlen = member.len();
        if mlen == 0 || bytes.len() < mlen + 1 {
            return false;
        }
        let mut start = 0;
        while let Some(rel) = line_text[start..].find(member) {
            let pos = start + rel;
            let end = pos + mlen;
            let next_ok = end == bytes.len()
                || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'$');
            if next_ok {
                let before = line_text[..pos].trim_end();
                if before.ends_with('.') || before.ends_with("::") || before.ends_with("->") {
                    return true;
                }
            }
            start = pos + 1;
        }
        false
    };
    let allow_caller_edge = |ekind: &str, role: &str| -> bool {
        if runtime_only {
            if role != "prod" {
                return false;
            }
            if matches!(ekind, "type_import" | "type_reexport" | "type_ref") {
                return false;
            }
        }
        if include_type_family && ekind == "implements" {
            return false;
        }
        true
    };

    if symbol.is_some() {
        // Query by exact resolved `target_node_ids` (covers barrel re-export targets & type family too!)
        if !target_node_ids.is_empty() {
            let mut stmt = conn
                .prepare(
                    "SELECT e.source_file, e.source_id, e.line, e.kind, COALESCE(f.role, 'prod')
                     FROM edges e
                     LEFT JOIN files f ON f.path = e.source_file
                     WHERE e.target_id = ?1
                       AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access', 'implements', 'embeds')
                     ORDER BY e.line ASC",
                )
                .map_err(|e| format!("refs sym node callers: {e}"))?;
            for nid in &target_node_ids {
                if let Ok(rows) = stmt.query_map(params![nid], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)? as u32,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                }) {
                    for (sf, sid, line, ekind, role) in rows.flatten() {
                        if exclude_self && resolved_target_files.contains(&sf) {
                            continue;
                        }
                        if !allow_caller_edge(&ekind, &role) {
                            continue;
                        }
                        if seen_callers.insert((sf.clone(), line)) {
                            caller_rows.push(CallerRow {
                                path: sf,
                                line,
                                symbol: node_display_symbol(&sid),
                                role,
                                edge_kind: ekind,
                            });
                        }
                    }
                }
            }
        }
        // Also match by `(target_file, target_symbol)` for edges that resolved symbolically
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.source_id, e.line, e.kind, COALESCE(f.role, 'prod')
                 FROM edges e
                 LEFT JOIN files f ON f.path = e.source_file
                 WHERE e.target_file = ?1
                   AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access', 'implements', 'embeds')
                   AND e.target_symbol = ?2
                 ORDER BY e.line ASC",
            )
            .map_err(|e| format!("refs sym callers: {e}"))?;
        for (tfile, tsym) in &target_symbol_names {
            if let Ok(rows) = stmt.query_map(params![tfile, tsym], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as u32,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            }) {
                for (sf, sid, line, ekind, role) in rows.flatten() {
                    if exclude_self && resolved_target_files.contains(&sf) {
                        continue;
                    }
                    if !allow_caller_edge(&ekind, &role) {
                        continue;
                    }
                    if seen_callers.insert((sf.clone(), line)) {
                        caller_rows.push(CallerRow {
                            path: sf,
                            line,
                            symbol: node_display_symbol(&sid),
                            role,
                            edge_kind: ekind,
                        });
                    }
                }
            };
        }
        // For `Class.method` queries (e.g. `SingleFlight.run`, `V8ReplClient.evaluate`, `SnapshotStore.record`),
        // also match untyped `instance.method(...)` call sites in files that import `file_path` (directly or via 1-hop barrel).
        if let Some(ref sym) = symbol {
            if let Some((_owner, member)) = sym.rsplit_once('.') {
                if !member.is_empty() {
                    let mut importing_files: HashSet<String> = HashSet::new();
                    let mut barrel_files: HashSet<String> = HashSet::new();
                    if let Ok(mut imp_stmt) = conn.prepare(
                        "SELECT DISTINCT source_file, kind FROM edges
                         WHERE target_file = ?1 AND kind IN ('imports', 'reexports', 'type_import', 'type_reexport')",
                    ) {
                        for tf in &resolved_target_files {
                            if let Ok(rows) = imp_stmt.query_map(params![tf], |r| {
                                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                            }) {
                                for (sf, kind) in rows.flatten() {
                                    if kind == "reexports" || kind == "type_reexport" {
                                        barrel_files.insert(sf.clone());
                                    }
                                    importing_files.insert(sf);
                                }
                            }
                        }
                        for bf in &barrel_files {
                            if let Ok(rows) = imp_stmt.query_map(params![bf], |r| {
                                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                            }) {
                                for (sf, _) in rows.flatten() {
                                    importing_files.insert(sf);
                                }
                            }
                        }
                    }
                    if !importing_files.is_empty() {
                        if let Ok(mut call_stmt) = conn.prepare(
                            "SELECT r.source_file, r.source_id, r.line, COALESCE(f.role, 'prod')
                             FROM raw_refs r
                             LEFT JOIN files f ON f.path = r.source_file
                             WHERE r.target_name = ?1
                               AND r.ref_kind = 'call'
                               AND r.alias != ''
                               AND r.source_file = ?2
                             ORDER BY r.line ASC",
                        ) {
                            for imp_file in &importing_files {
                                if exclude_self && resolved_target_files.contains(imp_file) {
                                    continue;
                                }
                                if let Ok(rows) = call_stmt.query_map(params![member, imp_file], |r| {
                                    Ok((
                                        r.get::<_, String>(0)?,
                                        r.get::<_, String>(1)?,
                                        r.get::<_, i64>(2)? as u32,
                                        r.get::<_, String>(3)?,
                                    ))
                                }) {
                                    for (sf, sid, line, role) in rows.flatten() {
                                        if !allow_caller_edge("calls", &role) {
                                            continue;
                                        }
                                        if seen_callers.insert((sf.clone(), line)) {
                                            caller_rows.push(CallerRow {
                                                path: sf,
                                                line,
                                                symbol: node_display_symbol(&sid),
                                                role,
                                                edge_kind: "calls".into(),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    } else {
        // File-level callers: direct usage edges first, then fallback to `imports`/`reexports`
        // for any importing file not yet represented!
        let mut seen_files: HashSet<String> = HashSet::new();
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.source_id, e.line, e.kind, COALESCE(f.role, 'prod')
                 FROM edges e
                 LEFT JOIN files f ON f.path = e.source_file
                 WHERE e.target_file = ?1
                   AND e.source_file != ?1
                   AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access', 'implements', 'embeds')
                 ORDER BY e.line ASC",
            )
            .map_err(|e| format!("refs file callers: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u32,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        }) {
            for (sf, sid, line, ekind, role) in rows.flatten() {
                if !allow_caller_edge(&ekind, &role) {
                    continue;
                }
                if seen_callers.insert((sf.clone(), line)) {
                    seen_files.insert(sf.clone());
                    caller_rows.push(CallerRow {
                        path: sf,
                        line,
                        symbol: node_display_symbol(&sid),
                        role,
                        edge_kind: ekind,
                    });
                }
            }
        };
        // Importers fallback for files that import/reexport `file_path` without direct call edges
        let fallback_sql = if runtime_only {
            "SELECT e.source_file, e.source_id, e.line, e.kind, COALESCE(f.role, 'prod')
             FROM edges e
             LEFT JOIN files f ON f.path = e.source_file
             WHERE e.target_file = ?1
               AND e.source_file != ?1
               AND e.kind IN ('imports', 'reexports')
             ORDER BY e.line ASC"
        } else {
            "SELECT e.source_file, e.source_id, e.line, e.kind, COALESCE(f.role, 'prod')
             FROM edges e
             LEFT JOIN files f ON f.path = e.source_file
             WHERE e.target_file = ?1
               AND e.source_file != ?1
               AND e.kind IN ('imports', 'reexports', 'type_import', 'type_reexport')
             ORDER BY e.line ASC"
        };
        let mut imp_stmt = conn
            .prepare(fallback_sql)
            .map_err(|e| format!("refs file importer fallback: {e}"))?;
        if let Ok(rows) = imp_stmt.query_map(params![file_path], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u32,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        }) {
            for (sf, sid, line, ekind, role) in rows.flatten() {
                if !allow_caller_edge(&ekind, &role) {
                    continue;
                }
                if !seen_files.contains(&sf) && seen_callers.insert((sf.clone(), line)) {
                    seen_files.insert(sf.clone());
                    caller_rows.push(CallerRow {
                        path: sf,
                        line,
                        symbol: node_display_symbol(&sid),
                        role,
                        edge_kind: ekind,
                    });
                }
            }
        };
    }

    caller_rows.sort_by(|a, b| {
        role_priority(&a.role)
            .cmp(&role_priority(&b.role))
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });
    if let Some(ref member) = class_member_filter {
        caller_rows.retain(|c| {
            if c.edge_kind != "value_ref" {
                return true;
            }
            let preview = read_line_preview(canonical_root, &c.path, c.line);
            line_has_member_access(&preview, member)
        });
    }
    if one_per_file {
        let mut per_file = HashSet::new();
        caller_rows.retain(|c| per_file.insert(c.path.clone()));
    }
    let total_callers = caller_rows.len();
    let callers: Vec<Value> = caller_rows
        .into_iter()
        .take(limit)
        .map(|c| {
            let preview = read_line_preview(canonical_root, &c.path, c.line);
            json!({
                "path": c.path,
                "line": c.line,
                "symbol": c.symbol,
                "preview": preview,
                "role": c.role,
                "edgeKind": c.edge_kind,
            })
        })
        .collect();

    // 3. Implements (both incoming implementors AND outgoing implemented traits/interfaces; filter low-confidence stdlib noise)
    let mut implements = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.source_id, e.target_file, e.target_id, e.line, e.target_symbol, COALESCE(f.role, 'prod')
                 FROM edges e
                 LEFT JOIN files f ON f.path = e.source_file
                 WHERE e.target_file = ?1 AND e.kind = 'implements' AND e.confidence >= 0.7
                 UNION ALL
                 SELECT e.source_file, e.source_id, e.target_file, e.target_id, e.line, e.target_symbol, COALESCE(f.role, 'prod')
                 FROM edges e
                 LEFT JOIN files f ON f.path = e.source_file
                 WHERE e.source_file = ?1 AND e.kind = 'implements' AND e.confidence >= 0.7
                 LIMIT ?2",
            )
            .map_err(|e| format!("refs implements: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path, (limit * 2) as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)? as u32,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
            ))
        }) {
            for (sf, sid, tf, tid, line, tsym, role) in rows.flatten() {
                if let Some(ref sym) = symbol {
                    let sname = node_display_symbol(&sid).unwrap_or_default();
                    let tname = node_display_symbol(&tid).unwrap_or(tsym.clone());
                    if sname != *sym && tname != *sym {
                        continue;
                    }
                }
                let direction = if tf == file_path { "implemented_by" } else { "implements" };
                let other_path = if tf == file_path { sf.clone() } else { tf.clone() };
                let other_sym = if tf == file_path {
                    node_display_symbol(&sid)
                } else {
                    node_display_symbol(&tid).or(Some(tsym))
                };
                implements.push(json!({
                    "direction": direction,
                    "path": other_path,
                    "symbol": other_sym,
                    "line": line,
                    "role": role,
                }));
            }
        };
    }

    // 3b. Go struct embeddings (`embeddedBy`) — structs that embed a struct defined in `file_path`
    let mut embedded_by_rows: Vec<(String, Option<String>, u32, String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.source_id, e.line, COALESCE(f.role, 'prod'), e.target_symbol
                 FROM edges e
                 LEFT JOIN files f ON f.path = e.source_file
                 WHERE e.target_file = ?1 AND e.kind = 'embeds'
                 ORDER BY e.line ASC",
            )
            .map_err(|e| format!("refs embeds: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u32,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        }) {
            let mut seen_emb = HashSet::new();
            for (sf, sid, line, role, tsym) in rows.flatten() {
                if let Some(ref sym) = symbol {
                    if tsym != *sym {
                        continue;
                    }
                }
                let ssym = node_display_symbol(&sid);
                if seen_emb.insert((sf.clone(), ssym.clone(), line)) {
                    embedded_by_rows.push((sf, ssym, line, role, tsym));
                }
            }
        };
    }
    embedded_by_rows.sort_by(|a, b| {
        role_priority(&a.3)
            .cmp(&role_priority(&b.3))
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.2.cmp(&b.2))
    });
    let embedded_by: Vec<Value> = embedded_by_rows
        .into_iter()
        .take(limit)
        .map(|(sf, ssym, line, role, tsym)| {
            json!({
                "path": sf,
                "symbol": ssym,
                "line": line,
                "role": role,
                "targetSymbol": tsym,
            })
        })
        .collect();

    // 4. Field accesses (outgoing + incoming) with target node start_line & kind
    let mut field_accesses = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.source_id, e.target_file, e.target_id, e.line, e.target_symbol,
                        COALESCE(n.start_line, 0), COALESCE(n.kind, '')
                 FROM edges e
                 LEFT JOIN nodes n ON n.id = e.target_id
                 WHERE e.source_file = ?1 AND e.kind = 'field_access'
                 UNION ALL
                 SELECT e.source_file, e.source_id, e.target_file, e.target_id, e.line, e.target_symbol,
                        COALESCE(n.start_line, 0), COALESCE(n.kind, '')
                 FROM edges e
                 LEFT JOIN nodes n ON n.id = e.target_id
                 WHERE e.target_file = ?1 AND e.kind = 'field_access'
                 LIMIT ?2",
            )
            .map_err(|e| format!("refs field_access: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path, limit as i64], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)? as u32,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)? as u32,
                r.get::<_, String>(7)?,
            ))
        }) {
            for (sf, sid, tf, tid, line, tsym, tstart, tkind) in rows.flatten() {
                field_accesses.push(json!({
                    "sourceFile": sf,
                    "sourceSymbol": node_display_symbol(&sid),
                    "targetFile": tf,
                    "targetSymbol": node_display_symbol(&tid).unwrap_or(tsym),
                    "targetKind": tkind,
                    "targetStartLine": if tstart > 0 { Value::from(tstart) } else { Value::Null },
                    "line": line,
                }));
            }
        };
    }

    let (authority, hub): (f64, f64) = conn
        .query_row(
            "SELECT COALESCE(MAX(authority), 0.0), COALESCE(MAX(hub), 0.0) FROM nodes WHERE file_path = ?1",
            params![file_path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0.0, 0.0));

    let total_imports = imports.len();
    imports.truncate(limit);

    Ok(json!({
        "ready": true,
        "found": true,
        "symbolFound": symbol_found,
        "path": file_path,
        "symbol": symbol,
        "authority": authority,
        "hub": hub,
        "imports": imports,
        "totalImports": total_imports,
        "callers": callers,
        "totalCallers": total_callers,
        "implements": implements,
        "embeddedBy": embedded_by,
        "fieldAccesses": field_accesses,
        "reexports": reexports,
    }))
}

// ---------------------------------------------------------------------------
// Weighted Production-First Dijkstra Bridge (`op: "bridge"`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct BridgeStep {
    next_file: String,
    edge_kind: &'static str,
    src_line: Option<u32>,
    src_symbol: Option<String>,
    dst_line: Option<u32>,
    dst_symbol: Option<String>,
    weight: f64,
}

#[derive(Debug, Clone)]
struct DijkstraState {
    cost_bits: u64,
    hops: usize,
    is_goal: bool,
    near_goal: bool,
    file: String,
    path: Vec<BridgeHopNode>,
}

#[derive(Debug, Clone)]
struct BridgeHopNode {
    path: String,
    line: Option<u32>,
    edge_kind: &'static str,
    symbol: Option<String>,
}

impl PartialEq for DijkstraState {
    fn eq(&self, other: &Self) -> bool {
        self.cost_bits == other.cost_bits
            && self.hops == other.hops
            && self.is_goal == other.is_goal
            && self.near_goal == other.near_goal
    }
}
impl Eq for DijkstraState {}
impl PartialOrd for DijkstraState {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for DijkstraState {
    fn cmp(&self, other: &Self) -> Ordering {
        let a = f64::from_bits(self.cost_bits);
        let b = f64::from_bits(other.cost_bits);
        // Min-heap: lower cost first; break ties preferring goal hits, then goal-adjacent nodes, then fewer hops!
        b.partial_cmp(&a)
            .unwrap_or(Ordering::Equal)
            .then_with(|| self.is_goal.cmp(&other.is_goal))
            .then_with(|| self.near_goal.cmp(&other.near_goal))
            .then_with(|| other.hops.cmp(&self.hops))
    }
}

fn role_bridge_penalty(role: &str) -> f64 {
    match role {
        "generated" => 3.5,
        "test" | "mock" | "doc" => 2.5,
        _ => 0.0,
    }
}

fn query_bridge(
    conn: &Connection,
    canonical_root: &Path,
    from_raw: &str,
    to_raw: &str,
    max_paths: usize,
    max_depth: usize,
) -> Result<Value, String> {
    let (from_file, from_sym) = parse_target_spec(from_raw, canonical_root);
    let (to_file, to_sym) = parse_target_spec(to_raw, canonical_root);

    // Check both files exist in graph
    let from_exists: bool = conn
        .query_row("SELECT COUNT(*) FROM files WHERE path = ?1", params![from_file], |r| r.get::<_, i64>(0))
        .unwrap_or(0) > 0;
    let to_exists: bool = conn
        .query_row("SELECT COUNT(*) FROM files WHERE path = ?1", params![to_file], |r| r.get::<_, i64>(0))
        .unwrap_or(0) > 0;
    if !from_exists || !to_exists {
        return Ok(json!({
            "ready": true,
            "found": false,
            "from": from_raw,
            "to": to_raw,
            "paths": [],
        }));
    }

    // Validate `:Symbol` endpoints strictly (chasing verified barrel re-exports!)
    let resolved_from = if let Some(ref sym) = from_sym {
        let mut vis = HashSet::new();
        let Some(hit) = resolve_symbol_endpoint(conn, &from_file, sym, 0, &mut vis) else {
            return Ok(json!({
                "ready": true,
                "found": true,
                "from": from_raw,
                "to": to_raw,
                "paths": [],
            }));
        };
        Some(hit)
    } else {
        None
    };

    let resolved_to = if let Some(ref sym) = to_sym {
        let mut vis = HashSet::new();
        let Some(hit) = resolve_symbol_endpoint(conn, &to_file, sym, 0, &mut vis) else {
            return Ok(json!({
                "ready": true,
                "found": true,
                "from": from_raw,
                "to": to_raw,
                "paths": [],
            }));
        };
        Some(hit)
    } else {
        None
    };

    // Handle same-file bridge strictly!
    if from_file == to_file {
        match (&resolved_from, &resolved_to) {
            (Some((_, fid, fline)), Some((_, tid, tline))) if fid != tid => {
                // Must have an actual edge between `from_sym` and `to_sym` inside the file (forward OR reverse)!
                let forward: Option<u32> = conn
                    .query_row(
                        "SELECT line FROM edges WHERE source_id = ?1 AND target_id = ?2 LIMIT 1",
                        params![fid, tid],
                        |r| r.get::<_, i64>(0).map(|v| v as u32),
                    )
                    .ok();
                if let Some(call_line) = forward {
                    return Ok(json!({
                        "ready": true,
                        "found": true,
                        "from": from_raw,
                        "to": to_raw,
                        "paths": [{
                            "hops": 1,
                            "nodes": [
                                { "path": from_file, "line": call_line, "edgeKind": "start", "symbol": from_sym },
                                { "path": to_file, "line": tline, "edgeKind": "imports", "symbol": to_sym },
                            ]
                        }],
                    }));
                }
                let reverse: Option<u32> = conn
                    .query_row(
                        "SELECT line FROM edges WHERE source_id = ?1 AND target_id = ?2 LIMIT 1",
                        params![tid, fid],
                        |r| r.get::<_, i64>(0).map(|v| v as u32),
                    )
                    .ok();
                if let Some(call_line) = reverse {
                    return Ok(json!({
                        "ready": true,
                        "found": true,
                        "from": from_raw,
                        "to": to_raw,
                        "paths": [{
                            "hops": 1,
                            "nodes": [
                                { "path": from_file, "line": fline, "edgeKind": "start", "symbol": from_sym },
                                { "path": to_file, "line": call_line, "edgeKind": "called_by", "symbol": to_sym },
                            ]
                        }],
                    }));
                }
                return Ok(json!({
                    "ready": true,
                    "found": true,
                    "from": from_raw,
                    "to": to_raw,
                    "paths": [],
                }));
            }
            (Some((_, _, line)), _) | (_, Some((_, _, line))) => {
                return Ok(json!({
                    "ready": true,
                    "found": true,
                    "from": from_raw,
                    "to": to_raw,
                    "paths": [{
                        "hops": 0,
                        "nodes": [{
                            "path": from_file,
                            "line": line,
                            "edgeKind": "start",
                            "symbol": from_sym.or(to_sym),
                        }]
                    }],
                }));
            }
            (None, None) => {
                return Ok(json!({
                    "ready": true,
                    "found": true,
                    "from": from_raw,
                    "to": to_raw,
                    "paths": [{
                        "hops": 0,
                        "nodes": [{
                            "path": from_file,
                            "edgeKind": "start",
                        }]
                    }],
                }));
            }
        }
    }

    // Load role & package_key maps (tiny even for 8K files: <2ms)
    let mut file_role: HashMap<String, String> = HashMap::new();
    let mut file_pkg: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, role, package_key FROM files")
            .map_err(|e| format!("bridge files: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("bridge files map: {e}"))?;
        for (p, role, pkg) in rows.flatten() {
            file_role.insert(p.clone(), role);
            file_pkg.insert(p, pkg);
        }
    }

    // Prepared statements for lazy neighbor expansion (expands only reached files!)
    let mut out_stmt = conn
        .prepare(
            "SELECT source_id, target_id, target_file, kind, line, target_symbol
             FROM edges WHERE source_file = ?1 AND target_file != ?1 AND target_file != '@contract'
             ORDER BY CASE kind WHEN 'calls' THEN 0 WHEN 'implements' THEN 1 WHEN 'imports' THEN 2 WHEN 'reexports' THEN 3 ELSE 4 END
             LIMIT 1000",
        )
        .map_err(|e| format!("bridge out_stmt: {e}"))?;
    let mut in_stmt = conn
        .prepare(
            "SELECT source_id, target_id, source_file, kind, line, target_symbol
             FROM edges WHERE target_file = ?1 AND source_file != ?1 AND target_file != '@contract'
             ORDER BY CASE kind WHEN 'calls' THEN 0 WHEN 'implements' THEN 1 WHEN 'imports' THEN 2 WHEN 'reexports' THEN 3 ELSE 4 END
             LIMIT 1000",
        )
        .map_err(|e| format!("bridge in_stmt: {e}"))?;

    // Parse line directly from `node_id` (`<file>::<qname>@<start_line>`) in O(1) with ZERO SQLite queries!
    let lookup_node_line = |node_id: &str| -> Option<u32> {
        if node_id.ends_with("::<file>") {
            return None;
        }
        node_id.rsplit_once('@')?.1.parse::<u32>().ok()
    };
    let mut start_file = from_file.clone();
    let mut start_sym = from_sym.clone();
    let mut start_node_id: Option<String> = None;
    if let Some((ref rfile, ref rnid, _)) = resolved_from {
        start_file = rfile.clone();
        start_node_id = Some(rnid.clone());
    }
    let mut goal_file = to_file.clone();
    let mut goal_node_id: Option<String> = None;
    if let Some((ref rfile, ref rnid, _)) = resolved_to {
        goal_file = rfile.clone();
        goal_node_id = Some(rnid.clone());
    }

    // Bidirectional meet-in-the-middle 1-hop reverse frontier from `goal_file` (<1ms!):
    // Maps any file `mid` that directly reaches `goal_file` -> the exact final step `mid -> goal_file`.
    let mut goal_reverse: HashMap<String, BridgeStep> = HashMap::new();
    {
        let goal_pkg = file_pkg.get(&goal_file).map(String::as_str).unwrap_or("");
        // Files `mid` with outgoing edges `mid -> goal_file`
        if let Ok(rows) = in_stmt.query_map(params![goal_file], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)? as u32,
                r.get::<_, String>(5)?,
            ))
        }) {
            for (sid, tid, sfile, kind, line, tsym) in rows.flatten() {
                if let Some(ref req_tid) = goal_node_id {
                    if tid != *req_tid && !to_sym.as_deref().is_some_and(|s| s == tsym) {
                        continue;
                    }
                }
                let same_go = goal_file.ends_with(".go")
                    && !goal_pkg.is_empty()
                    && file_pkg.get(&sfile).map(String::as_str) == Some(goal_pkg);
                let edge_kind: &'static str = if same_go { "same_package" } else { "imports" };
                let base_w = match kind.as_str() {
                    "calls" => 1.0,
                    "implements" => 1.02,
                    "type_ref" | "field_access" => 1.05,
                    "reexports" => 1.08,
                    _ => 1.15,
                };
                let penalty = if sfile == start_file {
                    0.0
                } else {
                    role_bridge_penalty(file_role.get(&sfile).map(String::as_str).unwrap_or("prod"))
                };
                let w = base_w + penalty;
                let replace = goal_reverse.get(&sfile).map_or(true, |p| w < p.weight);
                if replace {
                    goal_reverse.insert(
                        sfile,
                        BridgeStep {
                            next_file: goal_file.clone(),
                            edge_kind,
                            src_line: Some(line),
                            src_symbol: node_display_symbol(&sid),
                            dst_line: lookup_node_line(&tid),
                            dst_symbol: node_display_symbol(&tid)
                                .or_else(|| (!tsym.is_empty() && !tsym.contains(':')).then_some(tsym)),
                            weight: w,
                        },
                    );
                }
            }
        }
        // Files `mid` with incoming edges `goal_file -> mid` (bidirectional `called_by`)
        if let Ok(rows) = out_stmt.query_map(params![goal_file], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)? as u32,
                r.get::<_, String>(5)?,
            ))
        }) {
            for (sid, tid, tfile, kind, line, tsym) in rows.flatten() {
                if let Some(ref req_tid) = goal_node_id {
                    if sid != *req_tid {
                        continue;
                    }
                }
                let same_go = goal_file.ends_with(".go")
                    && !goal_pkg.is_empty()
                    && file_pkg.get(&tfile).map(String::as_str) == Some(goal_pkg);
                let edge_kind: &'static str = if same_go { "same_package" } else { "called_by" };
                let base_w = match kind.as_str() {
                    "calls" => 1.05,
                    "implements" => 1.08,
                    "type_ref" | "field_access" => 1.12,
                    _ => 1.25,
                };
                let penalty = if tfile == start_file {
                    0.0
                } else {
                    role_bridge_penalty(file_role.get(&tfile).map(String::as_str).unwrap_or("prod"))
                };
                let w = base_w + penalty;
                let replace = goal_reverse.get(&tfile).map_or(true, |p| w < p.weight);
                if replace {
                    goal_reverse.insert(
                        tfile,
                        BridgeStep {
                            next_file: goal_file.clone(),
                            edge_kind,
                            src_line: lookup_node_line(&tid),
                            src_symbol: node_display_symbol(&tid)
                                .or_else(|| (!tsym.is_empty() && !tsym.contains(':')).then_some(tsym)),
                            dst_line: Some(line),
                            dst_symbol: node_display_symbol(&sid),
                            weight: w,
                        },
                    );
                }
            }
        }
    }
    let mut neighbor_cache: HashMap<String, Vec<BridgeStep>> = HashMap::new();
    let mut heap: BinaryHeap<DijkstraState> = BinaryHeap::new();
    let mut visit_counts: HashMap<String, usize> = HashMap::new();
    let mut found_paths: Vec<Value> = Vec::new();
    let mut seen_signatures: HashSet<String> = HashSet::new();
    let mut expansions = 0usize;
    const MAX_EXPANSIONS: usize = 1_200;
    let mut queued_goals = 0usize;

    heap.push(DijkstraState {
        cost_bits: 0.0_f64.to_bits(),
        hops: 0,
        is_goal: false,
        near_goal: goal_reverse.contains_key(&start_file),
        file: start_file.clone(),
        path: vec![BridgeHopNode {
            path: start_file.clone(),
            line: resolved_from.as_ref().map(|(_, _, l)| *l),
            edge_kind: "start",
            symbol: start_sym.take(),
        }],
    });
    let mut best_goal_cost: Option<f64> = None;
    while let Some(state) = heap.pop() {
        if found_paths.len() >= max_paths || expansions >= MAX_EXPANSIONS {
            break;
        }
        if !state.is_goal && queued_goals >= max_paths && expansions >= 24 {
            break;
        }
        if state.file == goal_file && state.hops > 0 {
            let cost = f64::from_bits(state.cost_bits);
            if let Some(best) = best_goal_cost {
                if best <= 3.5 && cost > best + 2.0 {
                    continue;
                }
            }
            let sig = state
                .path
                .iter()
                .map(|n| n.path.as_str())
                .collect::<Vec<_>>()
                .join("->");
            if seen_signatures.insert(sig) {
                if best_goal_cost.is_none() {
                    best_goal_cost = Some(cost);
                }
                let nodes_json: Vec<Value> = state
                    .path
                    .iter()
                    .map(|n| {
                        let mut obj = json!({
                            "path": n.path,
                            "edgeKind": n.edge_kind,
                        });
                        if let Some(l) = n.line {
                            obj["line"] = json!(l);
                        }
                        if let Some(ref s) = n.symbol {
                            obj["symbol"] = json!(s);
                        }
                        obj
                    })
                    .collect();
                found_paths.push(json!({
                    "hops": state.hops,
                    "nodes": nodes_json,
                }));
            }
            continue;
        }
        // Meet-in-the-middle check: if `state.file` directly reaches `goal_file` (respecting hop-0 symbol scope),
        // push the stitched goal state onto the min-heap with its exact total cost so Dijkstra orders all paths optimally!
        if state.hops < max_depth && (state.hops > 0 || start_node_id.is_none()) {
            if let Some(final_step) = goal_reverse.get(&state.file) {
                if !state.path.iter().any(|n| n.path == final_step.next_file) {
                    let mut stitched = state.path.clone();
                    if let Some(last) = stitched.last_mut() {
                        if last.line.is_none() {
                            last.line = final_step.src_line;
                        }
                        if last.symbol.is_none() {
                            last.symbol.clone_from(&final_step.src_symbol);
                        }
                    }
                    stitched.push(BridgeHopNode {
                        path: final_step.next_file.clone(),
                        line: final_step.dst_line,
                        edge_kind: final_step.edge_kind,
                        symbol: final_step.dst_symbol.clone(),
                    });
                    let cur_cost = f64::from_bits(state.cost_bits);
                    heap.push(DijkstraState {
                        cost_bits: (cur_cost + final_step.weight).to_bits(),
                        hops: state.hops + 1,
                        is_goal: true,
                        near_goal: true,
                        file: final_step.next_file.clone(),
                        path: stitched,
                    });
                    queued_goals += 1;
                }
            }
        }
        if state.hops >= max_depth {
            continue;
        }
        let visits = visit_counts.entry(state.file.clone()).or_insert(0);
        if *visits >= max_paths + 1 {
            continue;
        }
        *visits += 1;
        expansions += 1;

        // Expand neighbors (cached per file)
        let steps = neighbor_cache.entry(state.file.clone()).or_insert_with(|| {
            let cur_pkg = file_pkg.get(&state.file).map(String::as_str).unwrap_or("");
            let mut best_by_neighbor: HashMap<String, BridgeStep> = HashMap::new();

            // Outgoing edges (`imports` / `calls` / `same_package`)
            if let Ok(rows) = out_stmt.query_map(params![state.file], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)? as u32,
                    r.get::<_, String>(5)?,
                ))
            }) {
                for (sid, tid, tfile, kind, line, tsym) in rows.flatten() {
                    // Enforce `:Symbol` source scope on hop 0!
                    if state.file == start_file {
                        if let Some(ref req_sid) = start_node_id {
                            if sid != *req_sid && !sid.ends_with("::<file>") {
                                continue;
                            }
                            if sid.ends_with("::<file>") && matches!(kind.as_str(), "imports" | "type_import") {
                                // Only follow file-level import if target symbol actually belongs to the start symbol (skip generic file imports!)
                                continue;
                            }
                        }
                    }
                    // Enforce `:Symbol` goal scope on final hop!
                    if tfile == goal_file {
                        if let Some(ref req_tid) = goal_node_id {
                            if tid != *req_tid
                                && !to_sym.as_deref().is_some_and(|s| s == tsym)
                            {
                                continue;
                            }
                        }
                    }
                    let same_go_pkg = state.file.ends_with(".go")
                        && !cur_pkg.is_empty()
                        && file_pkg.get(&tfile).map(String::as_str) == Some(cur_pkg);
                    let edge_kind: &'static str = if same_go_pkg {
                        "same_package"
                    } else {
                        "imports"
                    };
                    let base_w = match kind.as_str() {
                        "calls" => 1.0,
                        "implements" => 1.02,
                        "value_ref" => 1.03,
                        "embeds" => 1.04,
                        "type_ref" | "field_access" => 1.05,
                        "reexports" => 1.08,
                        _ => 1.15,
                    };
                    let penalty = if tfile == goal_file {
                        0.0
                    } else {
                        role_bridge_penalty(
                            file_role.get(&tfile).map(String::as_str).unwrap_or("prod"),
                        )
                    };
                    let dst_sym = node_display_symbol(&tid)
                        .or_else(|| (!tsym.is_empty() && !tsym.contains(':')).then_some(tsym));
                    let dst_line = lookup_node_line(&tid);
                    let src_sym = node_display_symbol(&sid);
                    let weight = base_w + penalty;

                    let replace = best_by_neighbor
                        .get(&tfile)
                        .map_or(true, |prev| weight < prev.weight);
                    if replace {
                        best_by_neighbor.insert(
                            tfile.clone(),
                            BridgeStep {
                                next_file: tfile,
                                edge_kind,
                                src_line: Some(line),
                                src_symbol: src_sym,
                                dst_line,
                                dst_symbol: dst_sym,
                                weight,
                            },
                        );
                    }
                }
            }

            // Incoming edges (`called_by` / `same_package`) for bidirectional causal spines
            if let Ok(rows) = in_stmt.query_map(params![state.file], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)? as u32,
                    r.get::<_, String>(5)?,
                ))
            }) {
                for (sid, tid, sfile, kind, line, tsym) in rows.flatten() {
                    if state.file == start_file {
                        if let Some(ref req_sid) = start_node_id {
                            if tid != *req_sid
                                && !from_sym.as_deref().is_some_and(|s| s == tsym)
                            {
                                continue;
                            }
                        }
                    }
                    if sfile == goal_file {
                        if let Some(ref req_tid) = goal_node_id {
                            if sid != *req_tid {
                                continue;
                            }
                        }
                    }
                    let same_go_pkg = state.file.ends_with(".go")
                        && !cur_pkg.is_empty()
                        && file_pkg.get(&sfile).map(String::as_str) == Some(cur_pkg);
                    let edge_kind: &'static str = if same_go_pkg {
                        "same_package"
                    } else {
                        "called_by"
                    };
                    let base_w = match kind.as_str() {
                        "calls" => 1.05,
                        "implements" | "value_ref" => 1.08,
                        "embeds" => 1.09,
                        "type_ref" | "field_access" => 1.12,
                        _ => 1.25,
                    };
                    let penalty = if sfile == goal_file {
                        0.0
                    } else {
                        role_bridge_penalty(
                            file_role.get(&sfile).map(String::as_str).unwrap_or("prod"),
                        )
                    };
                    let weight = base_w + penalty;
                    let dst_sym = node_display_symbol(&sid);
                    let src_sym = node_display_symbol(&tid);
                    let src_line = lookup_node_line(&tid);
                    let replace = best_by_neighbor
                        .get(&sfile)
                        .map_or(true, |prev| weight < prev.weight);
                    if replace {
                        best_by_neighbor.insert(
                            sfile.clone(),
                            BridgeStep {
                                next_file: sfile,
                                edge_kind,
                                src_line,
                                src_symbol: src_sym,
                                dst_line: Some(line),
                                dst_symbol: dst_sym,
                                weight,
                            },
                        );
                    }
                }
            }

            best_by_neighbor.into_values().collect()
        });

        let cur_cost = f64::from_bits(state.cost_bits);
        for step in steps.iter() {
            if state.path.iter().any(|n| n.path == step.next_file) {
                continue;
            }
            let mut next_path = state.path.clone();
            if let Some(last) = next_path.last_mut() {
                if last.line.is_none() {
                    last.line = step.src_line;
                }
                if last.symbol.is_none() {
                    last.symbol.clone_from(&step.src_symbol);
                }
            }
            next_path.push(BridgeHopNode {
                path: step.next_file.clone(),
                line: step.dst_line,
                edge_kind: step.edge_kind,
                symbol: step.dst_symbol.clone(),
            });
            let next_cost = cur_cost + step.weight;
            let is_goal = step.next_file == goal_file;
            let near_goal = is_goal || goal_reverse.contains_key(&step.next_file);
            if !is_goal && near_goal && state.hops + 2 <= max_depth {
                if let Some(final_step) = goal_reverse.get(&step.next_file) {
                    if !next_path.iter().any(|n| n.path == final_step.next_file) {
                        let mut stitched = next_path.clone();
                        if let Some(last) = stitched.last_mut() {
                            if last.line.is_none() {
                                last.line = final_step.src_line;
                            }
                            if last.symbol.is_none() {
                                last.symbol.clone_from(&final_step.src_symbol);
                            }
                        }
                        stitched.push(BridgeHopNode {
                            path: final_step.next_file.clone(),
                            line: final_step.dst_line,
                            edge_kind: final_step.edge_kind,
                            symbol: final_step.dst_symbol.clone(),
                        });
                        heap.push(DijkstraState {
                            cost_bits: (next_cost + final_step.weight).to_bits(),
                            hops: state.hops + 2,
                            is_goal: true,
                            near_goal: true,
                            file: final_step.next_file.clone(),
                            path: stitched,
                        });
                            queued_goals += 1;
                    }
                }
            }
            heap.push(DijkstraState {
                cost_bits: next_cost.to_bits(),
                hops: state.hops + 1,
                is_goal,
                near_goal,
                file: step.next_file.clone(),
                path: next_path,
            });
        }
    }
    // Drain any already-discovered goal states remaining in the heap (sorted by exact Dijkstra cost!)
    if found_paths.len() < max_paths {
        while let Some(state) = heap.pop() {
            if found_paths.len() >= max_paths {
                break;
            }
            if !state.is_goal || state.hops == 0 {
                continue;
            }
            let cost = f64::from_bits(state.cost_bits);
            if let Some(best) = best_goal_cost {
                if best <= 3.5 && cost > best + 2.0 {
                    continue;
                }
            }
            let sig = state
                .path
                .iter()
                .map(|n| n.path.as_str())
                .collect::<Vec<_>>()
                .join("->");
            if seen_signatures.insert(sig) {
                if best_goal_cost.is_none() {
                    best_goal_cost = Some(cost);
                }
                let nodes_json: Vec<Value> = state
                    .path
                    .iter()
                    .map(|n| {
                        let mut obj = json!({
                            "path": n.path,
                            "edgeKind": n.edge_kind,
                        });
                        if let Some(l) = n.line {
                            obj["line"] = json!(l);
                        }
                        if let Some(ref s) = n.symbol {
                            obj["symbol"] = json!(s);
                        }
                        obj
                    })
                    .collect();
                found_paths.push(json!({
                    "hops": state.hops,
                    "nodes": nodes_json,
                }));
            }
        }
    }

    Ok(json!({
        "ready": true,
        "found": true,
        "from": from_raw,
        "to": to_raw,
        "paths": found_paths,
        "expansions": expansions,
    }))
}

// ---------------------------------------------------------------------------
// Connected 1-Hop Context (`op: "connected"`)
// ---------------------------------------------------------------------------

fn query_connected(
    conn: &Connection,
    canonical_root: &Path,
    target: &str,
    limit: usize,
) -> Result<Value, String> {
    let (file_path, symbol) = parse_target_spec(target, canonical_root);

    let file_exists: bool = conn
        .query_row("SELECT COUNT(*) FROM files WHERE path = ?1", params![file_path], |r| r.get::<_, i64>(0))
        .unwrap_or(0) > 0;
    if !file_exists {
        return Ok(json!({ "ready": true, "found": false, "types": [], "helpers": [], "callers": [], "implements": [], "embeddedBy": [] }));
    }

    let mut source_node_id: Option<String> = None;
    if let Some(ref sym) = symbol {
        let mut vis = HashSet::new();
        if let Some((_, nid, _)) = resolve_symbol_endpoint(conn, &file_path, sym, 0, &mut vis) {
            source_node_id = Some(nid);
        }
    }

    // 1-hop referenced types & struct-field target types (`type_ref`, `field_access`, `imports`, `embeds`)
    let mut types = Vec::new();
    let mut seen_types: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT n.id, n.file_path, n.kind, n.name, n.signature, n.start_line, n.end_line, e.kind
                 FROM edges e
                 JOIN nodes n ON n.id = e.target_id
                 WHERE e.source_file = ?1
                   AND (?2 IS NULL OR e.source_id = ?2)
                   AND e.target_file != ?1
                   AND e.kind IN ('field_access', 'type_ref', 'imports', 'embeds')
                   AND n.kind IN ('struct', 'interface', 'trait', 'class', 'type', 'enum')
                 ORDER BY CASE e.kind WHEN 'field_access' THEN 0 WHEN 'embeds' THEN 0 WHEN 'type_ref' THEN 1 ELSE 2 END, n.authority DESC
                 LIMIT ?3",
            )
            .map_err(|e| format!("connected types: {e}"))?;
        if let Ok(rows) = stmt.query_map(
            params![file_path, source_node_id, (limit * 2) as i64],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)? as u32,
                    r.get::<_, i64>(6)? as u32,
                    r.get::<_, String>(7)?,
                ))
            },
        ) {
            for (nid, fp, kind, name, sig, sline, eline, ekind) in rows.flatten() {
                if seen_types.insert(nid) {
                    types.push(json!({
                        "path": fp,
                        "kind": kind,
                        "name": name,
                        "signature": sig,
                        "startLine": sline,
                        "endLine": eline,
                        "edgeKind": ekind,
                    }));
                    if types.len() >= limit {
                        break;
                    }
                }
            }
        };
    }

    // 1-hop imported/called top-level helper functions & constants (`calls`, `value_ref`, `imports`)
    let mut helpers = Vec::new();
    let mut seen_helpers: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT n.id, n.file_path, n.kind, n.name, n.signature, n.start_line, n.end_line, e.kind
                 FROM edges e
                 JOIN nodes n ON n.id = e.target_id
                 WHERE e.source_file = ?1
                   AND (?2 IS NULL OR e.source_id = ?2)
                   AND e.target_file != ?1
                   AND e.kind IN ('calls', 'value_ref', 'imports')
                   AND n.kind IN ('function', 'const')
                 ORDER BY CASE e.kind WHEN 'calls' THEN 0 WHEN 'value_ref' THEN 1 ELSE 2 END, n.authority DESC
                 LIMIT ?3",
            )
            .map_err(|e| format!("connected helpers: {e}"))?;
        if let Ok(rows) = stmt.query_map(
            params![file_path, source_node_id, (limit * 2) as i64],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)? as u32,
                    r.get::<_, i64>(6)? as u32,
                    r.get::<_, String>(7)?,
                ))
            },
        ) {
            for (nid, fp, kind, name, sig, sline, eline, ekind) in rows.flatten() {
                if seen_helpers.insert(nid) {
                    helpers.push(json!({
                        "path": fp,
                        "kind": kind,
                        "name": name,
                        "signature": sig,
                        "startLine": sline,
                        "endLine": eline,
                        "edgeKind": ekind,
                    }));
                    if helpers.len() >= limit {
                        break;
                    }
                }
            }
        };
    }

    // Top production callers & importers fallback via `query_refs`
    let refs_val = query_refs(conn, canonical_root, target, limit, true, symbol.is_none(), false, false)?;
    Ok(json!({
        "ready": true,
        "found": true,
        "path": file_path,
        "symbol": symbol,
        "types": types,
        "helpers": helpers,
        "callers": refs_val["callers"],
        "implements": refs_val["implements"],
        "embeddedBy": refs_val["embeddedBy"],
    }))
}

// ---------------------------------------------------------------------------
// Live Sibling Co-Wiring Footprint (`op: "sibling_cowiring"`)
// ---------------------------------------------------------------------------

fn query_sibling_cowiring(
    conn: &Connection,
    canonical_root: &Path,
    target: &str,
    limit: usize,
) -> Result<Value, String> {
    let (file_path, symbol) = parse_target_spec(target, canonical_root);

    // 1. Find sibling implementations:
    //    (a) If `target` is an interface/trait (`file:Iface`), find all `implements` sources targeting it.
    //    (b) Otherwise, if `file` implements an interface/trait, find all other siblings implementing that same interface/trait.
    let mut iface_ids: Vec<(String, String)> = Vec::new();
    if let Some(ref sym) = symbol {
        let mut stmt = conn
            .prepare(
                "SELECT id, name FROM nodes
                 WHERE file_path = ?1 AND (name = ?2 OR qualified_name = ?2)
                   AND kind IN ('interface', 'trait', 'class')",
            )
            .map_err(|e| format!("cowiring iface: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path, sym], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            for row in rows.flatten() {
                iface_ids.push(row);
            }
        };
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, name FROM nodes
                 WHERE file_path = ?1 AND kind IN ('interface', 'trait')",
            )
            .map_err(|e| format!("cowiring file ifaces: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            for row in rows.flatten() {
                iface_ids.push(row);
            }
        };
    }

    // If target itself is an implementation (not an interface), look up the interface(s) it implements
    if iface_ids.is_empty() {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT e.target_id, COALESCE(n.name, e.target_symbol)
                 FROM edges e
                 LEFT JOIN nodes n ON n.id = e.target_id
                 WHERE e.source_file = ?1 AND e.kind = 'implements' AND e.confidence >= 0.7",
            )
            .map_err(|e| format!("cowiring parent ifaces: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![file_path], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        }) {
            for row in rows.flatten() {
                iface_ids.push(row);
            }
        };
    }

    let mut siblings: Vec<(String, String, u32)> = Vec::new(); // (file_path, symbol, line)
    let mut sibling_files: HashSet<String> = HashSet::new();
    let mut seen_siblings: HashSet<(String, String)> = HashSet::new();

    for (iface_id, _) in &iface_ids {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT e.source_file, e.source_id, e.line
                 FROM edges e
                 JOIN files f ON f.path = e.source_file
                 WHERE e.target_id = ?1 AND e.kind = 'implements' AND e.confidence >= 0.7 AND f.role = 'prod'",
            )
            .map_err(|e| format!("cowiring siblings: {e}"))?;
        if let Ok(rows) = stmt.query_map(params![iface_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u32,
            ))
        }) {
            for (sf, sid, line) in rows.flatten() {
                let sym = node_display_symbol(&sid).unwrap_or_default();
                if seen_siblings.insert((sf.clone(), sym.clone())) {
                    sibling_files.insert(sf.clone());
                    siblings.push((sf, sym, line));
                }
            }
        };
    }

    // Find live non-test (`role = 'prod'`) files referencing >= 2 distinct sibling implementations!
    let mut refs_per_file: HashMap<String, (HashSet<String>, Vec<u32>, usize)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.source_file, e.line
                 FROM edges e
                 JOIN files f ON f.path = e.source_file
                 WHERE e.target_file = ?1
                   AND e.source_file != ?1
                   AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access')
                   AND f.role = 'prod'",
            )
            .map_err(|e| format!("cowiring refs: {e}"))?;
        for sib_file in &sibling_files {
            if let Ok(rows) = stmt.query_map(params![sib_file], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u32))
            }) {
                for (sf, line) in rows.flatten() {
                    if sibling_files.contains(&sf) {
                        continue;
                    }
                    let entry = refs_per_file
                        .entry(sf)
                        .or_insert_with(|| (HashSet::new(), Vec::new(), 0));
                    entry.0.insert(sib_file.clone());
                    if entry.1.len() < 8 && !entry.1.contains(&line) {
                        entry.1.push(line);
                    }
                    entry.2 += 1;
                }
            }
        }
    }

    let mut cowired: Vec<(String, Vec<String>, Vec<u32>, usize)> = refs_per_file
        .into_iter()
        .filter(|(_, (sibs, _, _))| sibs.len() >= 2)
        .map(|(path, (sibs, mut lines, count))| {
            let mut sib_list: Vec<String> = sibs.into_iter().collect();
            sib_list.sort();
            lines.sort_unstable();
            (path, sib_list, lines, count)
        })
        .collect();
    cowired.sort_by(|a, b| {
        b.1.len()
            .cmp(&a.1.len())
            .then_with(|| b.3.cmp(&a.3))
            .then_with(|| a.0.cmp(&b.0))
    });
    cowired.truncate(limit);

    Ok(json!({
        "ready": true,
        "interfaces": iface_ids.iter().map(|(id, name)| json!({ "id": id, "name": name })).collect::<Vec<_>>(),
        "siblings": siblings.iter().map(|(p, s, l)| json!({ "path": p, "symbol": s, "line": l })).collect::<Vec<_>>(),
        "cowiredFiles": cowired.iter().map(|(p, sibs, lines, count)| json!({
            "path": p,
            "referencedSiblings": sibs.len(),
            "siblings": sibs,
            "lines": lines,
            "edgeCount": count,
        })).collect::<Vec<_>>(),
    }))
}

// ---------------------------------------------------------------------------
// HITS Centrality Scores (`op: "hits_scores"`)
// ---------------------------------------------------------------------------

fn query_hits_scores(conn: &Connection, paths: &[String]) -> Result<Value, String> {
    let mut scores = serde_json::Map::new();
    let path_set: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let mut peer_in: HashMap<&str, usize> = HashMap::new();
    let mut peer_out: HashMap<&str, usize> = HashMap::new();
    if paths.len() >= 2 {
        if let Ok(mut edge_stmt) = conn.prepare(
            "SELECT DISTINCT target_file FROM edges WHERE source_file = ?1 AND target_file != ?1",
        ) {
            for src in paths {
                if let Ok(rows) = edge_stmt.query_map(params![src], |r| r.get::<_, String>(0)) {
                    let mut out_cnt = 0usize;
                    for tgt in rows.flatten() {
                        if let Some(&canon_tgt) = path_set.get(tgt.as_str()) {
                            *peer_in.entry(canon_tgt).or_insert(0) += 1;
                            out_cnt += 1;
                        }
                    }
                    if out_cnt > 0 {
                        peer_out.insert(src.as_str(), out_cnt);
                    }
                }
            }
        }
    }
    let mut stmt = conn
        .prepare(
            "SELECT COALESCE(MAX(authority), 0.0), COALESCE(MAX(hub), 0.0)
             FROM nodes WHERE file_path = ?1",
        )
        .map_err(|e| format!("hits_scores: {e}"))?;
    for path in paths {
        if let Ok((authority, hub)) = stmt.query_row(params![path], |r| {
            Ok((r.get::<_, f64>(0)?, r.get::<_, f64>(1)?))
        }) {
            let boost = authority / (1.0 + hub);
            let pin = peer_in.get(path.as_str()).copied().unwrap_or(0);
            let pout = peer_out.get(path.as_str()).copied().unwrap_or(0);
            scores.insert(
                path.clone(),
                json!({
                    "authority": authority,
                    "hub": hub,
                    "boost": boost,
                    "peerIn": pin,
                    "peerOut": pout,
                }),
            );
        }
    }
    Ok(json!({
        "ready": true,
        "scores": Value::Object(scores),
    }))
}

// ---------------------------------------------------------------------------
// Seam Audit (`op: "seam_audit"`) — Exported Surface, Parallel Implementations
// (with EXP-06 co-wiring peers), & Composition/Auth Touches (supports pure-index
// `allowedFiles` + in-memory `overrides` without touching unstaged working tree!)
// ---------------------------------------------------------------------------

fn is_composition_or_auth_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    for seg in lower.split('/') {
        let stem = seg.split('.').next().unwrap_or(seg);
        if matches!(
            stem,
            "cmd" | "server" | "router" | "routes" | "route" | "middleware" | "middlewares"
                | "auth" | "authn" | "authz" | "authguard" | "bootstrap" | "wire" | "wiring"
                | "di" | "container" | "registry" | "composition" | "app" | "main"
                | "handler" | "handlers" | "plugin" | "plugins" | "guard" | "guards"
                | "policy" | "policies" | "session" | "kernel" | "module" | "modules"
                | "config" | "setup" | "init" | "http" | "grpc" | "api" | "gateway" | "proxy"
                | "cors"
        ) || stem.contains("router")
            || stem.contains("middleware")
            || stem.contains("auth")
            || stem.contains("bootstrap")
            || stem.contains("registry")
            || stem.contains("wiring")
            || stem.contains("server")
            || stem.starts_with("http")
            || stem.starts_with("grpc")
            || stem.starts_with("cors")
        {
            return true;
        }
    }
    false
}

fn seam_normalize_rel(raw: &str, canonical_root: &Path) -> String {
    let trimmed = raw.trim();
    if Path::new(trimmed).is_absolute() {
        rel_posix(Path::new(trimmed), canonical_root)
    } else {
        trimmed.trim_start_matches("./").replace('\\', "/")
    }
}

fn decl_priority_rank(kind: &str) -> u8 {
    match kind {
        "function" | "fn" | "def" => 0,
        "struct" | "class" | "interface" | "type" | "trait" | "enum" => 1,
        "method" => 2,
        _ => 3,
    }
}

fn distinguishing_impl_tokens(name: &str, abstraction: &str) -> Vec<String> {
    // Split PascalCase/camelCase/snake_case tokens and strip generic abstraction suffixes
    let mut tokens = Vec::new();
    let abs_lower = abstraction.to_ascii_lowercase();
    let mut cur = String::new();
    for ch in name.chars() {
        if ch == '_' || ch == '-' {
            if !cur.is_empty() {
                tokens.push(cur.to_ascii_lowercase());
                cur.clear();
            }
        } else if ch.is_ascii_uppercase() && !cur.is_empty() && cur.chars().last().is_some_and(|c| c.is_ascii_lowercase()) {
            tokens.push(cur.to_ascii_lowercase());
            cur.clear();
            cur.push(ch);
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        tokens.push(cur.to_ascii_lowercase());
    }
    tokens
        .into_iter()
        .filter(|t| {
            t.len() >= 3
                && *t != abs_lower
                && !matches!(
                    t.as_str(),
                    "impl" | "base" | "default" | "store" | "client" | "server" | "handler"
                        | "service" | "provider" | "adapter" | "backend" | "driver" | "engine"
                )
        })
        .collect()
}

fn rust_extract_path_attr_value(attr_txt: &str) -> Option<String> {
    let compact = attr_txt.trim();
    let idx = compact.find("path")?;
    let rest = compact[idx + 4..].trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    let val = rest[..end].trim();
    if val.is_empty() {
        None
    } else {
        Some(val.replace('\\', "/"))
    }
}

fn rust_cfg_test_info(content: &str) -> (Vec<(u32, u32)>, Vec<(Vec<String>, Option<String>)>) {
    if !content.contains("test") {
        return (Vec::new(), Vec::new());
    }
    let Some(grammar) = outline_language(Lang::Rust) else {
        return (Vec::new(), Vec::new());
    };
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return (Vec::new(), Vec::new());
    }
    let Some(tree) = parser.parse(content, None) else {
        return (Vec::new(), Vec::new());
    };
    let bytes = content.as_bytes();
    let mut spans = Vec::new();
    let mut out_of_line_mods: Vec<(Vec<String>, Option<String>)> = Vec::new();
    let mut mod_stack: Vec<String> = Vec::new();
    fn visit(
        node: tree_sitter::Node,
        bytes: &[u8],
        in_cfg_test: bool,
        mod_stack: &mut Vec<String>,
        spans: &mut Vec<(u32, u32)>,
        out_of_line_mods: &mut Vec<(Vec<String>, Option<String>)>,
    ) {
        let mut cursor = node.walk();
        let children: Vec<tree_sitter::Node> = node.children(&mut cursor).collect();
        let mut pending_test_attr = false;
        let mut pending_path_attr: Option<String> = None;
        for child in children {
            match child.kind() {
                "attribute_item" => {
                    let txt = text_of(child, bytes);
                    let compact: String = txt.chars().filter(|c| !c.is_whitespace()).collect();
                    if compact.contains("cfg(test)")
                        || compact.contains("cfg(all(test")
                        || compact.contains("cfg(any(test")
                        || compact == "#[test]"
                        || compact.ends_with("::test]")
                        || compact.contains("::test(")
                    {
                        pending_test_attr = true;
                    }
                    if let Some(p) = rust_extract_path_attr_value(txt) {
                        pending_path_attr = Some(p);
                    }
                }
                "line_comment" | "block_comment" => {}
                "mod_item" => {
                    let item_is_test = in_cfg_test || pending_test_attr;
                    let mod_name = child
                        .child_by_field_name("name")
                        .map(|n| text_of(n, bytes).to_string())
                        .unwrap_or_default();
                    let path_attr = pending_path_attr.take();
                    if pending_test_attr {
                        let s = child.start_position().row as u32 + 1;
                        let e = child.end_position().row as u32 + 1;
                        spans.push((s, e));
                    }
                    pending_test_attr = false;
                    if let Some(body) = child.child_by_field_name("body") {
                        if !mod_name.is_empty() {
                            mod_stack.push(mod_name);
                        }
                        visit(body, bytes, item_is_test, mod_stack, spans, out_of_line_mods);
                        if !mod_stack.is_empty() && child.child_by_field_name("name").is_some() {
                            mod_stack.pop();
                        }
                    } else if item_is_test && !mod_name.is_empty() {
                        let mut segs = mod_stack.clone();
                        segs.push(mod_name);
                        out_of_line_mods.push((segs, path_attr));
                    }
                }
                "function_item" | "impl_item" => {
                    pending_path_attr = None;
                    if pending_test_attr {
                        let s = child.start_position().row as u32 + 1;
                        let e = child.end_position().row as u32 + 1;
                        spans.push((s, e));
                        pending_test_attr = false;
                    } else if let Some(body) = child.child_by_field_name("body") {
                        visit(body, bytes, in_cfg_test, mod_stack, spans, out_of_line_mods);
                    }
                }
                _ => {
                    pending_test_attr = false;
                    pending_path_attr = None;
                    if child.named_child_count() > 0 {
                        visit(child, bytes, in_cfg_test, mod_stack, spans, out_of_line_mods);
                    }
                }
            }
        }
    }
    visit(
        tree.root_node(),
        bytes,
        false,
        &mut mod_stack,
        &mut spans,
        &mut out_of_line_mods,
    );
    (spans, out_of_line_mods)
}

fn rust_cfg_test_spans(content: &str) -> Vec<(u32, u32)> {
    rust_cfg_test_info(content).0
}

fn rust_resolve_out_of_line_mod_targets(
    parent_rel: &str,
    mod_segments: &[String],
    path_attr: Option<&str>,
) -> Vec<String> {
    let (dir, fname) = parent_rel.rsplit_once('/').unwrap_or(("", parent_rel));
    let is_mod_root = matches!(fname, "lib.rs" | "main.rs" | "mod.rs");
    let base = if is_mod_root {
        dir.to_string()
    } else {
        let stem = fname.strip_suffix(".rs").unwrap_or(fname);
        if dir.is_empty() {
            stem.to_string()
        } else {
            format!("{dir}/{stem}")
        }
    };
    let mut out = Vec::new();
    if let Some(p) = path_attr {
        let clean_p = p.trim_start_matches("./");
        if !clean_p.is_empty() {
            let dir_base = if is_mod_root || mod_segments.len() <= 1 {
                dir
            } else {
                base.as_str()
            };
            let joined = if dir_base.is_empty() {
                clean_p.to_string()
            } else {
                format!("{dir_base}/{clean_p}")
            };
            out.push(joined);
        }
        return out;
    }
    if mod_segments.is_empty() {
        return out;
    }
    let rel_mod = mod_segments.join("/");
    let prefix = if base.is_empty() {
        rel_mod
    } else {
        format!("{base}/{rel_mod}")
    };
    out.push(format!("{prefix}.rs"));
    out.push(format!("{prefix}/mod.rs"));
    out.push(format!("{prefix}/"));
    out
}

fn query_seam_audit(
    conn: &Connection,
    canonical_root: &Path,
    resolver: Option<&ModuleResolver>,
    args: &Value,
) -> Result<Value, String> {
    struct ChangedEntry {
        path: String,
        status: String,
        ranges: Vec<(u32, u32)>,
        prior_symbols: HashSet<String>,
    }

    let mut changed_entries: Vec<ChangedEntry> = Vec::new();
    if let Some(arr) = args.get("changedFiles").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let p = seam_normalize_rel(s, canonical_root);
                if !p.is_empty() {
                    changed_entries.push(ChangedEntry {
                        path: p,
                        status: "M".into(),
                        ranges: Vec::new(),
                        prior_symbols: HashSet::new(),
                    });
                }
            } else if let Some(obj) = item.as_object() {
                if let Some(raw_p) = obj.get("path").and_then(Value::as_str) {
                    let p = seam_normalize_rel(raw_p, canonical_root);
                    if p.is_empty() {
                        continue;
                    }
                    let status = obj
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("M")
                        .to_string();
                    let mut ranges = Vec::new();
                    if let Some(rarr) = obj.get("ranges").and_then(Value::as_array) {
                        for r in rarr {
                            if let Some(pair) = r.as_array() {
                                if pair.len() >= 2 {
                                    if let (Some(a), Some(b)) = (pair[0].as_u64(), pair[1].as_u64()) {
                                        ranges.push((a as u32, b as u32));
                                    }
                                }
                            }
                        }
                    }
                    let prior_symbols: HashSet<String> = obj
                        .get("priorSymbols")
                        .and_then(Value::as_array)
                        .map(|pa| {
                            pa.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    changed_entries.push(ChangedEntry {
                        path: p,
                        status,
                        ranges,
                        prior_symbols,
                    });
                }
            }
        }
    }

    let allowed_files: Option<HashSet<String>> = args
        .get("allowedFiles")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| seam_normalize_rel(s, canonical_root))
                .filter(|s| !s.is_empty())
                .collect()
        });
    let is_allowed = |rel: &str| -> bool {
        allowed_files
            .as_ref()
            .map_or(true, |set| set.contains(rel))
    };

    let max_decls_per_file = args
        .get("maxDeclsPerFile")
        .and_then(Value::as_u64)
        .unwrap_or(48)
        .clamp(1, 200) as usize;

    // Parse optional in-memory `overrides` (accepts `{ [path]: content | null }` AND `Array<{ path, content: string | null }>`; `null` tombstones deleted/moved files!)
    let raw_overrides = parse_graph_overrides(args, canonical_root);

    // In-memory extraction for overridden files (zero disk/SQLite mutation!)
    let mut override_extracts: HashMap<String, FileExtract> = HashMap::new();
    let mut override_edges: Vec<EdgeRecord> = Vec::new();
    let mut override_node_meta: HashMap<String, (String, String, u32)> = HashMap::new();
    if !raw_overrides.is_empty() {
        let local_resolver;
        let res_ref = match resolver {
            Some(r) => r,
            None => {
                local_resolver = ModuleResolver::new(canonical_root);
                &local_resolver
            }
        };
        let js_resolver = res_ref.get(canonical_root);
        let go_mods = GoModMap::scan(canonical_root, &[]);
        for (rel, content_opt) in &raw_overrides {
            if !is_allowed(rel) {
                continue;
            }
            let Some(content) = content_opt else {
                continue;
            };
            let abs = canonical_root.join(rel);
            if let Some(ext) = extract_bytes_graph(
                &abs,
                rel,
                content.as_bytes(),
                canonical_root,
                0,
                content.len() as i64,
                &js_resolver,
                &go_mods,
            ) {
                for n in &ext.nodes {
                    override_node_meta.insert(
                        n.id.clone(),
                        (n.kind.clone(), n.name.clone(), n.start_line),
                    );
                }
                override_extracts.insert(rel.clone(), ext);
            }
        }
        if let Ok(mut catalog) = SymbolCatalog::load(conn) {
            // Evict stale SQLite entries for overridden and disallowed files before inserting overrides!
            catalog
                .by_file
                .retain(|f, _| !raw_overrides.contains_key(f) && is_allowed(f));
            catalog
                .all_files
                .retain(|f| !raw_overrides.contains_key(f) && is_allowed(f));
            catalog
                .file_pkg
                .retain(|f, _| !raw_overrides.contains_key(f) && is_allowed(f));
            catalog
                .file_role
                .retain(|f, _| !raw_overrides.contains_key(f) && is_allowed(f));
            catalog
                .reexports
                .retain(|f, _| !raw_overrides.contains_key(f) && is_allowed(f));
            for list in catalog.by_name.values_mut() {
                list.retain(|e| !raw_overrides.contains_key(&e.file_path) && is_allowed(&e.file_path));
            }
            for list in catalog.by_recv_member.values_mut() {
                list.retain(|e| !raw_overrides.contains_key(&e.file_path) && is_allowed(&e.file_path));
            }
            for list in catalog.go_dir_files.values_mut() {
                list.retain(|f| !raw_overrides.contains_key(f) && is_allowed(f));
            }

            // Overlay overridden files' nodes, reexports, and Go dir memberships into the temporary catalog
            let mut any_go_override = false;
            for (rel, ext) in &override_extracts {
                catalog.all_files.insert(rel.clone());
                catalog.file_pkg.insert(rel.clone(), ext.package_key.clone());
                catalog.file_role.insert(rel.clone(), ext.role.to_string());
                if rel.ends_with(".go") {
                    any_go_override = true;
                    if !rel.ends_with("_test.go") {
                        let dir = rel.rsplit_once('/').map_or("", |(d, _)| d).to_string();
                        let list = catalog.go_dir_files.entry(dir).or_default();
                        if !list.contains(rel) {
                            list.push(rel.clone());
                            list.sort();
                        }
                    }
                }
                for r in &ext.raw_refs {
                    if matches!(r.ref_kind.as_str(), "reexport" | "type_reexport") && !r.target_hint.is_empty() {
                        catalog.reexports.entry(rel.clone()).or_default().push((
                            r.alias.clone(),
                            r.target_name.clone(),
                            r.target_hint.clone(),
                        ));
                    }
                }
                let mut f_entries = Vec::with_capacity(ext.nodes.len());
                for n in &ext.nodes {
                    let entry = SymbolIndexEntry {
                        id: n.id.clone(),
                        file_path: n.file_path.clone(),
                        kind: n.kind.clone(),
                        name: n.name.clone(),
                        receiver_type: n.receiver_type.clone(),
                        signature: n.signature.clone(),
                        is_exported: n.is_exported,
                    };
                    if let Some(ref recv) = entry.receiver_type {
                        catalog
                            .by_recv_member
                            .entry((recv.clone(), entry.name.clone()))
                            .or_default()
                            .push(entry.clone());
                    }
                    catalog
                        .by_name
                        .entry(entry.name.clone())
                        .or_default()
                        .push(entry.clone());
                    f_entries.push(entry);
                }
                catalog.by_file.insert(rel.clone(), f_entries);
            }
            for ext in override_extracts.values() {
                resolve_file_refs(&ext.rel_path, &ext.raw_refs, &catalog, &mut override_edges);
            }
            if any_go_override || raw_overrides.keys().any(|k| k.ends_with(".go")) {
                for e in compute_go_structural_implements(&catalog) {
                    if (raw_overrides.contains_key(&e.source_file)
                        || raw_overrides.contains_key(&e.target_file))
                        && is_allowed(&e.source_file)
                        && is_allowed(&e.target_file)
                    {
                        override_edges.push(e);
                    }
                }
            }
        }
    }

    // Load file roles & packages once (excluding stale SQLite rows for overridden/disallowed files)
    let mut file_role: HashMap<String, String> = HashMap::new();
    let mut file_pkg: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, role, package_key FROM files")
            .map_err(|e| format!("seam files: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        }) {
            for (p, role, pkg) in rows.flatten() {
                if raw_overrides.contains_key(&p) || !is_allowed(&p) {
                    continue;
                }
                file_role.insert(p.clone(), role);
                file_pkg.insert(p, pkg);
            }
        };
    }
    for (rel, ext) in &override_extracts {
        file_role.insert(rel.clone(), ext.role.to_string());
        file_pkg.insert(rel.clone(), ext.package_key.clone());
    }

    // Propagate out-of-line Rust `#[cfg(test)] mod <name>;` declarations so `<name>.rs` and
    // `<name>/mod.rs` (plus nested submodules) are classified as `"test"` even when their filename
    // lacks "test"! Pre-populate `rs_cfg_test_cache` during the same pass to avoid re-parsing.
    let mut rs_cfg_test_cache: HashMap<String, Vec<(u32, u32)>> = HashMap::new();
    {
        let rs_files: Vec<String> = file_role
            .keys()
            .filter(|p| p.ends_with(".rs"))
            .cloned()
            .collect();
        let mut test_exact: HashSet<String> = HashSet::new();
        let mut test_prefixes: Vec<String> = Vec::new();
        for rs_rel in &rs_files {
            let content_opt = if let Some(Some(ov)) = raw_overrides.get(rs_rel) {
                Some(ov.clone())
            } else {
                std::fs::read_to_string(canonical_root.join(rs_rel)).ok()
            };
            let Some(txt) = content_opt else {
                continue;
            };
            if !txt.contains("test") {
                rs_cfg_test_cache.insert(rs_rel.clone(), Vec::new());
                continue;
            }
            let (spans, out_of_line) = rust_cfg_test_info(&txt);
            rs_cfg_test_cache.insert(rs_rel.clone(), spans);
            for (segs, path_attr) in out_of_line {
                for target in
                    rust_resolve_out_of_line_mod_targets(rs_rel, &segs, path_attr.as_deref())
                {
                    if target.ends_with('/') {
                        test_prefixes.push(target);
                    } else {
                        test_exact.insert(target);
                    }
                }
            }
        }
        if !test_exact.is_empty() || !test_prefixes.is_empty() {
            for (path, role) in file_role.iter_mut() {
                if !path.ends_with(".rs") {
                    continue;
                }
                if test_exact.contains(path)
                    || test_prefixes.iter().any(|pre| path.starts_with(pre.as_str()))
                {
                    *role = "test".to_string();
                }
            }
            for exact in test_exact {
                file_role.entry(exact).or_insert_with(|| "test".to_string());
            }
        }
    }

    let role_of = |rel: &str| -> &str {
        file_role
            .get(rel)
            .map(String::as_str)
            .unwrap_or_else(|| classify_file_role(rel, &[]))
    };

    let changed_set: HashSet<String> = changed_entries
        .iter()
        .filter(|c| c.status != "D")
        .map(|c| c.path.clone())
        .collect();

    // -----------------------------------------------------------------------
    // 1. Exported Surface (prod vs. test reachability including `value_ref`!)
    // -----------------------------------------------------------------------
    let mut exported_surface: Vec<Value> = Vec::new();
    let mut edge_callers_stmt = conn
        .prepare(
            "SELECT e.source_file, e.source_id, e.line, e.kind, e.target_id, e.target_symbol
             FROM edges e
             WHERE e.target_file = ?1
               AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access', 'implements', 'embeds')
             ORDER BY e.line ASC",
        )
        .map_err(|e| format!("seam surface callers: {e}"))?;
    let mut decls_stmt = conn
        .prepare(
            "SELECT id, kind, name, qualified_name, start_line, end_line
             FROM nodes
             WHERE file_path = ?1 AND is_exported = 1 AND kind != 'field'
             ORDER BY start_line ASC",
        )
        .map_err(|e| format!("seam surface decls: {e}"))?;
    let mut get_rs_cfg_test_spans = |rel: &str| -> Vec<(u32, u32)> {
        if !rel.ends_with(".rs") {
            return Vec::new();
        }
        if let Some(cached) = rs_cfg_test_cache.get(rel) {
            return cached.clone();
        }
        let spans = if let Some(Some(ov)) = raw_overrides.get(rel) {
            rust_cfg_test_spans(ov)
        } else if let Ok(txt) = std::fs::read_to_string(canonical_root.join(rel)) {
            rust_cfg_test_spans(&txt)
        } else {
            Vec::new()
        };
        rs_cfg_test_cache.insert(rel.to_string(), spans.clone());
        spans
    };

    for entry in &changed_entries {
        if entry.status == "D" || !is_allowed(&entry.path) {
            continue;
        }
        let frole = role_of(&entry.path);
        if matches!(frole, "test" | "mock" | "generated" | "doc") {
            continue;
        }
        let is_new = entry.status == "A" || entry.status == "?";
        let entry_cfg_test_spans = get_rs_cfg_test_spans(&entry.path);

        // Collect exported decls from override extract OR SQLite (never leak stale SQLite for overridden paths!)
        let mut decls: Vec<(String, String, String, String, u32, u32)> = Vec::new();
        let mut prior_sqlite_names: HashSet<String> = HashSet::new();
        if raw_overrides.contains_key(&entry.path) {
            if let Ok(rows) = decls_stmt.query_map(params![entry.path], |r| {
                Ok((r.get::<_, String>(2)?, r.get::<_, String>(3)?))
            }) {
                for (nm, qn) in rows.flatten() {
                    prior_sqlite_names.insert(nm);
                    prior_sqlite_names.insert(qn);
                }
            }
            if let Some(ext) = override_extracts.get(&entry.path) {
                for n in &ext.nodes {
                    if n.is_exported && n.kind != "field" {
                        decls.push((
                            n.id.clone(),
                            n.kind.clone(),
                            n.name.clone(),
                            n.qualified_name.clone(),
                            n.start_line,
                            n.end_line,
                        ));
                    }
                }
            }
        } else if let Ok(rows) = decls_stmt.query_map(params![entry.path], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)? as u32,
                r.get::<_, i64>(5)? as u32,
            ))
        }) {
            decls.extend(rows.flatten());
        }
        // Skip declarations defined inside inline Rust `#[cfg(test)]` modules
        if !entry_cfg_test_spans.is_empty() {
            decls.retain(|(_, _, _, _, s, _)| {
                !entry_cfg_test_spans.iter().any(|&(ts, te)| *s >= ts && *s <= te)
            });
        }
        if !is_new && !entry.ranges.is_empty() {
            decls.retain(|(_, _, _, _, s, e)| {
                entry.ranges.iter().any(|&(rs, re)| *s <= re && *e >= rs)
            });
        }
        decls.sort_by(|a, b| {
            decl_priority_rank(&a.1)
                .cmp(&decl_priority_rank(&b.1))
                .then_with(|| a.4.cmp(&b.4))
        });
        decls.truncate(max_decls_per_file);
        if decls.is_empty() {
            continue;
        }

        // Gather all incoming edges targeting `entry.path` (SQLite minus overridden sources + override_edges; includes same-file distinct callers!)
        let mut incoming: Vec<(String, String, u32, String, String)> = Vec::new();
        if let Ok(rows) = edge_callers_stmt.query_map(params![entry.path], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u32,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        }) {
            for (sf, sid, line, tid, tsym) in rows.flatten() {
                if raw_overrides.contains_key(&sf) || !is_allowed(&sf) {
                    continue;
                }
                incoming.push((sf, sid, line, tid, tsym));
            }
        }
        for oe in &override_edges {
            if oe.target_file == entry.path
                && is_allowed(&oe.source_file)
                && matches!(
                    oe.kind.as_str(),
                    "calls" | "value_ref" | "type_ref" | "field_access" | "implements" | "embeds"
                )
            {
                incoming.push((
                    oe.source_file.clone(),
                    oe.source_id.clone(),
                    oe.line,
                    oe.target_id.clone(),
                    oe.target_symbol.clone(),
                ));
            }
        }

        for (nid, kind, name, qname, start_line, end_line) in decls {
            let mut prod_files: HashMap<String, u32> = HashMap::new();
            let mut test_files: HashMap<String, u32> = HashMap::new();
            for (sf, sid, line, tid, tsym) in &incoming {
                // Exclude self-recursion / edges originating inside the declaration itself
                if *sid == nid {
                    continue;
                }
                if *sf == entry.path && *line >= start_line && *line <= end_line {
                    continue;
                }
                let matches_sym = *tid == nid
                    || *tsym == name
                    || *tsym == qname
                    || tsym.rsplit_once('.').is_some_and(|(_, m)| m == name)
                    || tsym.rsplit_once("::").is_some_and(|(_, m)| m == name);
                if !matches_sym {
                    continue;
                }
                let srole = role_of(sf);
                let in_cfg_test = sf.ends_with(".rs")
                    && get_rs_cfg_test_spans(sf)
                        .iter()
                        .any(|&(ts, te)| *line >= ts && *line <= te);
                if matches!(srole, "test" | "mock") || in_cfg_test {
                    test_files.entry(sf.clone()).or_insert(*line);
                } else {
                    prod_files.entry(sf.clone()).or_insert(*line);
                }
            }
            let mut prod_list: Vec<(String, u32)> = prod_files.into_iter().collect();
            prod_list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            let mut test_list: Vec<(String, u32)> = test_files.into_iter().collect();
            test_list.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

            let prod_callers = prod_list.len();
            let test_callers = test_list.len();
            let callers_total = prod_callers + test_callers;
            let sample_prod: Vec<String> = prod_list
                .iter()
                .take(3)
                .map(|(p, l)| format!("{p}:{l}"))
                .collect();
            let sample_test: Vec<String> = test_list
                .iter()
                .take(3)
                .map(|(p, l)| format!("{p}:{l}"))
                .collect();
            let mut sample_callers: Vec<String> = sample_prod.clone();
            for s in &sample_test {
                if sample_callers.len() >= 3 {
                    break;
                }
                sample_callers.push(s.clone());
            }
            let existed_before = entry.prior_symbols.contains(&name)
                || entry.prior_symbols.contains(&qname)
                || prior_sqlite_names.contains(&name)
                || prior_sqlite_names.contains(&qname);
            let change = if is_new
                || (!existed_before
                    && entry
                        .ranges
                        .iter()
                        .any(|&(rs, re)| start_line >= rs && start_line <= re))
            {
                "added"
            } else {
                "modified"
            };
            exported_surface.push(json!({
                "path": entry.path,
                "symbol": qname,
                "matchName": name,
                "kind": kind,
                "line": start_line,
                "startLine": start_line,
                "endLine": end_line,
                "change": change,
                "callersTotal": callers_total,
                "prodCallers": prod_callers,
                "testCallers": test_callers,
                "sampleCallers": sample_callers,
                "sampleProdCallers": sample_prod,
                "sampleTestCallers": sample_test,
            }));
        }
    }

    // -----------------------------------------------------------------------
    // 2. Parallel Implementations (Go interfaces, Go embedded structs, TS
    //    interfaces & base classes, Rust traits) + EXP-06 co-wiring peers
    // -----------------------------------------------------------------------
    // Build Go multi-file receiver method set map: (package_key, receiver_type) -> set of file paths
    // (strictly excluding stale SQLite rows for overridden/disallowed files, then overlaying override_extracts!)
    let mut go_recv_files: HashMap<(String, String), HashSet<String>> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT file_path, receiver_type FROM nodes WHERE kind = 'method' AND receiver_type IS NOT NULL AND file_path LIKE '%.go'")
            .map_err(|e| format!("seam go recv files: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for (fp, recv) in rows.flatten() {
                if raw_overrides.contains_key(&fp) || !is_allowed(&fp) {
                    continue;
                }
                let pkg = file_pkg.get(&fp).cloned().unwrap_or_default();
                go_recv_files.entry((pkg, recv)).or_default().insert(fp);
            }
        };
    }
    for (rel, ext) in &override_extracts {
        if !rel.ends_with(".go") || !is_allowed(rel) {
            continue;
        }
        for n in &ext.nodes {
            if n.kind == "method" {
                if let Some(ref recv) = n.receiver_type {
                    go_recv_files
                        .entry((ext.package_key.clone(), recv.clone()))
                        .or_default()
                        .insert(rel.clone());
                }
            }
        }
    }

    struct ImplMember {
        name: String,
        node_id: String,
        path: String,
        all_files: Vec<String>,
        line: u32,
        touched: bool,
    }
    struct ParallelGroup {
        abstraction: String,
        kind: &'static str,
        defined_in: String,
        line: u32,
        def_touched: bool,
        implementers: Vec<ImplMember>,
    }

    let mut groups_map: HashMap<(String, String, &'static str), ParallelGroup> = HashMap::new();

    let lookup_node_meta = |node_id: &str| -> (String, String, u32) {
        if let Some(meta) = override_node_meta.get(node_id) {
            return meta.clone();
        }
        conn.query_row(
            "SELECT kind, name, start_line FROM nodes WHERE id = ?1",
            params![node_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as u32,
                ))
            },
        )
        .unwrap_or_else(|_| (String::new(), String::new(), 1))
    };

    let push_impl_edge = |groups_map: &mut HashMap<(String, String, &'static str), ParallelGroup>,
                          sid: String,
                          sfile: String,
                          tfile: String,
                          tsym: String,
                          sline: u32,
                          conf: f64,
                          tkind: String,
                          tline: u32,
                          sname: String| {
        if !is_allowed(&sfile) || !is_allowed(&tfile) {
            return;
        }
        if matches!(role_of(&sfile), "test" | "mock" | "generated") {
            return;
        }
        let def_touched = changed_set.contains(&tfile);
        // Keep 1-method stdlib interfaces (confidence ~0.55) ONLY if their definition file is touched!
        if conf < 0.7 && !def_touched {
            return;
        }
        let group_kind: &'static str = if tfile.ends_with(".go") {
            "go_interface"
        } else if tfile.ends_with(".rs") {
            "rust_trait"
        } else if tkind == "class" {
            "ts_base_class"
        } else {
            "ts_interface"
        };
        let impl_name = if !sname.is_empty() {
            sname
        } else {
            node_display_symbol(&sid).unwrap_or_default()
        };
        let mut all_files_set: HashSet<String> = HashSet::new();
        all_files_set.insert(sfile.clone());
        if sfile.ends_with(".go") && !impl_name.is_empty() {
            let pkg = file_pkg.get(&sfile).cloned().unwrap_or_default();
            if let Some(extra) = go_recv_files.get(&(pkg, impl_name.clone())) {
                for f in extra {
                    all_files_set.insert(f.clone());
                }
            }
        }
        let mut all_files: Vec<String> = all_files_set.into_iter().collect();
        all_files.sort();
        let touched = all_files.iter().any(|f| changed_set.contains(f));
        let abs_name = if !tsym.is_empty() {
            tsym
        } else {
            "Unknown".to_string()
        };
        let g = groups_map
            .entry((tfile.clone(), abs_name.clone(), group_kind))
            .or_insert_with(|| ParallelGroup {
                abstraction: abs_name,
                kind: group_kind,
                defined_in: tfile,
                line: tline,
                def_touched,
                implementers: Vec::new(),
            });
        if !g.implementers.iter().any(|m| m.path == sfile && m.name == impl_name) {
            g.implementers.push(ImplMember {
                name: impl_name,
                node_id: sid,
                path: sfile,
                all_files,
                line: sline,
                touched,
            });
        }
    };

    // 2A & 2C & Rust: `implements` edges (SQLite minus overridden sources + override_edges!)
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.source_id, e.source_file, e.target_id, e.target_file, e.target_symbol, e.line, e.confidence,
                        COALESCE(tn.kind, ''), COALESCE(tn.start_line, 1), COALESCE(sn.name, '')
                 FROM edges e
                 LEFT JOIN nodes tn ON tn.id = e.target_id
                 LEFT JOIN nodes sn ON sn.id = e.source_id
                 WHERE e.kind = 'implements'",
            )
            .map_err(|e| format!("seam implements: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)? as u32,
                r.get::<_, f64>(6)?,
                r.get::<_, String>(7)?,
                r.get::<_, i64>(8)? as u32,
                r.get::<_, String>(9)?,
            ))
        }) {
            for (sid, sfile, _tid, tfile, tsym, sline, conf, mut tkind, mut tline, sname) in rows.flatten() {
                if raw_overrides.contains_key(&sfile) || !is_allowed(&sfile) || !is_allowed(&tfile) {
                    continue;
                }
                if raw_overrides.contains_key(&tfile) {
                    if tfile.ends_with(".go") {
                        continue;
                    }
                    let Some(ext) = override_extracts.get(&tfile) else {
                        continue;
                    };
                    let Some(tnode) = ext.nodes.iter().find(|n| n.name == tsym || n.qualified_name == tsym) else {
                        continue;
                    };
                    tkind = tnode.kind.clone();
                    tline = tnode.start_line;
                }
                push_impl_edge(
                    &mut groups_map,
                    sid,
                    sfile,
                    tfile,
                    tsym,
                    sline,
                    conf,
                    tkind,
                    tline,
                    sname,
                );
            }
        };
    }
    for oe in &override_edges {
        if oe.kind != "implements" {
            continue;
        }
        let (tkind, _tname, tline) = lookup_node_meta(&oe.target_id);
        let (_skind, sname, _sstart) = lookup_node_meta(&oe.source_id);
        push_impl_edge(
            &mut groups_map,
            oe.source_id.clone(),
            oe.source_file.clone(),
            oe.target_file.clone(),
            oe.target_symbol.clone(),
            oe.line,
            oe.confidence as f64,
            tkind,
            tline,
            sname,
        );
    }

    let push_embed_edge = |groups_map: &mut HashMap<(String, String, &'static str), ParallelGroup>,
                           sid: String,
                           sfile: String,
                           tfile: String,
                           tsym: String,
                           sline: u32,
                           tline: u32,
                           sname: String| {
        if !is_allowed(&sfile) || !is_allowed(&tfile) {
            return;
        }
        if matches!(role_of(&sfile), "test" | "mock" | "generated") {
            return;
        }
        let impl_name = if !sname.is_empty() {
            sname
        } else {
            node_display_symbol(&sid).unwrap_or_default()
        };
        // Base struct is touched if its file OR any sibling receiver-method file in its Go package is changed!
        let base_pkg = file_pkg.get(&tfile).cloned().unwrap_or_default();
        let base_touched = changed_set.contains(&tfile)
            || go_recv_files
                .get(&(base_pkg, tsym.clone()))
                .is_some_and(|fs| fs.iter().any(|f| changed_set.contains(f)));
        let mut all_files_set: HashSet<String> = HashSet::new();
        all_files_set.insert(sfile.clone());
        if sfile.ends_with(".go") && !impl_name.is_empty() {
            let pkg = file_pkg.get(&sfile).cloned().unwrap_or_default();
            if let Some(extra) = go_recv_files.get(&(pkg, impl_name.clone())) {
                for f in extra {
                    all_files_set.insert(f.clone());
                }
            }
        }
        let mut all_files: Vec<String> = all_files_set.into_iter().collect();
        all_files.sort();
        let touched = all_files.iter().any(|f| changed_set.contains(f));
        let g = groups_map
            .entry((tfile.clone(), tsym.clone(), "go_embedded_struct"))
            .or_insert_with(|| ParallelGroup {
                abstraction: tsym,
                kind: "go_embedded_struct",
                defined_in: tfile,
                line: tline,
                def_touched: base_touched,
                implementers: Vec::new(),
            });
        if !g.implementers.iter().any(|m| m.path == sfile && m.name == impl_name) {
            g.implementers.push(ImplMember {
                name: impl_name,
                node_id: sid,
                path: sfile,
                all_files,
                line: sline,
                touched,
            });
        }
    };

    // 2B: Go embedded structs (`kind = 'embeds'`, SQLite minus overridden sources + override_edges!)
    {
        let mut stmt = conn
            .prepare(
                "SELECT e.source_id, e.source_file, e.target_id, e.target_file, e.target_symbol, e.line,
                        COALESCE(tn.start_line, 1), COALESCE(sn.name, '')
                 FROM edges e
                 LEFT JOIN nodes tn ON tn.id = e.target_id
                 LEFT JOIN nodes sn ON sn.id = e.source_id
                 WHERE e.kind = 'embeds'",
            )
            .map_err(|e| format!("seam embeds: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)? as u32,
                r.get::<_, i64>(6)? as u32,
                r.get::<_, String>(7)?,
            ))
        }) {
            for (sid, sfile, _tid, tfile, tsym, sline, mut tline, sname) in rows.flatten() {
                if raw_overrides.contains_key(&sfile) || !is_allowed(&sfile) || !is_allowed(&tfile) {
                    continue;
                }
                if raw_overrides.contains_key(&tfile) {
                    let Some(ext) = override_extracts.get(&tfile) else {
                        continue;
                    };
                    let Some(tnode) = ext.nodes.iter().find(|n| n.name == tsym || n.qualified_name == tsym) else {
                        continue;
                    };
                    tline = tnode.start_line;
                }
                push_embed_edge(&mut groups_map, sid, sfile, tfile, tsym, sline, tline, sname);
            }
        };
    }
    for oe in &override_edges {
        if oe.kind != "embeds" {
            continue;
        }
        let (_tkind, _tname, tline) = lookup_node_meta(&oe.target_id);
        let (_skind, sname, _sstart) = lookup_node_meta(&oe.source_id);
        push_embed_edge(
            &mut groups_map,
            oe.source_id.clone(),
            oe.source_file.clone(),
            oe.target_file.clone(),
            oe.target_symbol.clone(),
            oe.line,
            tline,
            sname,
        );
    }

    // Filter to touched groups & compute per-implementer callers + EXP-06 co-wiring peers!
    // Strictly exclude `e.kind = 'imports'` (and empty `target_symbol`) so bare Go package imports
    // NEVER falsely count as callers or cowiredPeers for unreferenced sibling implementations!
    let mut impl_caller_stmt = conn
        .prepare(
            "SELECT e.source_file, e.line, e.target_id, e.target_symbol
             FROM edges e
             WHERE e.target_file = ?1
               AND e.source_file != ?1
               AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access')",
        )
        .map_err(|e| format!("seam impl callers: {e}"))?;
    let mut token_edge_stmt = conn
        .prepare(
            "SELECT e.source_file, e.line
             FROM edges e
             WHERE LOWER(e.target_symbol) LIKE ?1
               AND e.kind IN ('calls', 'value_ref', 'type_ref', 'field_access')
             LIMIT 64",
        )
        .map_err(|e| format!("seam cowiring token edges: {e}"))?;

    let mut parallel_implementations: Vec<Value> = Vec::new();
    for mut g in groups_map.into_values() {
        let any_impl_touched = g.implementers.iter().any(|m| m.touched);
        let include = if g.kind == "go_embedded_struct" {
            (g.def_touched || any_impl_touched) && !g.implementers.is_empty()
        } else {
            (g.def_touched && !g.implementers.is_empty())
                || (any_impl_touched && g.implementers.len() >= 2)
        };
        if !include {
            continue;
        }
        g.implementers.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.name.cmp(&b.name)));

        let impl_file_set: HashSet<String> = g
            .implementers
            .iter()
            .flat_map(|m| m.all_files.iter().cloned())
            .collect();

        // Track co-wiring peers across sibling implementers (file -> (set of impl names, lines))
        let mut peer_map: HashMap<String, (HashSet<String>, Vec<u32>)> = HashMap::new();
        let mut impls_json: Vec<Value> = Vec::new();

        for m in &g.implementers {
            let mut prod_callers_set: HashSet<String> = HashSet::new();
            let mut test_callers_set: HashSet<String> = HashSet::new();
            let ctor_names = [
                format!("New{}", m.name),
                format!("new{}", m.name),
                format!("create{}", m.name),
                format!("Create{}", m.name),
                format!("make{}", m.name),
            ];
            let record_impl_caller = |sf: String,
                                      line: u32,
                                      tid: &str,
                                      tsym: &str,
                                      prod_callers_set: &mut HashSet<String>,
                                      test_callers_set: &mut HashSet<String>,
                                      peer_map: &mut HashMap<String, (HashSet<String>, Vec<u32>)>| {
                if !is_allowed(&sf) || m.all_files.contains(&sf) {
                    return;
                }
                let matches_impl = (!m.node_id.is_empty() && tid == m.node_id)
                    || (!tsym.is_empty()
                        && (tsym == m.name || ctor_names.iter().any(|c| c == tsym)));
                if !matches_impl {
                    return;
                }
                let srole = role_of(&sf);
                if matches!(srole, "test" | "mock") {
                    test_callers_set.insert(sf);
                } else {
                    prod_callers_set.insert(sf.clone());
                    if !impl_file_set.contains(&sf) && sf != g.defined_in {
                        let pe = peer_map
                            .entry(sf)
                            .or_insert_with(|| (HashSet::new(), Vec::new()));
                        pe.0.insert(m.name.clone());
                        if pe.1.len() < 8 && !pe.1.contains(&line) {
                            pe.1.push(line);
                        }
                    }
                }
            };
            for f in &m.all_files {
                if let Ok(rows) = impl_caller_stmt.query_map(params![f], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)? as u32,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                }) {
                    for (sf, line, tid, tsym) in rows.flatten() {
                        if raw_overrides.contains_key(&sf) {
                            continue;
                        }
                        record_impl_caller(
                            sf,
                            line,
                            &tid,
                            &tsym,
                            &mut prod_callers_set,
                            &mut test_callers_set,
                            &mut peer_map,
                        );
                    }
                }
            }
            for oe in &override_edges {
                if m.all_files.contains(&oe.target_file)
                    && matches!(
                        oe.kind.as_str(),
                        "calls" | "value_ref" | "type_ref" | "field_access"
                    )
                {
                    record_impl_caller(
                        oe.source_file.clone(),
                        oe.line,
                        &oe.target_id,
                        &oe.target_symbol,
                        &mut prod_callers_set,
                        &mut test_callers_set,
                        &mut peer_map,
                    );
                }
            }
            // EXP-06 distinguishing-name co-wiring peer probe (SQLite minus overridden + override_edges)
            for tok in distinguishing_impl_tokens(&m.name, &g.abstraction) {
                let like_pat = format!("%{tok}%");
                if let Ok(rows) = token_edge_stmt.query_map(params![like_pat], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u32))
                }) {
                    for (sf, line) in rows.flatten() {
                        if raw_overrides.contains_key(&sf)
                            || !is_allowed(&sf)
                            || impl_file_set.contains(&sf)
                            || sf == g.defined_in
                            || matches!(role_of(&sf), "test" | "mock" | "generated")
                        {
                            continue;
                        }
                        let pe = peer_map
                            .entry(sf)
                            .or_insert_with(|| (HashSet::new(), Vec::new()));
                        pe.0.insert(m.name.clone());
                        if pe.1.len() < 8 && !pe.1.contains(&line) {
                            pe.1.push(line);
                        }
                    }
                }
                for oe in &override_edges {
                    if !matches!(
                        oe.kind.as_str(),
                        "calls" | "value_ref" | "type_ref" | "field_access"
                    ) {
                        continue;
                    }
                    if !oe.target_symbol.to_ascii_lowercase().contains(&tok) {
                        continue;
                    }
                    if !is_allowed(&oe.source_file)
                        || impl_file_set.contains(&oe.source_file)
                        || oe.source_file == g.defined_in
                        || matches!(role_of(&oe.source_file), "test" | "mock" | "generated")
                    {
                        continue;
                    }
                    let pe = peer_map
                        .entry(oe.source_file.clone())
                        .or_insert_with(|| (HashSet::new(), Vec::new()));
                    pe.0.insert(m.name.clone());
                    if pe.1.len() < 8 && !pe.1.contains(&oe.line) {
                        pe.1.push(oe.line);
                    }
                }
            }

            impls_json.push(json!({
                "name": m.name,
                "path": m.path,
                "allFiles": m.all_files,
                "line": m.line,
                "touched": m.touched,
                "prodCallers": prod_callers_set.len(),
                "testCallers": test_callers_set.len(),
            }));
        }

        let mut cowired_peers: Vec<(String, Vec<String>, Vec<u32>)> = peer_map
            .into_iter()
            .filter(|(_, (sibs, _))| sibs.len() >= 2)
            .map(|(p, (sibs, mut lines))| {
                let mut s: Vec<String> = sibs.into_iter().collect();
                s.sort();
                lines.sort_unstable();
                (p, s, lines)
            })
            .collect();
        cowired_peers.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));
        cowired_peers.truncate(8);

        parallel_implementations.push(json!({
            "abstraction": g.abstraction,
            "kind": g.kind,
            "definedIn": g.defined_in,
            "line": g.line,
            "defTouched": g.def_touched,
            "implementers": impls_json,
            "cowiredPeers": cowired_peers.into_iter().map(|(p, sibs, lines)| json!({
                "path": p,
                "referencedSiblings": sibs.len(),
                "siblings": sibs,
                "lines": lines,
            })).collect::<Vec<_>>(),
        }));
    }

    // -----------------------------------------------------------------------
    // 3. Composition, Router & Auth/Middleware Touches (`touched` + `importingTouched`)
    //    (strictly excluding overridden SQLite rows and overlaying override_edges / override_extracts!)
    // -----------------------------------------------------------------------
    let mut touched_comp: Vec<String> = changed_set
        .iter()
        .filter(|p| {
            is_allowed(p)
                && !matches!(role_of(p), "test" | "mock" | "generated" | "doc")
                && is_composition_or_auth_path(p)
        })
        .cloned()
        .collect();
    touched_comp.sort();

    let mut importing_touched_set: HashSet<String> = HashSet::new();
    {
        let mut imp_stmt = conn
            .prepare(
                "SELECT DISTINCT e.source_file
                 FROM edges e
                 WHERE e.target_file = ?1
                   AND e.source_file != ?1
                  AND e.kind IN ('imports', 'type_import', 'calls', 'value_ref', 'type_ref', 'field_access')",
            )
            .map_err(|e| format!("seam importing touched: {e}"))?;
        for cf in &changed_set {
            if let Ok(rows) = imp_stmt.query_map(params![cf], |r| r.get::<_, String>(0)) {
                for sf in rows.flatten() {
                    if !raw_overrides.contains_key(&sf)
                        && !changed_set.contains(&sf)
                        && is_allowed(&sf)
                        && !matches!(role_of(&sf), "test" | "mock" | "generated" | "doc")
                        && is_composition_or_auth_path(&sf)
                    {
                        importing_touched_set.insert(sf);
                    }
                }
            }
        }
        for oe in &override_edges {
            if changed_set.contains(&oe.target_file)
                && oe.source_file != oe.target_file
                && matches!(
                    oe.kind.as_str(),
                    "imports" | "type_import" | "calls" | "value_ref" | "type_ref" | "field_access"
                )
                && !changed_set.contains(&oe.source_file)
                && is_allowed(&oe.source_file)
                && !matches!(role_of(&oe.source_file), "test" | "mock" | "generated" | "doc")
                && is_composition_or_auth_path(&oe.source_file)
            {
                importing_touched_set.insert(oe.source_file.clone());
            }
        }
        // Go package dir imports via `raw_refs` (`target_hint = 'godir:<changedGoDir>'`)
        let changed_go_dirs: HashSet<String> = changed_set
            .iter()
            .filter(|p| p.ends_with(".go"))
            .map(|p| p.rsplit_once('/').map_or("", |(d, _)| d).to_string())
            .collect();
        if !changed_go_dirs.is_empty() {
            let mut go_imp_stmt = conn
                .prepare(
                    "SELECT DISTINCT source_file FROM raw_refs WHERE ref_kind = 'import' AND target_hint = ?1",
                )
                .map_err(|e| format!("seam go importing touched: {e}"))?;
            for gdir in &changed_go_dirs {
                let hint = format!("godir:{gdir}");
                if let Ok(rows) = go_imp_stmt.query_map(params![hint], |r| r.get::<_, String>(0)) {
                    for sf in rows.flatten() {
                        if !raw_overrides.contains_key(&sf)
                            && !changed_set.contains(&sf)
                            && is_allowed(&sf)
                            && !matches!(role_of(&sf), "test" | "mock" | "generated" | "doc")
                            && is_composition_or_auth_path(&sf)
                        {
                            importing_touched_set.insert(sf);
                        }
                    }
                }
            }
            for (rel, ext) in &override_extracts {
                if changed_set.contains(rel)
                    || !is_allowed(rel)
                    || matches!(role_of(rel), "test" | "mock" | "generated" | "doc")
                    || !is_composition_or_auth_path(rel)
                {
                    continue;
                }
                if ext.raw_refs.iter().any(|r| {
                    r.ref_kind == "import"
                        && r.target_hint
                            .strip_prefix("godir:")
                            .is_some_and(|d| changed_go_dirs.contains(d))
                }) {
                    importing_touched_set.insert(rel.clone());
                }
            }
        }
    }
    let mut importing_touched: Vec<String> = importing_touched_set.into_iter().collect();
    importing_touched.sort();

    // Counterfactual broken-caller detection when overrides (or tombstones) remove/rename exported symbols or delete files
    let mut broken_callers: Vec<Value> = Vec::new();
    if !raw_overrides.is_empty() {
        let mut seen_broken: HashSet<(String, String, String)> = HashSet::new();
        for (rel, content_opt) in &raw_overrides {
            if !is_allowed(rel) {
                continue;
            }
            if content_opt.is_none() {
                // Tombstoned file: any non-overridden importer/caller still referencing this file is broken!
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT source_file, MIN(line), target_symbol, kind
                     FROM edges
                     WHERE target_file = ?1 AND source_file != ?1
                     GROUP BY source_file, target_symbol, kind",
                ) {
                    if let Ok(rows) = stmt.query_map(params![rel], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)? as u32,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        for (sf, line, tsym, kind) in rows.flatten() {
                            if raw_overrides.contains_key(&sf) || !is_allowed(&sf) {
                                continue;
                            }
                            let key = (sf.clone(), rel.clone(), tsym.clone());
                            if seen_broken.insert(key) {
                                broken_callers.push(json!({
                                    "callerFile": sf,
                                    "line": line,
                                    "targetFile": rel,
                                    "symbol": tsym,
                                    "edgeKind": kind,
                                    "reason": "file_deleted",
                                }));
                            }
                        }
                    }
                }
                continue;
            }
            // Modified file: find previously exported symbols now absent from the override extract
            let after_names: HashSet<String> = override_extracts
                .get(rel)
                .map(|ext| {
                    ext.nodes
                        .iter()
                        .filter(|n| n.is_exported)
                        .flat_map(|n| [n.name.clone(), n.qualified_name.clone()])
                        .collect()
                })
                .unwrap_or_default();
            let mut removed_exports: Vec<String> = Vec::new();
            if let Ok(mut stmt) = conn.prepare(
                "SELECT DISTINCT name FROM nodes WHERE file_path = ?1 AND is_exported = 1 AND name != ''",
            ) {
                if let Ok(rows) = stmt.query_map(params![rel], |r| r.get::<_, String>(0)) {
                    for name in rows.flatten() {
                        if !after_names.contains(&name) {
                            removed_exports.push(name);
                        }
                    }
                }
            }
            if !removed_exports.is_empty() {
                let removed_set: HashSet<String> = removed_exports.into_iter().collect();
                if let Ok(mut stmt) = conn.prepare(
                    "SELECT source_file, MIN(line), target_symbol, kind
                     FROM edges
                     WHERE target_file = ?1 AND source_file != ?1 AND target_symbol != ''
                     GROUP BY source_file, target_symbol, kind",
                ) {
                    if let Ok(rows) = stmt.query_map(params![rel], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)? as u32,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                        ))
                    }) {
                        for (sf, line, tsym, kind) in rows.flatten() {
                            if raw_overrides.contains_key(&sf) || !is_allowed(&sf) {
                                continue;
                            }
                            if removed_set.contains(&tsym) {
                                let key = (sf.clone(), rel.clone(), tsym.clone());
                                if seen_broken.insert(key) {
                                    broken_callers.push(json!({
                                        "callerFile": sf,
                                        "line": line,
                                        "targetFile": rel,
                                        "symbol": tsym,
                                        "edgeKind": kind,
                                        "reason": "symbol_removed",
                                    }));
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Collect untouched sibling implementers / missed co-wired peers for shadow scorecards
    let mut missed_cowired_peers: Vec<Value> = Vec::new();
    for g in &parallel_implementations {
        let abstraction = g.get("abstraction").and_then(Value::as_str).unwrap_or("");
        if let Some(impls) = g.get("implementers").and_then(Value::as_array) {
            for m in impls {
                if m.get("status").and_then(Value::as_str) == Some("untouched") {
                    if let Some(p) = m.get("path").and_then(Value::as_str) {
                        missed_cowired_peers.push(json!({
                            "path": p,
                            "name": m.get("name").and_then(Value::as_str).unwrap_or(""),
                            "abstraction": abstraction,
                            "reason": "untouched_sibling_implementer",
                        }));
                    }
                }
            }
        }
        if let Some(peers) = g.get("cowiredPeers").and_then(Value::as_array) {
            for peer in peers {
                if let Some(p) = peer.get("file").and_then(Value::as_str) {
                    if !changed_set.contains(p) {
                        missed_cowired_peers.push(json!({
                            "path": p,
                            "abstraction": abstraction,
                            "reason": "untouched_cowired_peer",
                        }));
                    }
                }
            }
        }
    }

    Ok(json!({
        "ok": true,
        "ready": true,
        "exportedSurface": exported_surface,
        "parallelImplementations": parallel_implementations,
        "compositionAndAuthTouches": {
            "touched": touched_comp,
            "importingTouched": importing_touched,
        },
        "brokenCallers": broken_callers,
        "missedCowiredPeers": missed_cowired_peers,
    }))
}

fn is_test_path_heuristic(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let file = lower.rsplit('/').next().unwrap_or(&lower);
    lower.contains("/__tests__/")
        || lower.starts_with("__tests__/")
        || lower.contains("/tests/")
        || lower.starts_with("tests/")
        || lower.contains("/test/")
        || lower.starts_with("test/")
        || file.contains(".test.")
        || file.contains(".spec.")
        || file.ends_with("_test.go")
        || file.ends_with("_test.rs")
        || file.ends_with("_test.py")
        || (file.starts_with("test_") && file.ends_with(".py"))
}

fn file_stem_normalized(path: &str) -> String {
    let file = path.rsplit('/').next().unwrap_or(path);
    let mut stem = file.to_ascii_lowercase();
    for suffix in [
        ".test.ts", ".test.tsx", ".test.js", ".test.jsx", ".test.mjs", ".test.cjs",
        ".spec.ts", ".spec.tsx", ".spec.js", ".spec.jsx", ".spec.mjs", ".spec.cjs",
        "_test.go", "_test.rs", "_test.py",
        ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".go", ".rs", ".py",
    ] {
        if let Some(stripped) = stem.strip_suffix(suffix) {
            stem = stripped.to_string();
            break;
        }
    }
    if let Some(stripped) = stem.strip_prefix("test_") {
        stem = stripped.to_string();
    }
    stem
}

fn query_affected_tests(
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
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(25)
        .clamp(1, 100) as usize;

    struct TargetEntry {
        path: String,
        ranges: Vec<(u32, u32)>,
    }
    let mut targets: Vec<TargetEntry> = Vec::new();
    if let Some(arr) = args.get("targets").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let p = seam_normalize_rel(s, canonical_root);
                if !p.is_empty() {
                    targets.push(TargetEntry { path: p, ranges: Vec::new() });
                }
            } else if let Some(obj) = item.as_object() {
                if let Some(raw_p) = obj.get("path").and_then(Value::as_str) {
                    let p = seam_normalize_rel(raw_p, canonical_root);
                    if p.is_empty() {
                        continue;
                    }
                    let mut ranges = Vec::new();
                    if let Some(rarr) = obj.get("ranges").and_then(Value::as_array) {
                        for r in rarr {
                            if let Some(pair) = r.as_array() {
                                if pair.len() >= 2 {
                                    if let (Some(a), Some(b)) = (pair[0].as_u64(), pair[1].as_u64()) {
                                        ranges.push((a as u32, b as u32));
                                    }
                                }
                            }
                        }
                    }
                    targets.push(TargetEntry { path: p, ranges });
                }
            }
        }
    } else if let Some(arr) = args.get("paths").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let p = seam_normalize_rel(s, canonical_root);
                if !p.is_empty() {
                    targets.push(TargetEntry { path: p, ranges: Vec::new() });
                }
            }
        }
    } else if let Some(s) = args.get("target").and_then(Value::as_str) {
        let (file_part, _sym) = parse_target_spec(s, canonical_root);
        if !file_part.is_empty() {
            targets.push(TargetEntry { path: file_part, ranges: Vec::new() });
        }
    }

    let raw_overrides = parse_graph_overrides(args, canonical_root);
    let (override_extracts, override_edges) = if raw_overrides.is_empty() {
        (HashMap::new(), Vec::new())
    } else {
        extract_override_graph(conn, canonical_root, resolver, &raw_overrides)
    };

    // 1. Load file roles + map edited targets/ranges to enclosing symbols
    let mut file_role: HashMap<String, String> = HashMap::new();
    let mut all_test_files: Vec<String> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, COALESCE(role, 'prod') FROM files")
            .map_err(|e| format!("affected_tests files: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for (p, role) in rows.flatten() {
                if raw_overrides.contains_key(&p) {
                    continue;
                }
                let is_test = role == "test" || is_test_path_heuristic(&p);
                if is_test {
                    all_test_files.push(p.clone());
                }
                file_role.insert(p, if is_test { "test".into() } else { role });
            }
        };
    }
    for (rel, ext) in &override_extracts {
        let is_test = ext.role == "test" || is_test_path_heuristic(rel);
        if is_test {
            all_test_files.push(rel.clone());
        }
        file_role.insert(rel.clone(), if is_test { "test".into() } else { ext.role.to_string() });
    }
    all_test_files.sort();
    all_test_files.dedup();
    let is_test_file = |p: &str| -> bool {
        file_role.get(p).map(String::as_str) == Some("test") || is_test_path_heuristic(p)
    };

    let mut touched_symbols_by_file: HashMap<String, HashSet<String>> = HashMap::new();
    let mut touched_symbols_json: Vec<Value> = Vec::new();
    let mut node_stmt = conn
        .prepare("SELECT name, kind, start_line, end_line FROM nodes WHERE file_path = ?1 AND name != ''")
        .map_err(|e| format!("affected_tests nodes: {e}"))?;

    for t in &targets {
        let syms = touched_symbols_by_file.entry(t.path.clone()).or_default();
        let mut candidates: Vec<(String, String, u32, u32)> = Vec::new();
        if let Some(ext) = override_extracts.get(&t.path) {
            for n in &ext.nodes {
                if !n.name.is_empty() {
                    candidates.push((n.name.clone(), n.kind.clone(), n.start_line, n.end_line));
                }
            }
        } else if let Ok(rows) = node_stmt.query_map(params![&t.path], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? as u32,
                r.get::<_, i64>(3)? as u32,
            ))
        }) {
            for row in rows.flatten() {
                candidates.push(row);
            }
        }
        for (name, kind, s_line, e_line) in candidates {
            let overlaps = if t.ranges.is_empty() {
                true
            } else {
                t.ranges.iter().any(|&(a, b)| a <= e_line && b >= s_line)
            };
            if overlaps && syms.insert(name.clone()) {
                touched_symbols_json.push(json!({
                    "path": t.path,
                    "symbol": name,
                    "kind": kind,
                    "startLine": s_line,
                    "endLine": e_line,
                }));
            }
        }
    }

    // 2. Build reverse edge map: target_file -> Vec<(source_file, target_symbol, kind)>
    let mut rev_adj: HashMap<String, Vec<(String, String, String)>> = HashMap::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT source_file, target_file, target_symbol, kind
                 FROM edges
                 WHERE source_file != target_file
                   AND kind IN ('imports', 'reexports', 'type_import', 'type_reexport', 'calls', 'value_ref', 'type_ref', 'field_access', 'implements', 'embeds')",
            )
            .map_err(|e| format!("affected_tests edges: {e}"))?;
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        }) {
            for (sf, tf, tsym, kind) in rows.flatten() {
                if raw_overrides.contains_key(&sf) {
                    continue;
                }
                if matches!(raw_overrides.get(&tf), Some(None)) {
                    continue;
                }
                rev_adj.entry(tf).or_default().push((sf, tsym, kind));
            }
        };
    }
    for oe in &override_edges {
        if oe.source_file != oe.target_file {
            rev_adj.entry(oe.target_file.clone()).or_default().push((
                oe.source_file.clone(),
                oe.target_symbol.clone(),
                oe.kind.clone(),
            ));
        }
    }

    let mut assigned_tier: HashMap<String, u8> = HashMap::new();
    let mut tier1: Vec<Value> = Vec::new();
    let mut tier2: Vec<Value> = Vec::new();
    let mut tier3: Vec<Value> = Vec::new();

    // Tier 1a: edited test files themselves + Rust inline `#[cfg(test)]`
    for t in &targets {
        if is_test_file(&t.path) {
            if assigned_tier.insert(t.path.clone(), 1).is_none() {
                tier1.push(json!({
                    "path": t.path,
                    "tier": 1,
                    "hops": 0,
                    "reason": "edited_test_file",
                }));
            }
            continue;
        }
        if t.path.ends_with(".rs") {
            let has_inline_cfg_test = if let Some(Some(content)) = raw_overrides.get(&t.path) {
                content.contains("#[cfg(test)]")
            } else {
                std::fs::read_to_string(canonical_root.join(&t.path))
                    .map(|c| c.contains("#[cfg(test)]"))
                    .unwrap_or(false)
            };
            if has_inline_cfg_test && assigned_tier.insert(t.path.clone(), 1).is_none() {
                tier1.push(json!({
                    "path": t.path,
                    "tier": 1,
                    "hops": 0,
                    "inline": true,
                    "reason": "rust_inline_cfg_test",
                }));
            }
        }
    }

    // Tier 1b: direct symbol test callers (or direct 1-hop test importers when symbol-matched)
    for t in &targets {
        let touched_syms = touched_symbols_by_file.get(&t.path);
        if let Some(incoming) = rev_adj.get(&t.path) {
            for (sf, tsym, kind) in incoming {
                if !is_test_file(sf) {
                    continue;
                }
                let sym_match = !tsym.is_empty()
                    && touched_syms.map_or(false, |set| set.is_empty() || set.contains(tsym));
                let direct_import = matches!(kind.as_str(), "imports" | "reexports")
                    && (t.ranges.is_empty() || touched_syms.map_or(true, |set| set.is_empty()));
                if sym_match || direct_import {
                    if assigned_tier.insert(sf.clone(), 1).is_none() {
                        tier1.push(json!({
                            "path": sf,
                            "tier": 1,
                            "hops": 1,
                            "via": t.path,
                            "symbol": if tsym.is_empty() { Value::Null } else { json!(tsym) },
                            "reason": if sym_match { "direct_symbol_test_caller" } else { "direct_module_test_importer" },
                        }));
                    }
                }
            }
        }
    }

    // Tier 2: direct 1-hop importing tests not already in Tier 1 + sibling stem/package tests
    for t in &targets {
        if let Some(incoming) = rev_adj.get(&t.path) {
            for (sf, _tsym, _kind) in incoming {
                if is_test_file(sf) && !assigned_tier.contains_key(sf) {
                    assigned_tier.insert(sf.clone(), 2);
                    tier2.push(json!({
                        "path": sf,
                        "tier": 2,
                        "hops": 1,
                        "via": t.path,
                        "reason": "direct_file_test_importer",
                    }));
                }
            }
        }
        let target_stem = file_stem_normalized(&t.path);
        let target_dir = t.path.rsplit_once('/').map_or("", |(d, _)| d);
        let target_parent = target_dir.rsplit_once('/').map_or("", |(d, _)| d);
        let is_src_dir = target_dir == "src" || target_dir.ends_with("/src");
        if target_stem.len() >= 2 && target_stem != "index" && target_stem != "mod" && target_stem != "main" {
            for tf in &all_test_files {
                if assigned_tier.contains_key(tf) {
                    continue;
                }
                let tf_stem = file_stem_normalized(tf);
                let tf_dir = tf.rsplit_once('/').map_or("", |(d, _)| d);
                let same_dir = tf_dir == target_dir
                    || tf_dir == format!("{target_dir}/__tests__")
                    || tf_dir == format!("{target_dir}/tests")
                    || (!target_parent.is_empty()
                        && (tf_dir == format!("{target_parent}/tests")
                            || tf_dir == format!("{target_parent}/__tests__")
                            || tf_dir == format!("{target_parent}/test")))
                    || (is_src_dir
                        && target_parent.is_empty()
                        && matches!(tf_dir, "tests" | "__tests__" | "test"));
                let stem_matches = tf_stem == target_stem
                    || tf_stem.starts_with(&format!("{target_stem}."))
                    || tf_stem.starts_with(&format!("{target_stem}_"))
                    || tf_stem.starts_with(&format!("{target_stem}-"));
                if same_dir && stem_matches {
                    assigned_tier.insert(tf.clone(), 2);
                    tier2.push(json!({
                        "path": tf,
                        "tier": 2,
                        "hops": 1,
                        "via": t.path,
                        "reason": "sibling_module_test",
                    }));
                }
            }
        }
    }

    // Tier 3: 2..max_depth hop reverse BFS integration tests
    let mut visited: HashSet<String> = targets.iter().map(|t| t.path.clone()).collect();
    let mut queue: VecDeque<(String, usize, String)> = VecDeque::new();
    for t in &targets {
        queue.push_back((t.path.clone(), 0, t.path.clone()));
    }
    while let Some((cur, depth, via)) = queue.pop_front() {
        if depth >= max_depth {
            continue;
        }
        let Some(incoming) = rev_adj.get(&cur) else {
            continue;
        };
        for (sf, _tsym, _kind) in incoming {
            let next_depth = depth + 1;
            if is_test_file(sf) {
                if next_depth >= 2 && !assigned_tier.contains_key(sf) {
                    assigned_tier.insert(sf.clone(), 3);
                    tier3.push(json!({
                        "path": sf,
                        "tier": 3,
                        "hops": next_depth,
                        "via": via,
                        "reason": "transitive_integration_test",
                    }));
                }
                continue;
            }
            if visited.insert(sf.clone()) && next_depth < max_depth {
                queue.push_back((sf.clone(), next_depth, sf.clone()));
            }
        }
    }

    tier1.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    tier2.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    tier3.sort_by(|a, b| {
        a["hops"]
            .as_u64()
            .cmp(&b["hops"].as_u64())
            .then_with(|| a["path"].as_str().cmp(&b["path"].as_str()))
    });

    let mut all_tests: Vec<Value> = Vec::new();
    for item in tier1.iter().chain(tier2.iter()).chain(tier3.iter()).take(limit) {
        all_tests.push(item.clone());
    }
    let status = if all_tests.is_empty() {
        "untested_surface"
    } else {
        "ok"
    };
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    Ok(json!({
        "ok": true,
        "ready": true,
        "status": status,
        "touchedSymbols": touched_symbols_json,
        "tier1": tier1,
        "tier2": tier2,
        "tier3": tier3,
        "allTests": all_tests,
        "elapsedMs": (elapsed_ms * 100.0).round() / 100.0,
    }))
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn with_isolated_state_home<F: FnOnce(&Path)>(f: F) {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let state_dir = tempfile::tempdir().expect("state tempdir");
        let prev = std::env::var("PI_NAV_STATE_HOME").ok();
        std::env::set_var("PI_NAV_STATE_HOME", state_dir.path());
        f(state_dir.path());
        match prev {
            Some(v) => std::env::set_var("PI_NAV_STATE_HOME", v),
            None => std::env::remove_var("PI_NAV_STATE_HOME"),
        }
    }

    #[test]
    fn fault_tolerant_partial_file_never_aborts_repo_sync() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("src")).unwrap();
            fs::write(
                root.path().join("src/good.ts"),
                "export function healthyHelper(x: number) { return x + 1; }\n",
            )
            .unwrap();
            // File with intentional syntax error alongside a valid exported declaration!
            fs::write(
                root.path().join("src/broken.ts"),
                "export function survivedDecl() { return 1; }\nexport function broken( { = == ;\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(root.path());
            let sync = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync.ok);
            assert_eq!(sync.total_files, 2);
            assert_eq!(sync.partial_files, 1);
            assert!(sync.nodes >= 2, "must still extract valid decls from partial file");

            let q = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "src/broken.ts:survivedDecl" }),
                None,
            )
            .unwrap();
            assert_eq!(q["ready"], true);
            assert_eq!(q["found"], true);
        });
    }

    #[test]
    fn rust_impl_trait_for_type_attaches_methods_to_type_and_emits_implements() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("src")).unwrap();
            fs::write(
                root.path().join("src/lib.rs"),
                r"
pub trait Storage {
    fn load(&self) -> usize;
}

pub struct SqliteStore {
    pub count: usize,
}

impl Storage for SqliteStore {
    fn load(&self) -> usize {
        self.count
    }
}
",
            )
            .unwrap();

            let resolver = ModuleResolver::new(root.path());
            let sync = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            let db_path = graph_db_path(root.path());
            let conn = open_graph_reader(&db_path).unwrap().unwrap();
            let recv: String = conn
                .query_row(
                    "SELECT receiver_type FROM nodes WHERE name = 'load' AND kind = 'method'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(recv, "SqliteStore", "impl Trait for Type must attach method to Type, NOT Trait!");

            let impl_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM edges WHERE kind = 'implements' AND target_symbol = 'Storage'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(impl_count, 1, "must emit implements edge to Storage");
        });
    }

    #[test]
    fn go_structural_implements_field_access_bridge_and_sibling_cowiring() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            let p = root.path();
            fs::create_dir_all(p.join("internal/store")).unwrap();
            fs::create_dir_all(p.join("internal/cfg")).unwrap();
            fs::create_dir_all(p.join("internal/wire")).unwrap();
            fs::write(p.join("go.mod"), "module example.com/demo\n\ngo 1.22\n").unwrap();
            fs::write(
                p.join("internal/store/iface.go"),
                "package store\n\ntype Backend interface {\n\tGetFlag(key string) bool\n\tClose() error\n}\n",
            )
            .unwrap();
            fs::write(
                p.join("internal/store/sql.go"),
                "package store\n\ntype SqlBackend struct{}\nfunc (s *SqlBackend) GetFlag(key string) bool { return true }\nfunc (s *SqlBackend) Close() error { return nil }\n",
            )
            .unwrap();
            fs::write(
                p.join("internal/store/mem.go"),
                "package store\n\ntype MemBackend struct{}\nfunc (m *MemBackend) GetFlag(key string) bool { return false }\nfunc (m *MemBackend) Close() error { return nil }\n",
            )
            .unwrap();
            fs::write(
                p.join("internal/cfg/config.go"),
                "package cfg\n\ntype Config struct {\n\tCors CorsConfig\n}\n",
            )
            .unwrap();
            fs::write(
                p.join("internal/cfg/cors.go"),
                "package cfg\n\ntype CorsConfig struct {\n\tAllowedOrigins []string\n}\n",
            )
            .unwrap();
            fs::write(
                p.join("internal/wire/factory.go"),
                r#"package wire

import (
	"example.com/demo/internal/cfg"
	"example.com/demo/internal/store"
)

func BuildBackend(c *cfg.Config, useSql bool) store.Backend {
	_ = c.Cors.AllowedOrigins
	if useSql {
		return &store.SqlBackend{}
	}
	return &store.MemBackend{}
}
"#,
            )
            .unwrap();

            let resolver = ModuleResolver::new(p);
            let sync = graph_sync(p, &resolver, None, false, None).unwrap();
            assert!(sync.ok);
            assert_eq!(sync.total_files, 6);

            // 1. Go structural implements: both SqlBackend and MemBackend implement Backend!
            let cowire = query_graph(
                p,
                &json!({ "op": "sibling_cowiring", "target": "internal/store/iface.go:Backend" }),
                None,
            )
            .unwrap();
            assert_eq!(cowire["siblings"].as_array().unwrap().len(), 2);
            let cowired = cowire["cowiredFiles"].as_array().unwrap();
            assert!(
                cowired
                    .iter()
                    .any(|f| f["path"] == "internal/wire/factory.go" && f["referencedSiblings"] == 2),
                "factory.go must be detected as sibling co-wiring file: {cowire}"
            );

            // 2. Field access `c.Cors` connects `factory.go:BuildBackend` -> `CorsConfig`!
            let conn_q = query_graph(
                p,
                &json!({ "op": "connected", "target": "internal/wire/factory.go:BuildBackend" }),
                None,
            )
            .unwrap();
            let types = conn_q["types"].as_array().unwrap();
            assert!(
                types.iter().any(|t| t["name"] == "CorsConfig" && t["path"] == "internal/cfg/cors.go"),
                "expected CorsConfig via c.Cors field_access: {conn_q}"
            );

            // 3. Bridge from cors.go -> store/iface.go passes through wire/factory.go!
            let br = query_graph(
                p,
                &json!({
                    "op": "bridge",
                    "target": "internal/cfg/cors.go",
                    "bridgeTo": "internal/store/iface.go"
                }),
                None,
            )
            .unwrap();
            let paths = br["paths"].as_array().unwrap();
            assert!(!paths.is_empty(), "expected bridge path: {br}");
            let nodes = paths[0]["nodes"].as_array().unwrap();
            assert!(
                nodes.iter().any(|n| n["path"] == "internal/wire/factory.go"),
                "expected factory.go on causal bridge: {br}"
            );
        });
    }

    #[test]
    fn ts_same_line_workspace_reexport_and_external_containment_and_incremental_sync() {
        with_isolated_state_home(|_| {
            let outer = tempfile::tempdir().unwrap();
            let ext_dir = outer.path().join("external");
            let proj = outer.path().join("proj");
            fs::create_dir_all(&ext_dir).unwrap();
            fs::create_dir_all(proj.join("packages/pkg/src")).unwrap();
            fs::create_dir_all(proj.join("src")).unwrap();

            fs::write(ext_dir.join("leak.ts"), "export function Leaked() { return 1; }\n").unwrap();
            fs::write(
                proj.join("package.json"),
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .unwrap();
            fs::write(
                proj.join("tsconfig.json"),
                r#"{"compilerOptions":{"baseUrl":".","paths":{"@probe/pkg":["packages/pkg/src/index.ts"]}}}"#,
            )
            .unwrap();
            fs::write(
                proj.join("packages/pkg/package.json"),
                r#"{"name":"@probe/pkg","main":"src/index.ts"}"#,
            )
            .unwrap();
            fs::write(
                proj.join("packages/pkg/src/index.ts"),
                "export function RealPkgFn() { return 42; }\n",
            )
            .unwrap();
            fs::write(proj.join("src/empty.ts"), "export function Other() { return 0; }\n").unwrap();
            // Same-line re-exports: valid `@probe/pkg` + bogus alias from `./empty.ts` + external `../../external/leak.ts`!
            fs::write(
                proj.join("src/barrel.ts"),
                r#"export { RealPkgFn } from "@probe/pkg"; export { RealPkgFn as WrongAlias } from "./empty.ts"; export { Leaked } from "../../external/leak.ts";"#,
            )
            .unwrap();
            fs::write(
                proj.join("src/app.ts"),
                "import { RealPkgFn } from './barrel.ts';\nexport function run() { return RealPkgFn(); }\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(&proj);
            let sync = graph_sync(&proj, &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            // 1. Same-line `@probe/pkg` resolves to packages/pkg/src/index.ts!
            let ok_br = query_graph(
                &proj,
                &json!({ "op": "bridge", "target": "src/barrel.ts:RealPkgFn", "bridgeTo": "src/barrel.ts" }),
                None,
            )
            .unwrap();
            assert_eq!(ok_br["paths"].as_array().unwrap().len(), 1);

            // 2. Same-line cross-target `RealPkgFn as WrongAlias` from `./empty.ts` MUST return 0!
            let bad_alias = query_graph(
                &proj,
                &json!({ "op": "bridge", "target": "src/barrel.ts:WrongAlias", "bridgeTo": "src/barrel.ts" }),
                None,
            )
            .unwrap();
            assert_eq!(bad_alias["paths"].as_array().unwrap().len(), 0);

            // 3. `../../external/leak.ts` escapes projectRoot -> MUST return 0!
            let ext_leak = query_graph(
                &proj,
                &json!({ "op": "bridge", "target": "src/barrel.ts:Leaked", "bridgeTo": "src/barrel.ts" }),
                None,
            )
            .unwrap();
            assert_eq!(ext_leak["paths"].as_array().unwrap().len(), 0);

            // 4. Incremental 1-file sync on `src/app.ts` updates edges without re-parsing unchanged files!
            fs::write(
                proj.join("src/app.ts"),
                "import { Other } from './empty.ts';\nexport function run() { return Other(); }\n",
            )
            .unwrap();
            let inc = graph_sync(
                &proj,
                &resolver,
                Some(&[PathBuf::from("src/app.ts")]),
                false,
                None,
            )
            .unwrap();
            assert!(inc.ok);
            assert_eq!(inc.files_parsed, 1);
            assert!(inc.targeted);

            let callers = query_graph(
                &proj,
                &json!({ "op": "refs", "target": "src/empty.ts:Other" }),
                None,
            )
            .unwrap();
            assert!(
                callers["callers"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|c| c["path"] == "src/app.ts"),
                "incremental 1-file sync must reflect new caller in src/app.ts: {callers}"
            );
        });
    }

    #[test]
    fn callback_value_ref_handlers_appear_in_callers_and_seam_audit() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("pkg/handler")).unwrap();
            fs::create_dir_all(root.path().join("cmd/server")).unwrap();
            fs::create_dir_all(root.path().join("src")).unwrap();
            fs::write(root.path().join("go.mod"), "module example.com/app\n\ngo 1.22\n").unwrap();
            fs::write(
                root.path().join("pkg/handler/eval.go"),
                r#"package handler
type Handler struct{}
func NewHandler() *Handler { return &Handler{} }
func (h *Handler) Evaluate() {}
func AuthMiddleware() {}
"#,
            )
            .unwrap();
            fs::write(
                root.path().join("cmd/server/router.go"),
                r#"package main
import "example.com/app/pkg/handler"
type Router struct{}
func (r *Router) Post(p string, fn any) {}
func (r *Router) Use(fn any) {}
func Register(r *Router, h *handler.Handler) {
    r.Post("/eval", h.Evaluate)
    r.Use(handler.AuthMiddleware)
}
"#,
            )
            .unwrap();
            fs::write(
                root.path().join("src/handlers.ts"),
                "export function handleGet(req: any) { return req; }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("src/server.ts"),
                "import { handleGet } from './handlers.ts';\nexport function mount(app: any) { app.get('/api', handleGet); }\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(root.path());
            let sync = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            // Go callback selector `h.Evaluate` & `handler.AuthMiddleware` must appear as callers!
            let go_eval = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "pkg/handler/eval.go:Evaluate" }),
                None,
            )
            .unwrap();
            assert!(
                go_eval["callers"].as_array().unwrap().iter().any(|c| c["path"] == "cmd/server/router.go" && c["edgeKind"] == "value_ref"),
                "Go callback handler h.Evaluate must be a value_ref caller: {go_eval}"
            );
            let go_mw = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "pkg/handler/eval.go:AuthMiddleware" }),
                None,
            )
            .unwrap();
            assert!(
                go_mw["callers"].as_array().unwrap().iter().any(|c| c["path"] == "cmd/server/router.go" && c["edgeKind"] == "value_ref"),
                "Go middleware AuthMiddleware must be a value_ref caller: {go_mw}"
            );
            // TS callback `app.get('/api', handleGet)` must appear as caller!
            let ts_get = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "src/handlers.ts:handleGet" }),
                None,
            )
            .unwrap();
            assert!(
                ts_get["callers"].as_array().unwrap().iter().any(|c| c["path"] == "src/server.ts" && c["edgeKind"] == "value_ref"),
                "TS route handler handleGet must be a value_ref caller: {ts_get}"
            );

            // `seam_audit` must report prodCallers >= 1 (NOT 0!) for route handlers!
            let audit = query_graph_with_resolver(
                root.path(),
                Some(&resolver),
                &json!({
                    "op": "seam_audit",
                    "changedFiles": ["pkg/handler/eval.go", "src/handlers.ts"]
                }),
                None,
            )
            .unwrap();
            assert_eq!(audit["ok"], true);
            let surface = audit["exportedSurface"].as_array().unwrap();
            let eval_row = surface.iter().find(|r| r["matchName"] == "Evaluate").unwrap();
            assert!(eval_row["prodCallers"].as_u64().unwrap() >= 1, "Evaluate must not report 0 prod callers: {eval_row}");
            let ts_row = surface.iter().find(|r| r["matchName"] == "handleGet").unwrap();
            assert!(ts_row["prodCallers"].as_u64().unwrap() >= 1, "handleGet must not report 0 prod callers: {ts_row}");
            let comp = &audit["compositionAndAuthTouches"]["importingTouched"];
            assert!(
                comp.as_array().unwrap().iter().any(|p| p == "src/server.ts")
                    && comp.as_array().unwrap().iter().any(|p| p == "cmd/server/router.go"),
                "importing composition/router files must be detected: {comp}"
            );
        });
    }

    #[test]
    fn jsx_components_and_props_count_as_prod_callers_in_refs_and_seam_audit() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("frontend/src/workbench/inputs")).unwrap();
            fs::write(
                root.path().join("frontend/src/workbench/inputs/AmountInput.tsx"),
                "export function AmountInput(props: { value: number; onCurrencyReset?: () => void }) {\n  return <input value={props.value} />;\n}\n",
            )
            .unwrap();
            fs::write(
                root.path().join("frontend/src/workbench/inputs/BudgetRangeInput.tsx"),
                "export const BudgetRangeInput = (props: { min: number; onCurrencyReset?: () => void; children?: any }) => {\n  return <div>{props.children}</div>;\n};\n",
            )
            .unwrap();
            fs::write(
                root.path().join("frontend/src/workbench/inputs/SplitShareInput.tsx"),
                "function SplitShareInput(props: { shares: number }) {\n  return <span>{props.shares}</span>;\n}\nexport default SplitShareInput;\n",
            )
            .unwrap();
            fs::write(
                root.path().join("frontend/src/workbench/inputs/index.ts"),
                "export { AmountInput } from './AmountInput';\nexport { BudgetRangeInput } from './BudgetRangeInput';\n",
            )
            .unwrap();
            fs::write(
                root.path().join("frontend/src/workbench/MoneyWorkbenchLab.tsx"),
                "import { AmountInput } from './inputs/AmountInput';\nimport * as Inputs from './inputs';\nimport SplitShareInput from './inputs/SplitShareInput';\n\nexport function MoneyWorkbenchLab() {\n  return (\n    <section>\n      <AmountInput value={42} />\n      <Inputs.BudgetRangeInput min={10}>ok</Inputs.BudgetRangeInput>\n      <SplitShareInput shares={2} />\n    </section>\n  );\n}\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(root.path());
            let sync = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            for (target, sym) in [
                ("frontend/src/workbench/inputs/AmountInput.tsx:AmountInput", "AmountInput"),
                ("frontend/src/workbench/inputs/BudgetRangeInput.tsx:BudgetRangeInput", "BudgetRangeInput"),
                ("frontend/src/workbench/inputs/SplitShareInput.tsx:SplitShareInput", "SplitShareInput"),
            ] {
                let refs = query_graph(root.path(), &json!({ "op": "refs", "target": target }), None).unwrap();
                let callers = refs["callers"].as_array().unwrap();
                assert!(
                    callers.iter().any(|c| c["path"] == "frontend/src/workbench/MoneyWorkbenchLab.tsx"),
                    "JSX render of {sym} must appear in refs callers: {refs}"
                );
            }

            let audit = query_graph_with_resolver(
                root.path(),
                Some(&resolver),
                &json!({
                    "op": "seam_audit",
                    "changedFiles": [
                        { "path": "frontend/src/workbench/inputs/AmountInput.tsx", "status": "M", "ranges": [[1, 3]] },
                        { "path": "frontend/src/workbench/inputs/BudgetRangeInput.tsx", "status": "M", "ranges": [[1, 3]] },
                        { "path": "frontend/src/workbench/inputs/SplitShareInput.tsx", "status": "M", "ranges": [[1, 4]] }
                    ],
                    "overrides": {},
                    "allowedFiles": [
                        "frontend/src/workbench/inputs/AmountInput.tsx",
                        "frontend/src/workbench/inputs/BudgetRangeInput.tsx",
                        "frontend/src/workbench/inputs/SplitShareInput.tsx",
                        "frontend/src/workbench/inputs/index.ts",
                        "frontend/src/workbench/MoneyWorkbenchLab.tsx"
                    ]
                }),
                None,
            )
            .unwrap();
            let surface = audit["exportedSurface"].as_array().unwrap();
            for sym in ["AmountInput", "BudgetRangeInput", "SplitShareInput"] {
                let row = surface
                    .iter()
                    .find(|r| r["matchName"] == sym)
                    .unwrap_or_else(|| panic!("{sym} missing from exportedSurface: {surface:?}"));
                assert!(
                    row["prodCallers"].as_u64().unwrap() >= 1,
                    "JSX component {sym} must have prodCallers >= 1 (NOT 0): {row}"
                );
            }
        });
    }

    #[test]
    fn connected_7_gaps_embeds_ts_field_expansion_helpers_barrels_and_cpp_java() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("go_pkg")).unwrap();
            fs::create_dir_all(root.path().join("ts_pkg")).unwrap();
            fs::create_dir_all(root.path().join("cpp_pkg")).unwrap();
            fs::create_dir_all(root.path().join("java_pkg")).unwrap();
            fs::write(root.path().join("go.mod"), "module example.com/gaps\n\ngo 1.22\n").unwrap();

            // 1. Go struct embedding (`embeddedBy`)
            fs::write(
                root.path().join("go_pkg/base.go"),
                "package gopkg\ntype BaseStore struct { Name string }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("go_pkg/child.go"),
                "package gopkg\ntype SqlStore struct {\n    BaseStore\n    Dsn string\n}\n",
            )
            .unwrap();

            // 2. TS 1-hop field-type expansion (`type Config = { cors: CorsConfig }`) + helpers + barrel re-export
            fs::write(
                root.path().join("ts_pkg/cors.ts"),
                "export interface CorsConfig { origin: string; }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("ts_pkg/config.ts"),
                "import { CorsConfig } from './cors.ts';\nexport type AppConfig = { cors: CorsConfig; };\nexport function formatOrigin(v: string) { return v.trim(); }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("ts_pkg/barrel.ts"),
                "export { formatOrigin } from './config.ts';\n",
            )
            .unwrap();
            fs::write(
                root.path().join("ts_pkg/consumer.ts"),
                "import { AppConfig } from './config.ts';\nimport { formatOrigin } from './barrel.ts';\nexport function applyCors(cfg: AppConfig) { return formatOrigin(cfg.cors.origin); }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("ts_pkg/pure_importer.ts"),
                "import './cors.ts';\n",
            )
            .unwrap();

            // 3. C++ `#include` + call
            fs::write(
                root.path().join("cpp_pkg/math.h"),
                "int computeSum(int a, int b);\n",
            )
            .unwrap();
            fs::write(
                root.path().join("cpp_pkg/main.cpp"),
                "#include \"math.h\"\nint run() { return computeSum(1, 2); }\n",
            )
            .unwrap();

            // 4. Java `import` + method call
            fs::write(
                root.path().join("java_pkg/Helper.java"),
                "package java_pkg;\npublic class Helper { public static int calculateTax(int x) { return x; } }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("java_pkg/App.java"),
                "package java_pkg;\nimport java_pkg.Helper;\npublic class App { int run() { return Helper.calculateTax(10); } }\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(root.path());
            let sync = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            // Verify Go `embeddedBy`
            let go_refs = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "go_pkg/base.go:BaseStore" }),
                None,
            )
            .unwrap();
            assert!(
                go_refs["embeddedBy"].as_array().unwrap().iter().any(|e| e["path"] == "go_pkg/child.go" && e["symbol"] == "SqlStore"),
                "Go embeddedBy must report SqlStore embedding BaseStore: {go_refs}"
            );

            // Verify TS 1-hop field-type expansion (`CorsConfig` in `connected.types`) + `helpers` (`formatOrigin` in `connected.helpers`)!
            let conn_q = query_graph(
                root.path(),
                &json!({ "op": "connected", "target": "ts_pkg/consumer.ts:applyCors" }),
                None,
            )
            .unwrap();
            assert!(
                conn_q["types"].as_array().unwrap().iter().any(|t| t["name"] == "CorsConfig" && t["path"] == "ts_pkg/cors.ts"),
                "TS 1-hop field-type expansion must include CorsConfig: {conn_q}"
            );
            assert!(
                conn_q["helpers"].as_array().unwrap().iter().any(|h| h["name"] == "formatOrigin" && h["path"] == "ts_pkg/config.ts"),
                "connected must include imported helper formatOrigin via barrel: {conn_q}"
            );

            // Verify TS barrel caller propagation (`refs` on BOTH `config.ts:formatOrigin` AND `barrel.ts:formatOrigin`)
            let real_callers = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "ts_pkg/config.ts:formatOrigin" }),
                None,
            )
            .unwrap();
            assert!(
                real_callers["callers"].as_array().unwrap().iter().any(|c| c["path"] == "ts_pkg/consumer.ts"),
                "TS barrel caller must reach canonical config.ts:formatOrigin: {real_callers}"
            );
            let barrel_callers = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "ts_pkg/barrel.ts:formatOrigin" }),
                None,
            )
            .unwrap();
            assert!(
                barrel_callers["callers"].as_array().unwrap().iter().any(|c| c["path"] == "ts_pkg/consumer.ts"),
                "refs on barrel.ts:formatOrigin must resolve target_node_ids to find consumer.ts: {barrel_callers}"
            );

            // Verify file-level importer fallback (`pure_importer.ts` has 0 calls, only side-effect import)
            let cors_refs = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "ts_pkg/cors.ts" }),
                None,
            )
            .unwrap();
            assert!(
                cors_refs["callers"].as_array().unwrap().iter().any(|c| c["path"] == "ts_pkg/pure_importer.ts" && c["edgeKind"] == "imports"),
                "file-level refs must fall back to imports for pure importers: {cors_refs}"
            );

            // Verify C++ and Java callers work zero-config!
            let cpp_refs = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "cpp_pkg/math.h:computeSum" }),
                None,
            )
            .unwrap();
            assert!(
                cpp_refs["callers"].as_array().unwrap().iter().any(|c| c["path"] == "cpp_pkg/main.cpp"),
                "C++ caller must be found zero-config: {cpp_refs}"
            );
            let java_refs = query_graph(
                root.path(),
                &json!({ "op": "refs", "target": "java_pkg/Helper.java:calculateTax" }),
                None,
            )
            .unwrap();
            assert!(
                java_refs["callers"].as_array().unwrap().iter().any(|c| c["path"] == "java_pkg/App.java"),
                "Java caller must be found zero-config: {java_refs}"
            );
        });
    }

    #[test]
    fn seam_audit_staged_overrides_allowed_files_and_parallel_impl_arity() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("store")).unwrap();
            fs::create_dir_all(root.path().join("cmd")).unwrap();
            fs::write(root.path().join("go.mod"), "module example.com/seam\n\ngo 1.22\n").unwrap();
            fs::write(
                root.path().join("store/iface.go"),
                "package store\ntype Backend interface {\n    Load(key string) string\n    Save(key string, val string) error\n}\n",
            )
            .unwrap();
            fs::write(
                root.path().join("store/sqlite.go"),
                "package store\ntype SqliteBackend struct{}\nfunc NewSqliteBackend() *SqliteBackend { return &SqliteBackend{} }\nfunc (s *SqliteBackend) Load(key string) string { return key }\nfunc (s *SqliteBackend) Save(key string, val string) error { return nil }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("store/memory.go"),
                "package store\ntype MemoryBackend struct{}\nfunc NewMemoryBackend() *MemoryBackend { return &MemoryBackend{} }\nfunc (m *MemoryBackend) Load(key string) string { return key }\nfunc (m *MemoryBackend) Save(key string, val string) error { return nil }\n",
            )
            .unwrap();
            // Wrong arity on Save (1 param instead of 2) — MUST NOT match Backend!
            fs::write(
                root.path().join("store/wrong.go"),
                "package store\ntype WrongArity struct{}\nfunc (w *WrongArity) Load(key string) string { return key }\nfunc (w *WrongArity) Save(key string) error { return nil }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("cmd/wire.go"),
                "package main\nimport \"example.com/seam/store\"\nfunc Setup() { _ = store.NewSqliteBackend(); _ = store.NewMemoryBackend() }\n",
            )
            .unwrap();
            fs::write(
                root.path().join("store/untracked_caller.go"),
                "package store\nfunc LeakCall() { _ = NewSqliteBackend() }\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(root.path());
            let sync = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            // Audit with staged `allowedFiles` (excluding untracked_caller.go) + in-memory `overrides`!
            let audit = query_graph_with_resolver(
                root.path(),
                Some(&resolver),
                &json!({
                    "op": "seam_audit",
                    "changedFiles": [{ "path": "store/sqlite.go", "status": "M" }],
                    "allowedFiles": ["store/iface.go", "store/sqlite.go", "store/memory.go", "store/wrong.go", "cmd/wire.go"],
                    "overrides": [{
                        "path": "store/sqlite.go",
                        "content": "package store\ntype SqliteBackend struct{}\nfunc NewSqliteBackend() *SqliteBackend { return &SqliteBackend{} }\nfunc StagedOnlyFn() {}\nfunc (s *SqliteBackend) Load(key string) string { return key }\nfunc (s *SqliteBackend) Save(key string, val string) error { return nil }\n"
                    }]
                }),
                None,
            )
            .unwrap();
            assert_eq!(audit["ok"], true);
            // Override exported decl `StagedOnlyFn` must appear without touching disk!
            assert!(
                audit["exportedSurface"].as_array().unwrap().iter().any(|d| d["matchName"] == "StagedOnlyFn"),
                "staged override decl StagedOnlyFn must appear: {audit}"
            );
            // Parallel implementations: SqliteBackend + MemoryBackend (NOT WrongArity!) + cowiredPeer cmd/wire.go!
            let groups = audit["parallelImplementations"].as_array().unwrap();
            let backend_group = groups.iter().find(|g| g["abstraction"] == "Backend").unwrap();
            let impls = backend_group["implementers"].as_array().unwrap();
            assert!(impls.iter().any(|i| i["name"] == "SqliteBackend"));
            assert!(impls.iter().any(|i| i["name"] == "MemoryBackend"));
            assert!(!impls.iter().any(|i| i["name"] == "WrongArity"), "arity mismatch must not match Go interface: {backend_group}");
            assert!(
                backend_group["cowiredPeers"].as_array().unwrap().iter().any(|p| p["path"] == "cmd/wire.go"),
                "constructor-sibling cowiring peer cmd/wire.go must be detected: {backend_group}"
            );
        });
    }

    #[test]
    fn zero_setup_resource_safety_roots_skip_dirs_caps_and_worktree_seed() {
        with_isolated_state_home(|_| {
            // 1. Unsafe roots (`/` and multi-repo parent hub with >3 `.git` dirs) refused cleanly!
            let hub = tempfile::tempdir().unwrap();
            for i in 0..4 {
                fs::create_dir_all(hub.path().join(format!("repo{i}/.git"))).unwrap();
            }
            let resolver = ModuleResolver::new(hub.path());
            let hub_sync = graph_sync(hub.path(), &resolver, None, false, None).unwrap();
            assert!(!hub_sync.ok);
            assert_eq!(hub_sync.status, "skipped_unsafe_root");
            assert!(!graph_db_path(hub.path()).exists(), "unsafe root must not create graph.sqlite");

            let root_fs = graph_sync(Path::new("/"), &resolver, None, false, None).unwrap();
            assert_eq!(root_fs.status, "skipped_unsafe_root");

            // 2. Skip-dir floor skips `.venv`/`Pods`/`.next` even when untracked, NEVER skips `env`/`backup`/`archive`/`logs`!
            let proj = tempfile::tempdir().unwrap();
            for d in [".venv", "venv", "__pycache__", "Pods", ".next", "env", "backup", "archive", "logs"] {
                fs::create_dir_all(proj.path().join(d)).unwrap();
                fs::write(proj.path().join(d).join("mod.ts"), "export function x() { return 1; }\n").unwrap();
            }
            let proj_resolver = ModuleResolver::new(proj.path());
            let proj_sync = graph_sync(proj.path(), &proj_resolver, None, false, None).unwrap();
            assert!(proj_sync.ok);
            assert_eq!(proj_sync.total_files, 4, "must index ONLY env/backup/archive/logs, skipping .venv/venv/__pycache__/Pods/.next: {proj_sync:?}");

            // 3. Auto-sync cap (`max_files = 2`) stops cleanly with `capped_background_limit`!
            let capped = graph_sync_with_limits(proj.path(), &proj_resolver, None, false, Some(2), None, None).unwrap();
            assert!(!capped.ok);
            assert!(capped.capped);
            assert_eq!(capped.status, "capped_background_limit");

            // 4. Cross-worktree DB seed copies main worktree DB and skips unchanged files by `content_hash`!
            let wt_base = tempfile::tempdir().unwrap();
            let main_wt = wt_base.path().join("main");
            let linked_wt = wt_base.path().join("linked");
            fs::create_dir_all(main_wt.join("src")).unwrap();
            fs::write(main_wt.join("src/a.ts"), "export function alpha() { return 42; }\n").unwrap();
            fs::write(main_wt.join("src/b.ts"), "import { alpha } from './a.ts';\nexport function beta() { return alpha(); }\n").unwrap();
            let git_ok = std::process::Command::new("git")
                .args(["init", "-q"])
                .current_dir(&main_wt)
                .status()
                .is_ok_and(|s| s.success());
            if git_ok {
                let _ = std::process::Command::new("git")
                    .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "add", "."])
                    .current_dir(&main_wt)
                    .status();
                let committed = std::process::Command::new("git")
                    .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"])
                    .current_dir(&main_wt)
                    .status()
                    .is_ok_and(|s| s.success());
                if committed {
                    let wt_added = std::process::Command::new("git")
                        .args(["worktree", "add", "-q", "-b", "feat/wt-seed", linked_wt.to_str().unwrap()])
                        .current_dir(&main_wt)
                        .status()
                        .is_ok_and(|s| s.success());
                    assert!(wt_added, "git worktree add should succeed");

                    let main_res = ModuleResolver::new(&main_wt);
                    let s1 = graph_sync(&main_wt, &main_res, None, false, None).unwrap();
                    assert!(s1.ok && s1.files_parsed == 2);

                    let linked_res = ModuleResolver::new(&linked_wt);
                    let s2 = graph_sync(&linked_wt, &linked_res, None, false, None).unwrap();
                    assert!(s2.ok);
                    assert!(s2.seeded_from_worktree, "linked worktree must seed graph.sqlite from main worktree");
                    assert_eq!(s2.files_parsed, 0, "unchanged files in seeded worktree must be skipped by content_hash!");
                    assert_eq!(s2.total_files, 2);
                }
            }
        });
    }
    #[test]
    fn goldfish_b_and_c_regressions() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            let p = root.path();
            fs::create_dir_all(p.join("ts_pkg")).unwrap();
            fs::create_dir_all(p.join("pkg/evaluation")).unwrap();
            fs::create_dir_all(p.join("pkg/caller")).unwrap();
            fs::create_dir_all(p.join("pkg/mixed")).unwrap();
            fs::create_dir_all(p.join("store")).unwrap();
            fs::create_dir_all(p.join("cmd")).unwrap();
            fs::create_dir_all(p.join("src")).unwrap();
            fs::write(p.join("go.mod"), "module example.com/gf\n\ngo 1.22\n").unwrap();

            // 1. Goldfish B #1: TS 1-hop fieldAccesses must carry targetKind & targetStartLine (NEVER source access line!)
            fs::write(
                p.join("ts_pkg/types.ts"),
                "export interface CorsConfig {\n  allowOrigin: string;\n  maxAge: number;\n}\n\nexport type AppConfig = {\n  cors: CorsConfig;\n  debug: boolean;\n};\n",
            )
            .unwrap();
            fs::write(
                p.join("ts_pkg/handler.ts"),
                "import type { AppConfig } from './types.ts';\n// filler\n// filler\n// filler\nexport function handle(cfg: AppConfig) {\n  return cfg.cors.allowOrigin;\n}\n",
            )
            .unwrap();

            // 2. Goldfish C #4.1: Go errors.New("boom") MUST NOT match evaluation.New when importing both!
            fs::write(
                p.join("pkg/evaluation/eval.go"),
                "package evaluation\n\ntype Engine struct{}\nfunc New() *Engine { return &Engine{} }\n",
            )
            .unwrap();
            fs::write(
                p.join("pkg/caller/uses_eval.go"),
                "package caller\n\nimport \"example.com/gf/pkg/evaluation\"\n\nfunc Start() *evaluation.Engine { return evaluation.New() }\n",
            )
            .unwrap();
            fs::write(
                p.join("pkg/mixed/uses_only_errors.go"),
                "package mixed\n\nimport (\n\t\"errors\"\n\t\"example.com/gf/pkg/evaluation\"\n)\n\nvar _ *evaluation.Engine\n\nfunc FailOnly() error {\n\treturn errors.New(\"boom\")\n}\n",
            )
            .unwrap();

            // 3. Goldfish C #1.2 & #1.3: FakeStore vs ProdStore — bare package import in cmd/server.go must NOT count as FakeStore caller,
            //    while cmd/server.go MUST appear in compositionAndAuthTouches.importingTouched!
            fs::write(
                p.join("store/iface.go"),
                "package store\n\ntype Store interface {\n\tGet(k string) string\n\tPut(k, v string) error\n}\n",
            )
            .unwrap();
            fs::write(
                p.join("store/prod.go"),
                "package store\n\ntype ProdStore struct{}\nfunc NewProdStore() *ProdStore { return &ProdStore{} }\nfunc (s *ProdStore) Get(k string) string { return k }\nfunc (s *ProdStore) Put(k, v string) error { return nil }\n",
            )
            .unwrap();
            fs::write(
                p.join("store/fake.go"),
                "package store\n\ntype FakeStore struct{}\nfunc NewFakeStore() *FakeStore { return &FakeStore{} }\nfunc (s *FakeStore) Get(k string) string { return \"\" }\nfunc (s *FakeStore) Put(k, v string) error { return nil }\n",
            )
            .unwrap();
            fs::write(
                p.join("store/fake_test.go"),
                "package store\n\nimport \"testing\"\n\nfunc TestFake(t *testing.T) { _ = NewFakeStore() }\n",
            )
            .unwrap();
            fs::write(
                p.join("cmd/server.go"),
                "package main\n\nimport \"example.com/gf/store\"\n\nfunc main() { _ = store.NewProdStore() }\n",
            )
            .unwrap();

            // 4. Goldfish C #2: TS Driver interface with unstaged router.ts leak when overridden!
            fs::write(p.join("src/driver.ts"), "export interface Driver { run(): void; }\n").unwrap();
            fs::write(
                p.join("src/prod_driver.ts"),
                "import type { Driver } from './driver.ts';\nexport class ProdDriver implements Driver { run() {} }\n",
            )
            .unwrap();
            fs::write(
                p.join("src/alt_driver.ts"),
                "import type { Driver } from './driver.ts';\nexport class AltDriver implements Driver { run() {} }\n",
            )
            .unwrap();
            // Dirty working tree on disk has unstaged AltDriver reference in router.ts!
            fs::write(
                p.join("src/router.ts"),
                "import { ProdDriver } from './prod_driver.ts';\nimport { AltDriver } from './alt_driver.ts';\nexport function wire() { return [new ProdDriver(), new AltDriver()]; }\n",
            )
            .unwrap();

            let resolver = ModuleResolver::new(p);
            let sync = graph_sync(p, &resolver, None, false, None).unwrap();
            assert!(sync.ok);

            // Verify 1: fieldAccesses has CorsConfig with targetKind == "interface" and targetStartLine == 1 (NOT source line 6!)
            let refs_ts = query_graph(p, &json!({ "op": "refs", "target": "ts_pkg/handler.ts" }), None).unwrap();
            let fas = refs_ts["fieldAccesses"].as_array().unwrap();
            let cors_fa = fas
                .iter()
                .find(|fa| fa["targetSymbol"] == "CorsConfig")
                .expect("expected CorsConfig fieldAccess");
            assert_eq!(cors_fa["targetKind"], "interface");
            assert_eq!(cors_fa["targetStartLine"], 1, "must point to target decl line 1, not source line 6: {cors_fa}");

            // Verify 2: evaluation.New callers must include uses_eval.go and MUST NOT include uses_only_errors.go!
            let eval_refs = query_graph(p, &json!({ "op": "refs", "target": "pkg/evaluation/eval.go:New" }), None).unwrap();
            let eval_callers: Vec<&str> = eval_refs["callers"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|c| c["path"].as_str())
                .collect();
            assert!(eval_callers.contains(&"pkg/caller/uses_eval.go"), "expected uses_eval.go: {eval_callers:?}");
            assert!(
                !eval_callers.contains(&"pkg/mixed/uses_only_errors.go"),
                "errors.New must NEVER match evaluation.New: {eval_callers:?}"
            );

            // Verify 3: seam_audit on store/prod.go gives FakeStore prodCallers == 0, testCallers == 1,
            //           cowiredPeers == [], AND cmd/server.go in importingTouched!
            let seam_go = query_graph(
                p,
                &json!({
                    "op": "seam_audit",
                    "changedFiles": [{ "path": "store/prod.go", "status": "M" }],
                }),
                None,
            )
            .unwrap();
            let store_grp = seam_go["parallelImplementations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|g| g["abstraction"] == "Store")
                .expect("expected Store group");
            let fake_impl = store_grp["implementers"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["name"] == "FakeStore")
                .expect("expected FakeStore");
            assert_eq!(fake_impl["prodCallers"], 0, "bare package import must not count as FakeStore prodCaller: {store_grp}");
            assert_eq!(fake_impl["testCallers"], 1);
            assert_eq!(store_grp["cowiredPeers"].as_array().unwrap().len(), 0);
            let imp_touched: Vec<&str> = seam_go["compositionAndAuthTouches"]["importingTouched"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v.as_str())
                .collect();
            assert!(
                imp_touched.contains(&"cmd/server.go"),
                "cmd/server.go must appear in importingTouched via raw_refs godir:store: {imp_touched:?}"
            );

            // Verify 4: staged override of src/router.ts (without AltDriver!) must have ZERO unstaged leak
            //           in parallelImplementations AND compositionAndAuthTouches!
            let seam_staged = query_graph(
                p,
                &json!({
                    "op": "seam_audit",
                    "changedFiles": [{ "path": "src/alt_driver.ts", "status": "M" }],
                    "allowedFiles": ["src/driver.ts", "src/prod_driver.ts", "src/alt_driver.ts", "src/router.ts"],
                    "overrides": {
                        "src/router.ts": "import { ProdDriver } from './prod_driver.ts';\nexport function wire() { return [new ProdDriver()]; }\n"
                    }
                }),
                None,
            )
            .unwrap();
            let drv_grp = seam_staged["parallelImplementations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|g| g["abstraction"] == "Driver")
                .expect("expected Driver group");
            let alt_impl = drv_grp["implementers"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["name"] == "AltDriver")
                .expect("expected AltDriver");
            assert_eq!(alt_impl["prodCallers"], 0, "unstaged router.ts AltDriver ref must NOT leak: {drv_grp}");
            assert_eq!(drv_grp["cowiredPeers"].as_array().unwrap().len(), 0, "unstaged cowiredPeer must NOT leak: {drv_grp}");
            let staged_imp: Vec<&str> = seam_staged["compositionAndAuthTouches"]["importingTouched"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v.as_str())
                .collect();
            assert!(
                !staged_imp.contains(&"src/router.ts"),
                "unstaged router.ts import of alt_driver must NOT leak into importingTouched: {staged_imp:?}"
            );
        });
    }

    #[test]
    fn reach_overrides_detect_counterfactual_cycle_delta_and_tombstones() {
        with_isolated_state_home(|root| {
            std::fs::create_dir_all(root.join("src")).unwrap();
            std::fs::write(
                root.join("src/a.ts"),
                "import { b } from './b.ts';\nexport function a() { return b(); }\n",
            )
            .unwrap();
            std::fs::write(
                root.join("src/b.ts"),
                "export function b() { return 42; }\n",
            )
            .unwrap();
            let resolver = ModuleResolver::new(root);
            graph_sync(root, &resolver, None, true, None).unwrap();

            // Baseline: 0 runtime cycles
            let base = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({ "op": "reach", "from": ".", "cycles": true, "runtimeOnly": true }),
                None,
            )
            .unwrap();
            assert_eq!(base["cycles"].as_array().unwrap().len(), 0);

            // Virtual override introduces cycle a -> b -> a with 0 disk writes
            let with_cycle = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({
                    "op": "reach",
                    "from": ".",
                    "cycles": true,
                    "runtimeOnly": true,
                    "overrides": {
                        "src/b.ts": "import { a } from './a.ts';\nexport function b() { return a(); }\n"
                    }
                }),
                None,
            )
            .unwrap();
            assert_eq!(
                with_cycle["cycles"].as_array().unwrap().len(),
                1,
                "expected counterfactual cycle: {with_cycle}"
            );

            // Tombstone `src/a.ts: null` eliminates the cycle cleanly
            let tombstoned = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({
                    "op": "reach",
                    "from": ".",
                    "cycles": true,
                    "runtimeOnly": true,
                    "overrides": {
                        "src/a.ts": null,
                        "src/b.ts": "import { a } from './a.ts';\nexport function b() { return a(); }\n"
                    }
                }),
                None,
            )
            .unwrap();
            assert_eq!(tombstoned["cycles"].as_array().unwrap().len(), 0);
        });
    }

    #[test]
    fn affected_tests_oracle_classifies_tiers_and_untested_surface() {
        with_isolated_state_home(|root| {
            std::fs::create_dir_all(root.join("src")).unwrap();
            std::fs::create_dir_all(root.join("tests")).unwrap();
            std::fs::write(
                root.join("src/math.ts"),
                "export function add(a: number, b: number) { return a + b; }\nexport function orphan() { return 0; }\n",
            )
            .unwrap();
            std::fs::write(
                root.join("src/service.ts"),
                "import { add } from './math.ts';\nexport function run() { return add(1, 2); }\n",
            )
            .unwrap();
            std::fs::write(
                root.join("src/lonely.ts"),
                "export function untouched() { return 99; }\n",
            )
            .unwrap();
            std::fs::write(
                root.join("tests/math.test.ts"),
                "import { add } from '../src/math.ts';\nexport const r = add(1, 2);\n",
            )
            .unwrap();
            std::fs::write(
                root.join("tests/integration.test.ts"),
                "import { run } from '../src/service.ts';\nexport const r = run();\n",
            )
            .unwrap();
            let resolver = ModuleResolver::new(root);
            graph_sync(root, &resolver, None, true, None).unwrap();

            let affected = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({
                    "op": "affected_tests",
                    "targets": [{ "path": "src/math.ts", "ranges": [[1, 1]] }]
                }),
                None,
            )
            .unwrap();
            assert_eq!(affected["status"], "ok");
            let t1: Vec<&str> = affected["tier1"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v["path"].as_str())
                .collect();
            let t3: Vec<&str> = affected["tier3"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v["path"].as_str())
                .collect();
            assert!(t1.contains(&"tests/math.test.ts"), "expected tier1 direct caller: {affected}");
            assert!(t3.contains(&"tests/integration.test.ts"), "expected tier3 2-hop test: {affected}");

            let untested = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({
                    "op": "affected_tests",
                    "targets": [{ "path": "src/lonely.ts", "ranges": [[1, 1]] }]
                }),
                None,
            )
            .unwrap();
            assert_eq!(untested["status"], "untested_surface");
            assert_eq!(untested["allTests"].as_array().unwrap().len(), 0);
        });
    }
    #[test]
    fn rust_inherent_impl_and_same_file_seam_callers_resolve_cleanly() {
        with_isolated_state_home(|root| {
            std::fs::create_dir_all(root.join("src/handlers")).unwrap();
            std::fs::write(
                root.join("src/delta.rs"),
                r#"pub struct StateMachine { pub line: String }
impl StateMachine {
    pub fn handle_line(&mut self) -> bool {
        self.handle_submodule_short_line()
    }
}
"#,
            )
            .unwrap();
            std::fs::write(
                root.join("src/handlers/submodule.rs"),
                r#"use crate::delta::StateMachine;
impl StateMachine {
    pub fn handle_submodule_short_line(&mut self) -> bool {
        let _c = get_submodule_short_commit(&self.line);
        true
    }
}
pub fn get_submodule_short_commit(line: &str) -> &str {
    line
}
pub fn only_in_cfg_test() -> usize {
    42
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn test_only_helper() {
        assert_eq!(only_in_cfg_test(), 42);
    }
}
"#,
            )
            .unwrap();
            let resolver = ModuleResolver::new(root);
            graph_sync(root, &resolver, None, true, None).unwrap();
            let audit = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({
                    "op": "seam_audit",
                    "changedFiles": [{ "path": "src/handlers/submodule.rs", "status": "M", "ranges": [[3, 13]] }]
                }),
                None,
            )
            .unwrap();
            let surface = audit["exportedSurface"].as_array().unwrap();
            let find_sym = |name: &str| {
                surface
                    .iter()
                    .find(|v| v["matchName"] == name)
                    .unwrap_or_else(|| panic!("missing {name} in {surface:?}"))
            };
            let handle_sm = find_sym("handle_submodule_short_line");
            assert!(
                handle_sm["prodCallers"].as_u64().unwrap() >= 1,
                "expected cross-file inherent impl caller in src/delta.rs: {handle_sm}"
            );
            let get_commit = find_sym("get_submodule_short_commit");
            assert!(
                get_commit["prodCallers"].as_u64().unwrap() >= 1,
                "expected same-file prod caller in submodule.rs: {get_commit}"
            );
            let test_only = find_sym("only_in_cfg_test");
            assert_eq!(
                test_only["prodCallers"].as_u64().unwrap(),
                0,
                "#[cfg(test)] caller must NOT count as prod: {test_only}"
            );
            assert!(
                test_only["testCallers"].as_u64().unwrap() >= 1,
                "#[cfg(test)] caller MUST count as test: {test_only}"
            );
        });
    }

    #[test]
    fn rust_stdlib_calls_never_pollute_config_and_out_of_line_cfg_test_classifies_as_test() {
        with_isolated_state_home(|root| {
            std::fs::create_dir_all(root.join("src/prop_dir")).unwrap();
            std::fs::write(
                root.join("src/lib.rs"),
                r#"pub mod config;
pub mod worker;
pub mod other;
#[cfg(test)]
mod prop_harness;
#[cfg(test)]
mod prop_dir;
"#,
            )
            .unwrap();
            std::fs::write(
                root.join("src/config.rs"),
                r#"pub struct Config {
    items: Vec<String>,
}
impl Config {
    pub fn new() -> Self {
        Self { items: Vec::new() }
    }
    pub fn len(&self) -> usize {
        self.items.len()
    }
    pub fn only_prop_tested(&self) -> usize {
        self.items.len() + 1
    }
    pub fn only_dir_prop_tested(&self) -> usize {
        self.items.len() + 2
    }
}
"#,
            )
            .unwrap();
            std::fs::write(
                root.join("src/worker.rs"),
                r#"pub fn build_payload() -> usize {
    let s = String::new();
    let v: Vec<u8> = Vec::new();
    let _m: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let buf = s;
    buf.len() + v.len()
}
"#,
            )
            .unwrap();
            std::fs::write(
                root.join("src/other.rs"),
                r#"pub struct Other;
impl Other {
    pub fn build() -> Self {
        Self::new()
    }
}
"#,
            )
            .unwrap();
            std::fs::write(
                root.join("src/prop_harness.rs"),
                r#"use crate::config::Config;
pub fn check_prop() {
    let cfg = Config::new();
    let _ = cfg.only_prop_tested();
}
"#,
            )
            .unwrap();
            std::fs::write(
                root.join("src/prop_dir/mod.rs"),
                r#"use crate::config::Config;
pub fn check_dir_prop() {
    let cfg = Config::new();
    let _ = cfg.only_dir_prop_tested();
}
"#,
            )
            .unwrap();

            let resolver = ModuleResolver::new(root);
            graph_sync(root, &resolver, None, true, None).unwrap();
            let audit = query_graph_with_resolver(
                root,
                Some(&resolver),
                &json!({
                    "op": "seam_audit",
                    "changedFiles": [{ "path": "src/config.rs", "status": "M", "ranges": [[1, 20]] }]
                }),
                None,
            )
            .unwrap();
            let surface = audit["exportedSurface"].as_array().unwrap();
            let find_sym = |name: &str| {
                surface
                    .iter()
                    .find(|v| v["matchName"] == name)
                    .unwrap_or_else(|| panic!("missing {name} in {surface:?}"))
            };

            let cfg_new = find_sym("new");
            assert_eq!(
                cfg_new["prodCallers"].as_u64().unwrap(),
                0,
                "String::new()/Vec::new()/HashMap::new()/Other Self::new() must NEVER pollute Config::new: {cfg_new}"
            );
            assert!(
                cfg_new["testCallers"].as_u64().unwrap() >= 2,
                "out-of-line #[cfg(test)] mod prop_harness & prop_dir must classify as test callers: {cfg_new}"
            );

            let cfg_len = find_sym("len");
            assert_eq!(
                cfg_len["prodCallers"].as_u64().unwrap(),
                0,
                "buf.len()/v.len() in unimported worker.rs must NEVER pollute Config::len: {cfg_len}"
            );

            let prop_only = find_sym("only_prop_tested");
            assert_eq!(
                prop_only["prodCallers"].as_u64().unwrap(),
                0,
                "src/prop_harness.rs declared via #[cfg(test)] mod prop_harness; must NOT count as prod: {prop_only}"
            );
            assert!(
                prop_only["testCallers"].as_u64().unwrap() >= 1,
                "src/prop_harness.rs must count as test: {prop_only}"
            );

            let dir_prop_only = find_sym("only_dir_prop_tested");
            assert_eq!(
                dir_prop_only["prodCallers"].as_u64().unwrap(),
                0,
                "src/prop_dir/mod.rs declared via #[cfg(test)] mod prop_dir; must NOT count as prod: {dir_prop_only}"
            );
            assert!(
                dir_prop_only["testCallers"].as_u64().unwrap() >= 1,
                "src/prop_dir/mod.rs must count as test: {dir_prop_only}"
            );
        });
    }

    #[test]
    fn wave7a_partial_deadline_never_wipes_existing_graph_and_fts_dedupes_and_cold_did_you_mean_works() {
        with_isolated_state_home(|_| {
            let root = tempfile::tempdir().unwrap();
            fs::create_dir_all(root.path().join("src")).unwrap();
            for i in 0..12 {
                fs::write(
                    root.path().join(format!("src/mod_{i}.ts")),
                    format!("export function computeBudgetMetric_{i}(x: number) {{ return x + {i}; }}\n"),
                )
                .unwrap();
            }
            // Bash script that defines the same function name on the same line (or twice) to test FTS dedupe
            fs::write(
                root.path().join("src/pull.sh"),
                "#!/usr/bin/env bash\nnewest_stamp() { echo 1; }; newest_stamp() { echo 2; }\n",
            )
            .unwrap();

            // 1. Cold `did_you_mean` works BEFORE any graph.sqlite exists!
            let cold_dym = query_graph(
                root.path(),
                &json!({ "op": "did_you_mean", "query": "computeBudgetMetrc_1", "limit": 5 }),
                None,
            )
            .unwrap();
            assert_eq!(cold_dym["ready"], true, "cold did_you_mean must be ready: {cold_dym}");
            let cold_items = cold_dym["items"].as_array().unwrap();
            assert!(
                cold_items.iter().any(|it| it["symbol"] == "computeBudgetMetric_1"),
                "cold did_you_mean must suggest computeBudgetMetric_1: {cold_dym}"
            );

            // 2. Full sync populates all 13 files and keeps nodes_fts count strictly equal to nodes (kind != 'file')!
            let resolver = ModuleResolver::new(root.path());
            let sync1 = graph_sync(root.path(), &resolver, None, false, None).unwrap();
            assert!(sync1.ok);
            assert_eq!(sync1.total_files, 13);
            let canon_root = root.path().canonicalize().unwrap();
            let db_path = graph_db_path(&canon_root);
            let conn = open_graph_reader(&db_path).unwrap().unwrap();
            let node_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM nodes WHERE kind != 'file'", [], |r| r.get(0))
                .unwrap();
            let fts_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM nodes_fts", [], |r| r.get(0))
                .unwrap();
            assert_eq!(
                fts_count, node_count,
                "nodes_fts count ({fts_count}) must equal non-file nodes count ({node_count}) with zero duplicates!"
            );
            drop(conn);

            // 3. Partial-deadline walk (already-expired deadline) MUST NEVER prune/delete existing graph files!
            let expired_ctx = OperationContext {
                root: root.path().to_path_buf(),
                deadline: Some(Instant::now() - std::time::Duration::from_millis(5)),
                cancelled: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                confine_to_root: false,
                read_format: crate::dispatch::ReadFormat::Plain,
            };
            let partial_sync = graph_sync(root.path(), &resolver, None, false, Some(&expired_ctx)).unwrap();
            assert_eq!(partial_sync.status, "partial_deadline");
            assert!(partial_sync.partial, "partial flag must be true on partial_deadline");
            assert_eq!(partial_sync.files_deleted, 0, "MUST NEVER delete files on partial deadline walk");
            assert_eq!(partial_sync.total_files, 13, "all 13 existing files must stay intact");

            let st_after = graph_status(&canon_root).unwrap();
            assert_eq!(st_after.files, 13, "graph.sqlite must still hold all 13 files after partial deadline sync");
        });
    }
}
