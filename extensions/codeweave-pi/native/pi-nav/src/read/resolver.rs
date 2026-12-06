//! Workspace-aware module resolution powered by `oxc_resolver` with
//! `TsconfigDiscovery::Auto`, workspace symlink canonicalization,
//! `dist/` -> `src/` probing, and 4-hop cycle-guarded AST barrel re-export chasing.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Instant, SystemTime};

use oxc_resolver::{ResolveError, ResolveOptions, Resolver, TsconfigDiscovery};
use serde::Serialize;

use crate::cache::{OutlineCache, ParsedFile, MAX_PARSED_FILE_BYTES};
use crate::lang::detect_file_type;
use crate::lang::outline::outline_language;
use crate::read::imports::normalize_path;
use crate::types::{FileType, Lang};

const MAX_BARREL_HOPS: usize = 4;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSymbolTarget {
    pub name: String,
    pub local_name: String,
    pub defined_in: String,
    pub canonical_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u32>,
    pub hops: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedImportEntry {
    pub specifier: String,
    /// `"workspace"` | `"external_package"` | `"builtin"` | `"unresolved"`
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub canonical_path: Option<String>,
    pub type_only: bool,
    pub start_line: u32,
    pub end_line: u32,
    pub barrel_hops: usize,
    pub symbols: Vec<ResolvedSymbolTarget>,
}

#[derive(Debug, Clone)]
struct ImportedSymbolSpec {
    imported: String,
    local: String,
}

#[derive(Debug, Clone)]
struct AstImport {
    specifier: String,
    type_only: bool,
    start_line: u32,
    end_line: u32,
    symbols: Vec<ImportedSymbolSpec>,
}

#[derive(Debug, Clone)]
enum ReExportKind {
    /// `export { orig as exported } from "./src"`
    Named { exported: String, original: String },
    /// `export * from "./src"`
    Star,
    /// `export * as ns from "./src"`
    Namespace { exported: String },
}

#[derive(Debug, Clone)]
struct AstReExport {
    specifier: String,
    kind: ReExportKind,
}

pub(crate) struct ModuleResolver {
    inner: RwLock<ResolverState>,
}

struct ResolverState {
    resolver: Arc<Resolver>,
    dts_resolver: Arc<Resolver>,
    config_stamp: u64,
}

impl ModuleResolver {
    pub(crate) fn new(root: &Path) -> Self {
        let stamp = compute_config_stamp(root);
        Self {
            inner: RwLock::new(ResolverState {
                resolver: Arc::new(build_oxc_resolver()),
                dts_resolver: Arc::new(build_dts_oxc_resolver()),
                config_stamp: stamp,
            }),
        }
    }

    /// Replace the cached `oxc_resolver::Resolver` with a fresh instance.
    /// Replacing the `Arc` avoids racing with any concurrent in-flight resolution.
    pub(crate) fn clear_cache(&self, root: &Path) {
        let mut guard = self
            .inner
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.resolver = Arc::new(build_oxc_resolver());
        guard.dts_resolver = Arc::new(build_dts_oxc_resolver());
        guard.config_stamp = compute_config_stamp(root);
    }

    pub(crate) fn get(&self, root: &Path) -> Arc<Resolver> {
        let current_stamp = compute_config_stamp(root);
        {
            let guard = self
                .inner
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.config_stamp == current_stamp {
                return Arc::clone(&guard.resolver);
            }
        }
        let mut guard = self
            .inner
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.config_stamp != current_stamp {
            guard.resolver = Arc::new(build_oxc_resolver());
            guard.dts_resolver = Arc::new(build_dts_oxc_resolver());
            guard.config_stamp = current_stamp;
        }
        Arc::clone(&guard.resolver)
    }

    pub(crate) fn get_dts(&self, root: &Path) -> Arc<Resolver> {
        let current_stamp = compute_config_stamp(root);
        {
            let guard = self
                .inner
                .read()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if guard.config_stamp == current_stamp {
                return Arc::clone(&guard.dts_resolver);
            }
        }
        let mut guard = self
            .inner
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.config_stamp != current_stamp {
            guard.resolver = Arc::new(build_oxc_resolver());
            guard.dts_resolver = Arc::new(build_dts_oxc_resolver());
            guard.config_stamp = current_stamp;
        }
        Arc::clone(&guard.dts_resolver)
    }

    pub(crate) fn resolve_file_imports(
        &self,
        file_path: &Path,
        project_root: &Path,
        clear_cache_first: bool,
    ) -> Result<Vec<ResolvedImportEntry>, String> {
        if clear_cache_first {
            self.clear_cache(project_root);
        }
        let canonical_root = project_root
            .canonicalize()
            .unwrap_or_else(|_| normalize_path(project_root));
        let canonical_file = file_path
            .canonicalize()
            .unwrap_or_else(|_| normalize_path(file_path));
        let content = fs::read_to_string(&canonical_file)
            .map_err(|err| format!("failed to read {}: {err}", canonical_file.display()))?;

        let FileType::Code(lang) = detect_file_type(&canonical_file) else {
            return Ok(Vec::new());
        };

        match lang {
            Lang::TypeScript | Lang::Tsx | Lang::JavaScript => {
                let resolver = self.get(&canonical_root);
                Ok(resolve_js_ts_imports(
                    &resolver,
                    &canonical_file,
                    &content,
                    lang,
                    &canonical_root,
                ))
            }
            Lang::Go => Ok(resolve_go_imports(&canonical_file, &content, &canonical_root)),
            Lang::Rust => Ok(resolve_rust_imports(&canonical_file, &content, &canonical_root)),
            Lang::Python => Ok(resolve_python_imports(&canonical_file, &content, &canonical_root)),
            Lang::C | Lang::Cpp => Ok(resolve_c_cpp_imports(&canonical_file, &content, lang, &canonical_root)),
            Lang::Java | Lang::Kotlin | Lang::Scala => Ok(resolve_jvm_imports(&canonical_file, &content, lang, &canonical_root)),
            Lang::Bash => Ok(resolve_non_js_imports(&canonical_file, &content, lang, &canonical_root)),
            _ => Ok(Vec::new()),
        }
    }

    /// Resolve a single JS/TS module specifier using an already-fetched `oxc_resolver::Resolver`,
    /// strictly enforcing `canonical_root` workspace containment (never returning external escapes).
    pub(crate) fn resolve_workspace_specifier(
        resolver: &Resolver,
        from_file: &Path,
        specifier: &str,
        canonical_root: &Path,
    ) -> Option<PathBuf> {
        match resolve_specifier(resolver, from_file, specifier, canonical_root) {
            SpecifierResolution::Workspace(path) => Some(path),
            SpecifierResolution::ExternalPackage(_)
            | SpecifierResolution::Builtin
            | SpecifierResolution::Unresolved => None,
        }
    }
}

fn build_oxc_resolver() -> Resolver {
    Resolver::new(ResolveOptions {
        tsconfig: Some(TsconfigDiscovery::Auto),
        symlinks: true,
        builtin_modules: true,
        condition_names: vec![
            "typescript".into(),
            "source".into(),
            "development".into(),
            "types".into(),
            "import".into(),
            "node".into(),
            "default".into(),
        ],
        extension_alias: vec![
            (
                ".js".into(),
                vec![".ts".into(), ".tsx".into(), ".js".into(), ".jsx".into()],
            ),
            (".mjs".into(), vec![".mts".into(), ".mjs".into()]),
            (".cjs".into(), vec![".cts".into(), ".cjs".into()]),
            (".jsx".into(), vec![".tsx".into(), ".jsx".into()]),
        ],
        extensions: vec![
            ".ts".into(),
            ".tsx".into(),
            ".mts".into(),
            ".cts".into(),
            ".js".into(),
            ".jsx".into(),
            ".mjs".into(),
            ".cjs".into(),
            ".json".into(),
        ],
        main_fields: vec![
            "source".into(),
            "types".into(),
            "typings".into(),
            "module".into(),
            "main".into(),
        ],
        ..ResolveOptions::default()
    })
}

/// Fast mtime hash of root `tsconfig*.json` and `package.json` files to auto-invalidate cache.
fn compute_config_stamp(root: &Path) -> u64 {
    let mut hash: u64 = 14_695_981_039_346_656_037;
    let Ok(entries) = fs::read_dir(root) else {
        return hash;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| {
            name == "package.json"
                || (name.starts_with("tsconfig") && name.ends_with(".json"))
                || name == "jsconfig.json"
        })
        .collect();
    names.sort();
    for name in names {
        hash_config_meta(&mut hash, &root.join(&name));
    }
    // Also hash direct workspace member manifests (bounded to 64 entries) so edits to sub-package
    // `package.json` `"imports"`/`"exports"` or `tsconfig.json` invalidate the cached resolver.
    let mut checked = 0usize;
    for parent in ["packages", "apps", "extensions", "libs"] {
        if checked >= 64 {
            break;
        }
        let parent_dir = root.join(parent);
        let Ok(sub_entries) = fs::read_dir(&parent_dir) else {
            continue;
        };
        let mut sub_names: Vec<String> = sub_entries
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        sub_names.sort();
        for sub in sub_names {
            if checked >= 64 {
                break;
            }
            checked += 1;
            let sub_dir = parent_dir.join(&sub);
            hash_config_meta(&mut hash, &sub_dir.join("package.json"));
            hash_config_meta(&mut hash, &sub_dir.join("tsconfig.json"));
        }
    }
    hash
}

fn hash_config_meta(hash: &mut u64, path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos() as u64);
        *hash ^= secs ^ meta.len();
        *hash = hash.wrapping_mul(1_099_511_628_211);
    }
}

fn rel_display(path: &Path, root: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_under_node_modules(rel: &Path) -> bool {
    rel.components()
        .any(|c| matches!(c, Component::Normal(s) if s == "node_modules"))
}

/// Probe `dist/` or `build/` resolved workspace outputs back to matching `src/` TypeScript sources.
fn probe_dist_to_src(resolved: &Path, root: &Path) -> Option<PathBuf> {
    let rel = resolved.strip_prefix(root).ok()?;
    if is_under_node_modules(rel) {
        return None;
    }
    let comps: Vec<_> = resolved.components().collect();
    for (idx, comp) in comps.iter().enumerate().rev() {
        let Component::Normal(name) = comp else {
            continue;
        };
        if *name != "dist" && *name != "build" {
            continue;
        }
        let mut pkg_root = PathBuf::new();
        for c in &comps[..idx] {
            pkg_root.push(c.as_os_str());
        }
        if !pkg_root.starts_with(root) {
            continue;
        }
        let src_dir = pkg_root.join("src");
        if !src_dir.is_dir() {
            continue;
        }
        let mut tail = PathBuf::new();
        for c in &comps[idx + 1..] {
            tail.push(c.as_os_str());
        }
        let tail_str = tail.to_string_lossy();
        let stem_str = tail_str
            .strip_suffix(".d.ts")
            .or_else(|| tail_str.strip_suffix(".d.mts"))
            .or_else(|| tail_str.strip_suffix(".d.cts"))
            .or_else(|| tail_str.strip_suffix(".js"))
            .or_else(|| tail_str.strip_suffix(".mjs"))
            .or_else(|| tail_str.strip_suffix(".cjs"))
            .or_else(|| tail_str.strip_suffix(".jsx"))
            .unwrap_or(&tail_str);
        for ext in [".ts", ".tsx", ".mts", ".cts"] {
            let candidate = src_dir.join(format!("{stem_str}{ext}"));
            if candidate.is_file() {
                if let Ok(canon) = candidate.canonicalize() {
                    if let Ok(rel_cand) = canon.strip_prefix(root) {
                        if !is_under_node_modules(rel_cand) {
                            return Some(canon);
                        }
                    }
                }
            }
        }
        for idx_name in ["index.ts", "index.tsx", "index.mts"] {
            let candidate = src_dir.join(stem_str).join(idx_name);
            if candidate.is_file() {
                if let Ok(canon) = candidate.canonicalize() {
                    if let Ok(rel_cand) = canon.strip_prefix(root) {
                        if !is_under_node_modules(rel_cand) {
                            return Some(canon);
                        }
                    }
                }
            }
        }
    }
    None
}

enum SpecifierResolution {
    Workspace(PathBuf),
    ExternalPackage(PathBuf),
    Builtin,
    Unresolved,
}

fn resolve_specifier(
    resolver: &Resolver,
    from_file: &Path,
    specifier: &str,
    canonical_root: &Path,
) -> SpecifierResolution {
    if specifier.starts_with("node:") {
        return SpecifierResolution::Builtin;
    }
    if specifier.starts_with('#') && specifier.replace('\\', "/").split('/').any(|seg| seg == "..") {
        return SpecifierResolution::Unresolved;
    }
    match resolver.resolve_file(from_file, specifier) {
        Ok(res) => {
            let raw_path = res.into_path_buf();
            let canonical = raw_path.canonicalize().unwrap_or_else(|_| normalize_path(&raw_path));
            if specifier.starts_with('#') {
                if let Some(pkg_dir) = find_nearest_pkg_dir_with_imports(from_file, canonical_root) {
                    let pkg_canon = pkg_dir.canonicalize().unwrap_or_else(|_| normalize_path(&pkg_dir));
                    if canonical.strip_prefix(&pkg_canon).is_err() {
                        let norm_raw = normalize_path(&raw_path);
                        let escaped_via_local_symlink = norm_raw.starts_with(&pkg_dir) || norm_raw.starts_with(&pkg_canon);
                        let in_other_workspace_pkg = !escaped_via_local_symlink
                            && collect_workspace_member_dirs(canonical_root).into_iter().any(|m| {
                                let mc = m.canonicalize().unwrap_or_else(|_| normalize_path(&m));
                                mc != pkg_canon && canonical.strip_prefix(&mc).is_ok()
                            });
                        if !in_other_workspace_pkg {
                            return SpecifierResolution::Unresolved;
                        }
                    }
                }
            }
            if let Ok(rel) = canonical.strip_prefix(canonical_root) {
                if !is_under_node_modules(rel) {
                    let final_path = probe_dist_to_src(&canonical, canonical_root).unwrap_or(canonical);
                    return SpecifierResolution::Workspace(final_path);
                }
            }
            SpecifierResolution::ExternalPackage(canonical)
        }
        Err(ResolveError::Builtin { .. }) => SpecifierResolution::Builtin,
        Err(_) => {
            if specifier.starts_with('#') {
                if let Some(p) = resolve_package_subpath_import(from_file, specifier, canonical_root) {
                    return SpecifierResolution::Workspace(p);
                }
            } else if !specifier.starts_with('.') && !specifier.starts_with('/') {
                if let Some(p) = resolve_monorepo_workspace_package(specifier, canonical_root) {
                    return SpecifierResolution::Workspace(p);
                }
            }
            SpecifierResolution::Unresolved
        }
    }
}

fn probe_workspace_ts_file(candidate: &Path, canonical_root: &Path) -> Option<PathBuf> {
    let check = |p: &Path| -> Option<PathBuf> {
        if !p.is_file() {
            return None;
        }
        let canon = p.canonicalize().unwrap_or_else(|_| normalize_path(p));
        let rel = canon.strip_prefix(canonical_root).ok()?;
        if is_under_node_modules(rel) {
            return None;
        }
        Some(probe_dist_to_src(&canon, canonical_root).unwrap_or(canon))
    };
    if let Some(hit) = check(candidate) {
        return Some(hit);
    }
    let cand_str = candidate.to_string_lossy();
    for (js_ext, ts_exts) in [
        (".js", &[".ts", ".tsx", ".js", ".jsx"][..]),
        (".mjs", &[".mts", ".mjs"][..]),
        (".cjs", &[".cts", ".cjs"][..]),
        (".jsx", &[".tsx", ".jsx"][..]),
    ] {
        if let Some(stem) = cand_str.strip_suffix(js_ext) {
            for ext in ts_exts {
                if let Some(hit) = check(&PathBuf::from(format!("{stem}{ext}"))) {
                    return Some(hit);
                }
            }
        }
    }
    for ext in [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"] {
        if let Some(hit) = check(&PathBuf::from(format!("{cand_str}{ext}"))) {
            return Some(hit);
        }
    }
    for idx in ["index.ts", "index.tsx", "index.mts", "index.cts", "index.js", "index.jsx", "index.mjs"] {
        if let Some(hit) = check(&candidate.join(idx)) {
            return Some(hit);
        }
    }
    None
}

fn extract_condition_targets(val: &serde_json::Value, out: &mut Vec<String>) {
    match val {
        serde_json::Value::String(s) => {
            if !s.is_empty() && !out.iter().any(|x| x == s) {
                out.push(s.clone());
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                extract_condition_targets(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            for key in ["typescript", "source", "development", "types", "import", "node", "default"] {
                if let Some(v) = map.get(key) {
                    extract_condition_targets(v, out);
                }
            }
            for (k, v) in map {
                if !matches!(
                    k.as_str(),
                    "typescript" | "source" | "development" | "types" | "import" | "node" | "default"
                ) {
                    extract_condition_targets(v, out);
                }
            }
        }
        _ => {}
    }
}

fn match_subpath_pattern<'a>(pattern: &'a str, key: &'a str) -> Option<Option<&'a str>> {
    if pattern == key {
        return Some(None);
    }
    let (prefix, suffix) = pattern.split_once('*')?;
    if suffix.contains('*') {
        return None;
    }
    let rest = key.strip_prefix(prefix)?;
    let captured = rest.strip_suffix(suffix)?;
    Some(Some(captured))
}

fn resolve_subpath_map_entry(
    map: &serde_json::Map<String, serde_json::Value>,
    key: &str,
    pkg_dir: &Path,
    canonical_root: &Path,
) -> Option<PathBuf> {
    let has_dotdot_segment = |s: &str| s.replace('\\', "/").split('/').any(|seg| seg == "..");
    let pkg_canon = pkg_dir.canonicalize().unwrap_or_else(|_| normalize_path(pkg_dir));
    let is_imports_key = key.starts_with('#');
    let resolve_target = |t: &str, captured: Option<&str>| -> Option<PathBuf> {
        if let Some(cap) = captured {
            if has_dotdot_segment(cap) || cap.starts_with('/') || cap.starts_with('\\') {
                return None;
            }
        }
        if t.starts_with("./") {
            if has_dotdot_segment(t) {
                return None;
            }
            let expanded = match captured {
                Some(cap) => t.replace('*', cap),
                None => t.to_string(),
            };
            if has_dotdot_segment(&expanded) {
                return None;
            }
            let hit = probe_workspace_ts_file(&pkg_dir.join(expanded.trim_start_matches("./")), canonical_root)?;
            let hit_canon = hit.canonicalize().unwrap_or_else(|_| normalize_path(&hit));
            if hit_canon.strip_prefix(&pkg_canon).is_err() {
                return None;
            }
            return Some(hit);
        }
        if is_imports_key && !t.starts_with('.') && !t.starts_with('/') && !t.starts_with('\\') && !has_dotdot_segment(t) {
            let expanded = match captured {
                Some(cap) => t.replace('*', cap),
                None => t.to_string(),
            };
            if !has_dotdot_segment(&expanded) {
                return resolve_monorepo_workspace_package(&expanded, canonical_root);
            }
        }
        None
    };
    // 1. Exact key match first
    if let Some(val) = map.get(key) {
        let mut targets = Vec::new();
        extract_condition_targets(val, &mut targets);
        for t in targets {
            if let Some(hit) = resolve_target(&t, None) {
                return Some(hit);
            }
        }
    }
    // 2. Wildcard patterns sorted by longest prefix specificity
    let mut wildcards: Vec<(&str, &serde_json::Value, &str)> = Vec::new();
    for (pat, val) in map {
        if let Some(Some(captured)) = match_subpath_pattern(pat, key) {
            wildcards.push((pat.as_str(), val, captured));
        }
    }
    wildcards.sort_by(|a, b| {
        let pa = a.0.split('*').next().map_or(0, str::len);
        let pb = b.0.split('*').next().map_or(0, str::len);
        pb.cmp(&pa).then_with(|| b.0.len().cmp(&a.0.len()))
    });
    for (_, val, captured) in wildcards {
        let mut targets = Vec::new();
        extract_condition_targets(val, &mut targets);
        for t in targets {
            if let Some(hit) = resolve_target(&t, Some(captured)) {
                return Some(hit);
            }
        }
    }
    None
}

fn find_nearest_pkg_dir_with_imports(from_file: &Path, canonical_root: &Path) -> Option<PathBuf> {
    let mut cur = from_file.parent()?;
    for _ in 0..16 {
        let pkg_path = cur.join("package.json");
        if pkg_path.is_file() {
            if let Ok(raw) = fs::read_to_string(&pkg_path) {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if json.get("imports").and_then(|v| v.as_object()).is_some() {
                        return Some(cur.to_path_buf());
                    }
                }
            }
        }
        if cur == canonical_root {
            break;
        }
        cur = cur.parent()?;
        if !cur.starts_with(canonical_root) {
            break;
        }
    }
    None
}

fn resolve_package_subpath_import(
    from_file: &Path,
    specifier: &str,
    canonical_root: &Path,
) -> Option<PathBuf> {
    let mut cur = from_file.parent()?;
    for _ in 0..16 {
        let pkg_path = cur.join("package.json");
        if pkg_path.is_file() {
            if let Ok(raw) = fs::read_to_string(&pkg_path) {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(imports_map) = json.get("imports").and_then(|v| v.as_object()) {
                        if let Some(hit) = resolve_subpath_map_entry(imports_map, specifier, cur, canonical_root) {
                            return Some(hit);
                        }
                    }
                }
            }
        }
        if cur == canonical_root {
            break;
        }
        cur = cur.parent()?;
        if !cur.starts_with(canonical_root) {
            break;
        }
    }
    None
}

fn split_bare_package_specifier(specifier: &str) -> Option<(String, String)> {
    if let Some(rest) = specifier.strip_prefix('@') {
        let mut parts = rest.splitn(3, '/');
        let scope = parts.next()?;
        let pkg = parts.next()?;
        if scope.is_empty() || pkg.is_empty() {
            return None;
        }
        let name = format!("@{scope}/{pkg}");
        let subpath = match parts.next() {
            Some(sub) if !sub.is_empty() => format!("./{sub}"),
            _ => ".".to_string(),
        };
        Some((name, subpath))
    } else {
        let mut parts = specifier.splitn(2, '/');
        let pkg = parts.next()?;
        if pkg.is_empty() {
            return None;
        }
        let subpath = match parts.next() {
            Some(sub) if !sub.is_empty() => format!("./{sub}"),
            _ => ".".to_string(),
        };
        Some((pkg.to_string(), subpath))
    }
}

fn collect_workspace_member_dirs(canonical_root: &Path) -> Vec<PathBuf> {
    let mut parent_globs: Vec<String> = Vec::new();
    if let Ok(raw) = fs::read_to_string(canonical_root.join("package.json")) {
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) {
            let arr = json
                .get("workspaces")
                .and_then(|w| w.as_array().or_else(|| w.get("packages").and_then(|p| p.as_array())));
            if let Some(items) = arr {
                for item in items {
                    if let Some(s) = item.as_str() {
                        let clean = s.trim().trim_start_matches("./");
                        if !clean.is_empty() && !clean.starts_with('!') {
                            parent_globs.push(clean.to_string());
                        }
                    }
                }
            }
        }
    }
    if parent_globs.is_empty() {
        for fallback in ["packages/*", "apps/*", "extensions/*", "libs/*"] {
            parent_globs.push(fallback.to_string());
        }
    }
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    for pattern in parent_globs {
        if let Some(prefix) = pattern.strip_suffix("/*").or_else(|| pattern.strip_suffix("/**")) {
            let base = canonical_root.join(prefix);
            if let Ok(entries) = fs::read_dir(&base) {
                for ent in entries.flatten() {
                    let p = ent.path();
                    if p.is_dir() && p.join("package.json").is_file() && seen.insert(p.clone()) {
                        dirs.push(p);
                    }
                }
            }
        } else {
            let p = canonical_root.join(&pattern);
            if p.is_dir() && p.join("package.json").is_file() && seen.insert(p.clone()) {
                dirs.push(p);
            }
        }
    }
    dirs
}

fn resolve_monorepo_workspace_package(specifier: &str, canonical_root: &Path) -> Option<PathBuf> {
    let (pkg_name, subpath) = split_bare_package_specifier(specifier)?;
    for member_dir in collect_workspace_member_dirs(canonical_root) {
        let Ok(raw) = fs::read_to_string(member_dir.join("package.json")) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        if json.get("name").and_then(|v| v.as_str()) != Some(pkg_name.as_str()) {
            continue;
        }
        if let Some(exports) = json.get("exports") {
            match exports {
                serde_json::Value::String(s) if subpath == "." => {
                    if let Some(hit) = probe_workspace_ts_file(&member_dir.join(s.trim_start_matches("./")), canonical_root) {
                        return Some(hit);
                    }
                }
                serde_json::Value::Object(map) => {
                    let has_subpath_keys = map.keys().any(|k| k.starts_with('.'));
                    if has_subpath_keys {
                        if let Some(hit) = resolve_subpath_map_entry(map, &subpath, &member_dir, canonical_root) {
                            return Some(hit);
                        }
                    } else if subpath == "." {
                        let mut targets = Vec::new();
                        extract_condition_targets(exports, &mut targets);
                        for t in targets {
                            if let Some(hit) = probe_workspace_ts_file(&member_dir.join(t.trim_start_matches("./")), canonical_root) {
                                return Some(hit);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        if subpath == "." {
            for field in ["source", "types", "typings", "module", "main"] {
                if let Some(entry) = json.get(field).and_then(|v| v.as_str()) {
                    if let Some(hit) = probe_workspace_ts_file(&member_dir.join(entry.trim_start_matches("./")), canonical_root) {
                        return Some(hit);
                    }
                }
            }
            if let Some(hit) = probe_workspace_ts_file(&member_dir.join("src/index"), canonical_root) {
                return Some(hit);
            }
        } else {
            let rel_sub = subpath.trim_start_matches("./");
            if let Some(hit) = probe_workspace_ts_file(&member_dir.join(rel_sub), canonical_root) {
                return Some(hit);
            }
            if let Some(hit) = probe_workspace_ts_file(&member_dir.join("src").join(rel_sub), canonical_root) {
                return Some(hit);
            }
        }
    }
    None
}

fn parse_js_ts(content: &str, lang: Lang) -> Option<tree_sitter::Tree> {
    let grammar = outline_language(lang)?;
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&grammar).ok()?;
    parser.parse(content, None)
}

fn unquote_string(raw: &str) -> String {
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

fn extract_ast_imports(content: &str, lang: Lang) -> Vec<AstImport> {
    let Some(tree) = parse_js_ts(content, lang) else {
        return Vec::new();
    };
    let bytes = content.as_bytes();
    let root = tree.root_node();
    let mut imports = Vec::new();
    let mut cursor = root.walk();

    for child in root.children(&mut cursor) {
        match child.kind() {
            "import_statement" => {
                let Some(source_node) = child.child_by_field_name("source") else {
                    continue;
                };
                let Ok(raw_spec) = source_node.utf8_text(bytes) else {
                    continue;
                };
                let specifier = unquote_string(raw_spec);
                if specifier.is_empty() {
                    continue;
                }
                let stmt_text = child.utf8_text(bytes).unwrap_or("");
                let stmt_type_only = stmt_text.trim_start().starts_with("import type ");
                let mut symbols = Vec::new();

                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "import_clause" {
                        collect_import_clause(sub, bytes, &mut symbols);
                    }
                }
                imports.push(AstImport {
                    specifier,
                    type_only: stmt_type_only,
                    start_line: child.start_position().row as u32 + 1,
                    end_line: child.end_position().row as u32 + 1,
                    symbols,
                });
            }
            "export_statement" => {
                let Some(source_node) = child.child_by_field_name("source") else {
                    continue;
                };
                let Ok(raw_spec) = source_node.utf8_text(bytes) else {
                    continue;
                };
                let specifier = unquote_string(raw_spec);
                if specifier.is_empty() {
                    continue;
                }
                let stmt_text = child.utf8_text(bytes).unwrap_or("");
                let stmt_type_only = stmt_text.trim_start().starts_with("export type ");
                let mut symbols = Vec::new();
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "export_clause" {
                        collect_export_clause_as_imports(sub, bytes, &mut symbols);
                    } else if sub.kind() == "namespace_export" {
                        let mut c3 = sub.walk();
                        let alias = sub
                            .children(&mut c3)
                            .find(|n| n.kind() == "identifier")
                            .and_then(|n| n.utf8_text(bytes).ok())
                            .unwrap_or("*");
                        symbols.push(ImportedSymbolSpec {
                            imported: "*".into(),
                            local: alias.into(),
                        });
                    }
                }
                imports.push(AstImport {
                    specifier,
                    type_only: stmt_type_only,
                    start_line: child.start_position().row as u32 + 1,
                    end_line: child.end_position().row as u32 + 1,
                    symbols,
                });
            }
            _ => {}
        }
    }
    imports
}

fn collect_import_clause(
    clause: tree_sitter::Node,
    bytes: &[u8],
    out: &mut Vec<ImportedSymbolSpec>,
) {
    let mut cursor = clause.walk();
    for child in clause.children(&mut cursor) {
        match child.kind() {
            "identifier" => {
                if let Ok(name) = child.utf8_text(bytes) {
                    out.push(ImportedSymbolSpec {
                        imported: "default".into(),
                        local: name.into(),
                    });
                }
            }
            "namespace_import" => {
                let mut c2 = child.walk();
                let ident = child
                    .children(&mut c2)
                    .find(|n| n.kind() == "identifier")
                    .and_then(|n| n.utf8_text(bytes).ok());
                if let Some(ident) = ident {
                    out.push(ImportedSymbolSpec {
                        imported: "*".into(),
                        local: ident.into(),
                    });
                }
            }
            "named_imports" => {
                let mut c2 = child.walk();
                for spec in child.children(&mut c2) {
                    if spec.kind() != "import_specifier" {
                        continue;
                    }
                    let name_node = spec.child_by_field_name("name");
                    let alias_node = spec.child_by_field_name("alias");
                    let Some(imported) = name_node.and_then(|n| n.utf8_text(bytes).ok()) else {
                        continue;
                    };
                    let local = alias_node
                        .and_then(|n| n.utf8_text(bytes).ok())
                        .unwrap_or(imported);
                    out.push(ImportedSymbolSpec {
                        imported: imported.into(),
                        local: local.into(),
                    });
                }
            }
            _ => {}
        }
    }
}

fn collect_export_clause_as_imports(
    clause: tree_sitter::Node,
    bytes: &[u8],
    out: &mut Vec<ImportedSymbolSpec>,
) {
    let mut cursor = clause.walk();
    for spec in clause.children(&mut cursor) {
        if spec.kind() != "export_specifier" {
            continue;
        }
        let name_node = spec.child_by_field_name("name");
        let alias_node = spec.child_by_field_name("alias");
        let Some(original) = name_node.and_then(|n| n.utf8_text(bytes).ok()) else {
            continue;
        };
        let exported = alias_node
            .and_then(|n| n.utf8_text(bytes).ok())
            .unwrap_or(original);
        out.push(ImportedSymbolSpec {
            imported: original.into(),
            local: exported.into(),
        });
    }
}

struct ParsedModuleInfo {
    /// Local top-level symbol definitions: name -> (start_line, end_line)
    definitions: HashMap<String, (u32, u32)>,
    /// Re-export statements in this file
    re_exports: Vec<AstReExport>,
}

fn analyze_module_exports(path: &Path) -> Option<ParsedModuleInfo> {
    let content = fs::read_to_string(path).ok()?;
    let FileType::Code(lang) = detect_file_type(path) else {
        return None;
    };
    let tree = parse_js_ts(&content, lang)?;
    let bytes = content.as_bytes();
    let root = tree.root_node();

    let mut definitions = HashMap::new();
    let mut re_exports = Vec::new();
    let mut cursor = root.walk();

    for child in root.children(&mut cursor) {
        match child.kind() {
            "export_statement" => {
                if let Some(source_node) = child.child_by_field_name("source") {
                    if let Ok(raw_spec) = source_node.utf8_text(bytes) {
                        let specifier = unquote_string(raw_spec);
                        if !specifier.is_empty() {
                            let mut has_clause = false;
                            let mut c2 = child.walk();
                            for sub in child.children(&mut c2) {
                                match sub.kind() {
                                    "export_clause" => {
                                        has_clause = true;
                                        let mut c3 = sub.walk();
                                        for spec in sub.children(&mut c3) {
                                            if spec.kind() != "export_specifier" {
                                                continue;
                                            }
                                            let Some(orig) = spec
                                                .child_by_field_name("name")
                                                .and_then(|n| n.utf8_text(bytes).ok())
                                            else {
                                                continue;
                                            };
                                            let exported = spec
                                                .child_by_field_name("alias")
                                                .and_then(|n| n.utf8_text(bytes).ok())
                                                .unwrap_or(orig);
                                            re_exports.push(AstReExport {
                                                specifier: specifier.clone(),
                                                kind: ReExportKind::Named {
                                                    exported: exported.into(),
                                                    original: orig.into(),
                                                },
                                            });
                                        }
                                    }
                                    "namespace_export" => {
                                        has_clause = true;
                                        let mut c3 = sub.walk();
                                        let alias = sub
                                            .children(&mut c3)
                                            .find(|n| n.kind() == "identifier")
                                            .and_then(|n| n.utf8_text(bytes).ok());
                                        if let Some(alias) = alias {
                                            re_exports.push(AstReExport {
                                                specifier: specifier.clone(),
                                                kind: ReExportKind::Namespace {
                                                    exported: alias.into(),
                                                },
                                            });
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            if !has_clause {
                                // `export * from "./sub"`
                                re_exports.push(AstReExport {
                                    specifier,
                                    kind: ReExportKind::Star,
                                });
                            }
                        }
                    }
                } else {
                    // Local export declaration (`export function foo`, `export default ...`, `export { foo }`)
                    let stmt_text = child.utf8_text(bytes).unwrap_or("");
                    let start = child.start_position().row as u32 + 1;
                    let end = child.end_position().row as u32 + 1;
                    if stmt_text.trim_start().starts_with("export default") {
                        definitions.entry("default".into()).or_insert((start, end));
                    }
                    if let Some(decl) = child.child_by_field_name("declaration") {
                        record_declaration_names(decl, bytes, start, end, &mut definitions);
                    } else {
                        let mut c2 = child.walk();
                        for sub in child.children(&mut c2) {
                            record_declaration_names(sub, bytes, start, end, &mut definitions);
                        }
                    }
                }
            }
            _ => {
                let start = child.start_position().row as u32 + 1;
                let end = child.end_position().row as u32 + 1;
                record_declaration_names(child, bytes, start, end, &mut definitions);
            }
        }
    }

    Some(ParsedModuleInfo {
        definitions,
        re_exports,
    })
}

fn record_declaration_names(
    node: tree_sitter::Node,
    bytes: &[u8],
    start: u32,
    end: u32,
    definitions: &mut HashMap<String, (u32, u32)>,
) {
    match node.kind() {
        "function_declaration"
        | "generator_function_declaration"
        | "class_declaration"
        | "abstract_class_declaration"
        | "interface_declaration"
        | "type_alias_declaration"
        | "enum_declaration" => {
            if let Some(name) = node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                definitions.entry(name.into()).or_insert((start, end));
            }
        }
        "lexical_declaration" | "variable_declaration" => {
            let mut cursor = node.walk();
            for child in node.children(&mut cursor) {
                if child.kind() == "variable_declarator" {
                    if let Some(name_node) = child.child_by_field_name("name") {
                        if name_node.kind() == "identifier" {
                            if let Ok(name) = name_node.utf8_text(bytes) {
                                definitions.entry(name.into()).or_insert((start, end));
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

/// Chase up to `MAX_BARREL_HOPS` cycle-guarded barrel re-exports for `symbol_name`.
fn chase_barrel_symbol(
    resolver: &Resolver,
    target_path: &Path,
    symbol_name: &str,
    canonical_root: &Path,
    module_cache: &mut HashMap<PathBuf, Option<ParsedModuleInfo>>,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
) -> Option<(PathBuf, Option<(u32, u32)>, usize)> {
    let info = module_cache
        .entry(target_path.to_path_buf())
        .or_insert_with(|| analyze_module_exports(target_path));
    let Some(info) = info.as_ref() else {
        return None;
    };

    // Found local definition in this module!
    if let Some(&span) = info.definitions.get(symbol_name) {
        return Some((target_path.to_path_buf(), Some(span), depth));
    }

    if depth >= MAX_BARREL_HOPS || symbol_name == "*" {
        return None;
    }

    // Clone re-exports to release borrow on module_cache.
    let re_exports = info.re_exports.clone();

    // Pass 1: explicit named or namespace re-exports.
    for re_exp in &re_exports {
        match &re_exp.kind {
            ReExportKind::Named { exported, original } if exported == symbol_name => {
                if let SpecifierResolution::Workspace(next_path) =
                    resolve_specifier(resolver, target_path, &re_exp.specifier, canonical_root)
                {
                    if visited.insert(next_path.clone()) {
                        let found = chase_barrel_symbol(
                            resolver,
                            &next_path,
                            original,
                            canonical_root,
                            module_cache,
                            visited,
                            depth + 1,
                        );
                        if let Some(hit) = found {
                            return Some(hit);
                        }
                        // Even if the leaf file didn't have a top-level AST match (e.g. CJS/ambient),
                        // return the chased target file with hop count.
                        return Some((next_path, None, depth + 1));
                    }
                }
            }
            ReExportKind::Namespace { exported } if exported == symbol_name => {
                if let SpecifierResolution::Workspace(next_path) =
                    resolve_specifier(resolver, target_path, &re_exp.specifier, canonical_root)
                {
                    return Some((next_path, None, depth + 1));
                }
            }
            _ => {}
        }
    }

    // Pass 2: wildcard `export * from "./sub"`.
    for re_exp in &re_exports {
        if !matches!(re_exp.kind, ReExportKind::Star) {
            continue;
        }
        if let SpecifierResolution::Workspace(next_path) =
            resolve_specifier(resolver, target_path, &re_exp.specifier, canonical_root)
        {
            if visited.insert(next_path.clone()) {
                if let Some(hit) = chase_barrel_symbol(
                    resolver,
                    &next_path,
                    symbol_name,
                    canonical_root,
                    module_cache,
                    visited,
                    depth + 1,
                ) {
                    return Some(hit);
                }
            }
        }
    }

    None
}

fn resolve_js_ts_imports(
    resolver: &Resolver,
    canonical_file: &Path,
    content: &str,
    lang: Lang,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let ast_imports = extract_ast_imports(content, lang);
    let mut module_cache: HashMap<PathBuf, Option<ParsedModuleInfo>> = HashMap::new();
    let mut results = Vec::with_capacity(ast_imports.len());

    for imp in ast_imports {
        match resolve_specifier(resolver, canonical_file, &imp.specifier, canonical_root) {
            SpecifierResolution::Workspace(target_path) => {
                let mut max_hops = 0usize;
                let mut resolved_symbols = Vec::with_capacity(imp.symbols.len());
                for sym in &imp.symbols {
                    let mut visited = HashSet::new();
                    visited.insert(canonical_file.to_path_buf());
                    visited.insert(target_path.clone());
                    let (def_path, span, hops) = chase_barrel_symbol(
                        resolver,
                        &target_path,
                        &sym.imported,
                        canonical_root,
                        &mut module_cache,
                        &mut visited,
                        0,
                    )
                    .unwrap_or_else(|| (target_path.clone(), None, 0));
                    if hops > max_hops {
                        max_hops = hops;
                    }
                    resolved_symbols.push(ResolvedSymbolTarget {
                        name: sym.imported.clone(),
                        local_name: sym.local.clone(),
                        defined_in: rel_display(&def_path, canonical_root),
                        canonical_path: def_path.to_string_lossy().into_owned(),
                        start_line: span.map(|(s, _)| s),
                        end_line: span.map(|(_, e)| e),
                        hops,
                    });
                }

                // If all symbols chased to the exact same single workspace file,
                // surface that chased file as the primary resolved target while keeping `barrel_hops`.
                let primary_path = if !resolved_symbols.is_empty()
                    && resolved_symbols
                        .iter()
                        .all(|s| s.canonical_path == resolved_symbols[0].canonical_path)
                {
                    PathBuf::from(&resolved_symbols[0].canonical_path)
                } else {
                    target_path.clone()
                };

                results.push(ResolvedImportEntry {
                    specifier: imp.specifier,
                    kind: "workspace",
                    resolved_path: Some(rel_display(&primary_path, canonical_root)),
                    canonical_path: Some(primary_path.to_string_lossy().into_owned()),
                    type_only: imp.type_only,
                    start_line: imp.start_line,
                    end_line: imp.end_line,
                    barrel_hops: max_hops,
                    symbols: resolved_symbols,
                });
            }
            SpecifierResolution::ExternalPackage(pkg_path) => {
                let rel_pkg = rel_display(&pkg_path, canonical_root);
                let canon_pkg = pkg_path.to_string_lossy().into_owned();
                let ext_symbols = imp
                    .symbols
                    .iter()
                    .map(|sym| ResolvedSymbolTarget {
                        name: sym.imported.clone(),
                        local_name: sym.local.clone(),
                        defined_in: rel_pkg.clone(),
                        canonical_path: canon_pkg.clone(),
                        start_line: None,
                        end_line: None,
                        hops: 0,
                    })
                    .collect();
                results.push(ResolvedImportEntry {
                    specifier: imp.specifier,
                    kind: "external_package",
                    resolved_path: Some(rel_pkg),
                    canonical_path: Some(canon_pkg),
                    type_only: imp.type_only,
                    start_line: imp.start_line,
                    end_line: imp.end_line,
                    barrel_hops: 0,
                    symbols: ext_symbols,
                });
            }
            SpecifierResolution::Builtin => {
                results.push(ResolvedImportEntry {
                    specifier: imp.specifier,
                    kind: "builtin",
                    resolved_path: None,
                    canonical_path: None,
                    type_only: imp.type_only,
                    start_line: imp.start_line,
                    end_line: imp.end_line,
                    barrel_hops: 0,
                    symbols: Vec::new(),
                });
            }
            SpecifierResolution::Unresolved => {
                results.push(ResolvedImportEntry {
                    specifier: imp.specifier,
                    kind: "unresolved",
                    resolved_path: None,
                    canonical_path: None,
                    type_only: imp.type_only,
                    start_line: imp.start_line,
                    end_line: imp.end_line,
                    barrel_hops: 0,
                    symbols: Vec::new(),
                });
            }
        }
    }

    results
}

fn parse_with_lang(content: &str, lang: Lang) -> Option<tree_sitter::Tree> {
    let grammar = outline_language(lang)?;
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&grammar).ok()?;
    parser.parse(content, None)
}

fn canonical_under_root(candidate: &Path, canonical_root: &Path) -> Option<PathBuf> {
    if !candidate.is_file() {
        return None;
    }
    let canon = candidate.canonicalize().ok()?;
    if canon.starts_with(canonical_root) {
        Some(canon)
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Go: nearest ancestor `go.mod` + multi-file package declaration map + siblings
// ---------------------------------------------------------------------------

fn find_nearest_go_mod(from_file: &Path, canonical_root: &Path) -> Option<(PathBuf, String)> {
    let mut dir = from_file.parent()?;
    loop {
        let go_mod_path = dir.join("go.mod");
        if go_mod_path.is_file() {
            if let Ok(go_mod) = fs::read_to_string(&go_mod_path) {
                for line in go_mod.lines() {
                    let trimmed = line.trim();
                    if let Some(rest) = trimmed.strip_prefix("module ") {
                        let module = rest
                            .split("//")
                            .next()
                            .unwrap_or("")
                            .trim()
                            .trim_matches('"');
                        if !module.is_empty() {
                            let canon_dir = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
                            return Some((canon_dir, module.to_string()));
                        }
                    }
                }
            }
        }
        if dir == canonical_root {
            break;
        }
        let Some(parent) = dir.parent() else {
            break;
        };
        if !parent.starts_with(canonical_root) && parent != canonical_root {
            break;
        }
        dir = parent;
    }
    None
}

struct GoImportSpec {
    specifier: String,
    alias: Option<String>,
    start_line: u32,
    end_line: u32,
}

struct GoFileSummary {
    package_name: Option<String>,
    /// Top-level declarations (func, type, var, const): name -> (start_line, end_line)
    decls: HashMap<String, (u32, u32)>,
}

fn analyze_go_file(content: &str) -> GoFileSummary {
    let mut package_name = None;
    let mut decls = HashMap::new();
    let Some(tree) = parse_with_lang(content, Lang::Go) else {
        return GoFileSummary { package_name, decls };
    };
    let bytes = content.as_bytes();
    let root = tree.root_node();
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        let start = child.start_position().row as u32 + 1;
        let end = child.end_position().row as u32 + 1;
        match child.kind() {
            "package_clause" => {
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "package_identifier" {
                        if let Ok(name) = sub.utf8_text(bytes) {
                            package_name = Some(name.to_string());
                        }
                    }
                }
            }
            "function_declaration" => {
                if let Some(name) = child
                    .child_by_field_name("name")
                    .and_then(|n| n.utf8_text(bytes).ok())
                {
                    decls.entry(name.to_string()).or_insert((start, end));
                }
            }
            "type_declaration" => {
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "type_spec" || sub.kind() == "type_alias" {
                        if let Some(name) = sub
                            .child_by_field_name("name")
                            .and_then(|n| n.utf8_text(bytes).ok())
                        {
                            let s = sub.start_position().row as u32 + 1;
                            let e = sub.end_position().row as u32 + 1;
                            decls.entry(name.to_string()).or_insert((s, e));
                        }
                    }
                }
            }
            "var_declaration" | "const_declaration" => {
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "var_spec" || sub.kind() == "const_spec" {
                        let mut c3 = sub.walk();
                        for ident in sub.children_by_field_name("name", &mut c3) {
                            if let Ok(name) = ident.utf8_text(bytes) {
                                let s = sub.start_position().row as u32 + 1;
                                let e = sub.end_position().row as u32 + 1;
                                decls.entry(name.to_string()).or_insert((s, e));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    GoFileSummary { package_name, decls }
}

fn extract_go_imports_and_refs(
    content: &str,
) -> (
    Option<String>,
    Vec<GoImportSpec>,
    HashMap<String, HashSet<String>>,
    HashSet<String>,
) {
    let mut package_name = None;
    let mut imports = Vec::new();
    // qualifier -> set of field names accessed via `qualifier.Field`
    let mut selectors: HashMap<String, HashSet<String>> = HashMap::new();
    // bare identifiers referenced outside import/package clauses
    let mut bare_idents: HashSet<String> = HashSet::new();

    let Some(tree) = parse_with_lang(content, Lang::Go) else {
        return (package_name, imports, selectors, bare_idents);
    };
    let bytes = content.as_bytes();

    fn walk_node(
        node: tree_sitter::Node,
        bytes: &[u8],
        package_name: &mut Option<String>,
        imports: &mut Vec<GoImportSpec>,
        selectors: &mut HashMap<String, HashSet<String>>,
        bare_idents: &mut HashSet<String>,
    ) {
        match node.kind() {
            "package_clause" => {
                let mut c = node.walk();
                for sub in node.children(&mut c) {
                    if sub.kind() == "package_identifier" {
                        if let Ok(name) = sub.utf8_text(bytes) {
                            *package_name = Some(name.to_string());
                        }
                    }
                }
                return;
            }
            "import_spec" => {
                let path_text = node
                    .child_by_field_name("path")
                    .and_then(|n| n.utf8_text(bytes).ok())
                    .map(unquote_string)
                    .unwrap_or_default();
                if !path_text.is_empty() {
                    let alias = node
                        .child_by_field_name("name")
                        .and_then(|n| n.utf8_text(bytes).ok())
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    imports.push(GoImportSpec {
                        specifier: path_text,
                        alias,
                        start_line: node.start_position().row as u32 + 1,
                        end_line: node.end_position().row as u32 + 1,
                    });
                }
                return;
            }
            "selector_expression" => {
                if let (Some(op), Some(field)) = (
                    node.child_by_field_name("operand"),
                    node.child_by_field_name("field"),
                ) {
                    if op.kind() == "identifier" {
                        if let (Ok(pkg), Ok(sym)) = (op.utf8_text(bytes), field.utf8_text(bytes)) {
                            selectors
                                .entry(pkg.to_string())
                                .or_default()
                                .insert(sym.to_string());
                        }
                    }
                }
            }
            "qualified_type" => {
                if let (Some(pkg), Some(name)) = (
                    node.child_by_field_name("package"),
                    node.child_by_field_name("name"),
                ) {
                    if let (Ok(p), Ok(n)) = (pkg.utf8_text(bytes), name.utf8_text(bytes)) {
                        selectors
                            .entry(p.to_string())
                            .or_default()
                            .insert(n.to_string());
                    }
                }
            }
            "identifier" | "type_identifier" => {
                if let Ok(ident) = node.utf8_text(bytes) {
                    let parent_kind = node.parent().map(|p| p.kind());
                    let is_selector_field = matches!(
                        parent_kind,
                        Some("selector_expression") | Some("qualified_type")
                    ) && node
                        .parent()
                        .and_then(|p| p.child_by_field_name("field").or_else(|| p.child_by_field_name("name")))
                        .is_some_and(|f| f.id() == node.id());
                    if !is_selector_field {
                        bare_idents.insert(ident.to_string());
                    }
                }
            }
            _ => {}
        }
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            walk_node(child, bytes, package_name, imports, selectors, bare_idents);
        }
    }

    walk_node(
        tree.root_node(),
        bytes,
        &mut package_name,
        &mut imports,
        &mut selectors,
        &mut bare_idents,
    );
    (package_name, imports, selectors, bare_idents)
}

fn go_exported(name: &str) -> bool {
    name.chars().next().is_some_and(|c| c.is_uppercase())
}

fn resolve_go_imports(
    canonical_file: &Path,
    content: &str,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let mut results = Vec::new();
    let go_mod = find_nearest_go_mod(canonical_file, canonical_root);
    let (self_pkg, ast_imports, selectors, bare_idents) = extract_go_imports_and_refs(content);

    for imp in ast_imports {
        if let Some((mod_dir, prefix)) = &go_mod {
            let sub_rel = if imp.specifier == *prefix {
                Some("")
            } else {
                imp.specifier
                    .strip_prefix(prefix.as_str())
                    .and_then(|s| s.strip_prefix('/'))
            };
            if let Some(sub_rel) = sub_rel {
                let pkg_dir = if sub_rel.is_empty() {
                    mod_dir.clone()
                } else {
                    mod_dir.join(sub_rel)
                };
                if pkg_dir.is_dir() {
                    let mut go_files: Vec<PathBuf> = fs::read_dir(&pkg_dir)
                        .ok()
                        .into_iter()
                        .flatten()
                        .flatten()
                        .map(|e| e.path())
                        .filter(|p| {
                            p.extension().and_then(|e| e.to_str()) == Some("go")
                                && !p
                                    .file_name()
                                    .and_then(|n| n.to_str())
                                    .is_some_and(|n| n.ends_with("_test.go"))
                        })
                        .collect();
                    go_files.sort();
                    if !go_files.is_empty() {
                        let mut exported_map: HashMap<String, (PathBuf, u32, u32)> = HashMap::new();
                        let mut pkg_clause: Option<String> = None;
                        for gf in &go_files {
                            let Ok(gf_src) = fs::read_to_string(gf) else {
                                continue;
                            };
                            let canon = gf.canonicalize().unwrap_or_else(|_| gf.clone());
                            let summary = analyze_go_file(&gf_src);
                            if pkg_clause.is_none() {
                                pkg_clause = summary.package_name;
                            }
                            for (sym_name, (s, e)) in summary.decls {
                                if go_exported(&sym_name) {
                                    exported_map.entry(sym_name).or_insert((canon.clone(), s, e));
                                }
                            }
                        }

                        let fallback_pkg_name = imp
                            .specifier
                            .rsplit('/')
                            .next()
                            .unwrap_or("")
                            .to_string();
                        let qualifier = match imp.alias.as_deref() {
                            Some("_") => None,
                            Some(".") => Some(".".to_string()),
                            Some(explicit) => Some(explicit.to_string()),
                            None => pkg_clause.clone().or(Some(fallback_pkg_name.clone())),
                        };

                        let mut resolved_symbols: Vec<ResolvedSymbolTarget> = Vec::new();
                        if let Some(q) = qualifier.as_deref() {
                            let referenced: Vec<String> = if q == "." {
                                let mut list: Vec<String> = bare_idents
                                    .iter()
                                    .filter(|id| exported_map.contains_key(*id))
                                    .cloned()
                                    .collect();
                                list.sort();
                                list
                            } else if let Some(fields) = selectors.get(q) {
                                let mut list: Vec<String> = fields.iter().cloned().collect();
                                list.sort();
                                list
                            } else {
                                Vec::new()
                            };
                            for sym in referenced {
                                if let Some((def_path, s, e)) = exported_map.get(&sym) {
                                    resolved_symbols.push(ResolvedSymbolTarget {
                                        name: sym.clone(),
                                        local_name: sym,
                                        defined_in: rel_display(def_path, canonical_root),
                                        canonical_path: def_path.to_string_lossy().into_owned(),
                                        start_line: Some(*s),
                                        end_line: Some(*e),
                                        hops: 0,
                                    });
                                }
                            }
                        }

                        // Choose the best defining file:
                        // 1. If referenced symbols resolved to files, pick the most-referenced defining file.
                        // 2. Otherwise prefer `<pkg_name>.go` or `doc.go`, then first non-test `.go` file.
                        let primary_path = if !resolved_symbols.is_empty() {
                            let mut counts: HashMap<&str, usize> = HashMap::new();
                            for sym in &resolved_symbols {
                                *counts.entry(sym.canonical_path.as_str()).or_insert(0) += 1;
                            }
                            let best = counts
                                .into_iter()
                                .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(a.0)))
                                .map(|(p, _)| PathBuf::from(p))
                                .unwrap_or_else(|| go_files[0].clone());
                            best.canonicalize().unwrap_or(best)
                        } else {
                            let preferred_name = format!(
                                "{}.go",
                                pkg_clause.as_deref().unwrap_or(&fallback_pkg_name)
                            );
                            let chosen = go_files
                                .iter()
                                .find(|p| {
                                    p.file_name().and_then(|n| n.to_str()) == Some(preferred_name.as_str())
                                })
                                .or_else(|| {
                                    go_files.iter().find(|p| {
                                        p.file_name().and_then(|n| n.to_str()) == Some("doc.go")
                                    })
                                })
                                .unwrap_or(&go_files[0]);
                            chosen.canonicalize().unwrap_or_else(|_| chosen.clone())
                        };

                        results.push(ResolvedImportEntry {
                            specifier: imp.specifier,
                            kind: "workspace",
                            resolved_path: Some(rel_display(&primary_path, canonical_root)),
                            canonical_path: Some(primary_path.to_string_lossy().into_owned()),
                            type_only: false,
                            start_line: imp.start_line,
                            end_line: imp.end_line,
                            barrel_hops: 0,
                            symbols: resolved_symbols,
                        });
                        continue;
                    }
                }
            }
        }

        // Classify non-workspace Go imports: stdlib has no '.' in first path segment.
        let first_seg = imp.specifier.split('/').next().unwrap_or("");
        let kind = if first_seg.contains('.') {
            "external_package"
        } else {
            "builtin"
        };
        results.push(ResolvedImportEntry {
            specifier: imp.specifier,
            kind,
            resolved_path: None,
            canonical_path: None,
            type_only: false,
            start_line: imp.start_line,
            end_line: imp.end_line,
            barrel_hops: 0,
            symbols: Vec::new(),
        });
    }

    // Same-package sibling `.go` files that define identifiers referenced by this file.
    if let Some(dir) = canonical_file.parent() {
        let mut siblings: Vec<PathBuf> = fs::read_dir(dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.extension().and_then(|e| e.to_str()) == Some("go")
                    && !p
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.ends_with("_test.go"))
            })
            .collect();
        siblings.sort();
        for sib in siblings {
            let canon = sib.canonicalize().unwrap_or_else(|_| sib.clone());
            if canon == canonical_file {
                continue;
            }
            let Ok(sib_src) = fs::read_to_string(&canon) else {
                continue;
            };
            let summary = analyze_go_file(&sib_src);
            if let (Some(a), Some(b)) = (&self_pkg, &summary.package_name) {
                let a_base = a.strip_suffix("_test").unwrap_or(a);
                if a_base != b {
                    continue;
                }
            }
            let mut matched: Vec<ResolvedSymbolTarget> = Vec::new();
            let mut decl_names: Vec<&String> = summary.decls.keys().collect();
            decl_names.sort();
            for name in decl_names {
                if name == "_" {
                    continue;
                }
                if bare_idents.contains(name) {
                    let (s, e) = summary.decls[name];
                    matched.push(ResolvedSymbolTarget {
                        name: name.clone(),
                        local_name: name.clone(),
                        defined_in: rel_display(&canon, canonical_root),
                        canonical_path: canon.to_string_lossy().into_owned(),
                        start_line: Some(s),
                        end_line: Some(e),
                        hops: 0,
                    });
                }
            }
            if !matched.is_empty() {
                let sib_name = canon
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("sibling.go");
                results.push(ResolvedImportEntry {
                    specifier: format!("./{sib_name}"),
                    kind: "workspace",
                    resolved_path: Some(rel_display(&canon, canonical_root)),
                    canonical_path: Some(canon.to_string_lossy().into_owned()),
                    type_only: false,
                    start_line: 1,
                    end_line: 1,
                    barrel_hops: 0,
                    symbols: matched,
                });
            }
        }
    }

    results
}

// ---------------------------------------------------------------------------
// Rust: Cargo.toml [workspace] + member crates + AST `mod` / `use`
// ---------------------------------------------------------------------------

struct RustWorkspaceInfo {
    crate_src_dir: Option<PathBuf>,
    /// normalized crate name (`-` -> `_`) -> crate `src/` directory
    workspace_crates: HashMap<String, PathBuf>,
}

fn discover_rust_workspace(from_file: &Path, canonical_root: &Path) -> RustWorkspaceInfo {
    let mut crate_src_dir: Option<PathBuf> = None;
    let mut workspace_crates: HashMap<String, PathBuf> = HashMap::new();

    let register_crate = |manifest_dir: &Path, map: &mut HashMap<String, PathBuf>| {
        let cargo_path = manifest_dir.join("Cargo.toml");
        let Ok(raw) = fs::read_to_string(&cargo_path) else {
            return;
        };
        let Ok(val) = toml::from_str::<toml::Value>(&raw) else {
            return;
        };
        if let Some(name) = val
            .get("package")
            .and_then(|p| p.get("name"))
            .and_then(|n| n.as_str())
        {
            let src = manifest_dir.join("src");
            if src.is_dir() {
                let canon = src.canonicalize().unwrap_or(src);
                map.insert(name.replace('-', "_"), canon.clone());
                map.insert(name.to_string(), canon);
            }
        }
        if let Some(members) = val
            .get("workspace")
            .and_then(|w| w.get("members"))
            .and_then(|m| m.as_array())
        {
            for item in members {
                let Some(pattern) = item.as_str() else {
                    continue;
                };
                if let Some(prefix) = pattern.strip_suffix("/*") {
                    let parent = manifest_dir.join(prefix);
                    if let Ok(entries) = fs::read_dir(parent) {
                        for ent in entries.flatten() {
                            let p = ent.path();
                            if p.is_dir() && p.join("Cargo.toml").is_file() {
                                if let Ok(sub_raw) = fs::read_to_string(p.join("Cargo.toml")) {
                                    if let Ok(sub_val) = toml::from_str::<toml::Value>(&sub_raw) {
                                        if let Some(sub_name) = sub_val
                                            .get("package")
                                            .and_then(|pk| pk.get("name"))
                                            .and_then(|n| n.as_str())
                                        {
                                            let src = p.join("src");
                                            if src.is_dir() {
                                                let canon = src.canonicalize().unwrap_or(src);
                                                map.insert(sub_name.replace('-', "_"), canon.clone());
                                                map.insert(sub_name.to_string(), canon);
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    let member_dir = manifest_dir.join(pattern);
                    if member_dir.join("Cargo.toml").is_file() {
                        if let Ok(sub_raw) = fs::read_to_string(member_dir.join("Cargo.toml")) {
                            if let Ok(sub_val) = toml::from_str::<toml::Value>(&sub_raw) {
                                if let Some(sub_name) = sub_val
                                    .get("package")
                                    .and_then(|pk| pk.get("name"))
                                    .and_then(|n| n.as_str())
                                {
                                    let src = member_dir.join("src");
                                    if src.is_dir() {
                                        let canon = src.canonicalize().unwrap_or(src);
                                        map.insert(sub_name.replace('-', "_"), canon.clone());
                                        map.insert(sub_name.to_string(), canon);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    };

    if let Some(mut dir) = from_file.parent() {
        loop {
            if dir.join("Cargo.toml").is_file() {
                if crate_src_dir.is_none() && dir.join("src").is_dir() {
                    crate_src_dir = Some(
                        dir.join("src")
                            .canonicalize()
                            .unwrap_or_else(|_| dir.join("src")),
                    );
                }
                register_crate(dir, &mut workspace_crates);
            }
            if dir == canonical_root {
                break;
            }
            let Some(parent) = dir.parent() else {
                break;
            };
            if !parent.starts_with(canonical_root) && parent != canonical_root {
                break;
            }
            dir = parent;
        }
    }

    RustWorkspaceInfo {
        crate_src_dir,
        workspace_crates,
    }
}

fn analyze_rust_decls(path: &Path) -> HashMap<String, (u32, u32)> {
    let mut decls = HashMap::new();
    let Ok(content) = fs::read_to_string(path) else {
        return decls;
    };
    let Some(tree) = parse_with_lang(&content, Lang::Rust) else {
        return decls;
    };
    let bytes = content.as_bytes();
    let root = tree.root_node();
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        match child.kind() {
            "function_item"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "type_item"
            | "const_item"
            | "static_item"
            | "mod_item"
            | "macro_definition" => {
                if let Some(name) = child
                    .child_by_field_name("name")
                    .and_then(|n| n.utf8_text(bytes).ok())
                {
                    let s = child.start_position().row as u32 + 1;
                    let e = child.end_position().row as u32 + 1;
                    decls.entry(name.to_string()).or_insert((s, e));
                }
            }
            _ => {}
        }
    }
    decls
}

fn flatten_rust_use_node(
    node: tree_sitter::Node,
    bytes: &[u8],
    prefix: &[String],
    out: &mut Vec<(Vec<String>, Option<String>)>,
) {
    match node.kind() {
        "identifier" | "crate" | "super" | "self" => {
            if let Ok(seg) = node.utf8_text(bytes) {
                let mut next = prefix.to_vec();
                next.push(seg.to_string());
                out.push((next, None));
            }
        }
        "scoped_identifier" => {
            if let Ok(txt) = node.utf8_text(bytes) {
                let mut next = prefix.to_vec();
                for seg in txt.split("::").map(str::trim).filter(|s| !s.is_empty()) {
                    next.push(seg.to_string());
                }
                out.push((next, None));
            }
        }
        "use_as_clause" => {
            let alias = node
                .child_by_field_name("alias")
                .and_then(|n| n.utf8_text(bytes).ok())
                .map(|s| s.to_string());
            if let Some(path_node) = node.child_by_field_name("path") {
                let mut inner = Vec::new();
                flatten_rust_use_node(path_node, bytes, prefix, &mut inner);
                for (segs, _) in inner {
                    out.push((segs, alias.clone()));
                }
            }
        }
        "use_wildcard" => {
            let mut next = prefix.to_vec();
            if let Ok(txt) = node.utf8_text(bytes) {
                for seg in txt
                    .trim_end_matches("::*")
                    .split("::")
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "*")
                {
                    next.push(seg.to_string());
                }
            }
            next.push("*".to_string());
            out.push((next, None));
        }
        "scoped_use_list" => {
            let mut next = prefix.to_vec();
            if let Some(path_node) = node.child_by_field_name("path") {
                if let Ok(txt) = path_node.utf8_text(bytes) {
                    for seg in txt.split("::").map(str::trim).filter(|s| !s.is_empty()) {
                        next.push(seg.to_string());
                    }
                }
            }
            if let Some(list_node) = node.child_by_field_name("list") {
                flatten_rust_use_node(list_node, bytes, &next, out);
            }
        }
        "use_list" => {
            let mut cursor = node.walk();
            for child in node.children(&mut cursor) {
                if child.is_named() {
                    flatten_rust_use_node(child, bytes, prefix, out);
                }
            }
        }
        _ => {}
    }
}

fn probe_rust_module_file(base: &Path, segs: &[String], canonical_root: &Path) -> Option<(PathBuf, Option<String>)> {
    if segs.is_empty() {
        for root_file in ["lib.rs", "mod.rs", "main.rs"] {
            if let Some(canon) = canonical_under_root(&base.join(root_file), canonical_root) {
                return Some((canon, None));
            }
        }
        return None;
    }
    // Try full module path first, then prefix + trailing symbol name.
    for mod_len in (0..=segs.len()).rev() {
        let mut dir = base.to_path_buf();
        for s in &segs[..mod_len] {
            dir.push(s);
        }
        let sym = if mod_len < segs.len() {
            let last = &segs[segs.len() - 1];
            if last == "*" || last == "self" {
                None
            } else {
                Some(last.clone())
            }
        } else {
            None
        };
        if mod_len > 0 {
            let file_cand = dir.with_extension("rs");
            if let Some(canon) = canonical_under_root(&file_cand, canonical_root) {
                return Some((canon, sym));
            }
            let mod_cand = dir.join("mod.rs");
            if let Some(canon) = canonical_under_root(&mod_cand, canonical_root) {
                return Some((canon, sym));
            }
        } else {
            for root_file in ["lib.rs", "mod.rs", "main.rs"] {
                if let Some(canon) = canonical_under_root(&base.join(root_file), canonical_root) {
                    return Some((canon, sym));
                }
            }
        }
    }
    None
}

fn resolve_rust_imports(
    canonical_file: &Path,
    content: &str,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let Some(tree) = parse_with_lang(content, Lang::Rust) else {
        return Vec::new();
    };
    let ws = discover_rust_workspace(canonical_file, canonical_root);
    let bytes = content.as_bytes();
    let mut decl_cache: HashMap<PathBuf, HashMap<String, (u32, u32)>> = HashMap::new();
    let mut results = Vec::new();

    let file_dir = canonical_file.parent().unwrap_or(canonical_root);
    let file_stem = canonical_file.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let is_dir_mod = matches!(file_stem, "mod" | "lib" | "main");

    let root = tree.root_node();
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        let start_line = child.start_position().row as u32 + 1;
        let end_line = child.end_position().row as u32 + 1;
        match child.kind() {
            "mod_item" => {
                // Only external file `mod foo;` (no inline `{ ... }` body)
                if child.child_by_field_name("body").is_some() {
                    continue;
                }
                let Some(name) = child
                    .child_by_field_name("name")
                    .and_then(|n| n.utf8_text(bytes).ok())
                else {
                    continue;
                };
                let search_dir = if is_dir_mod {
                    file_dir.to_path_buf()
                } else {
                    file_dir.join(file_stem)
                };
                let target = canonical_under_root(&search_dir.join(format!("{name}.rs")), canonical_root)
                    .or_else(|| canonical_under_root(&search_dir.join(name).join("mod.rs"), canonical_root))
                    .or_else(|| canonical_under_root(&file_dir.join(format!("{name}.rs")), canonical_root))
                    .or_else(|| canonical_under_root(&file_dir.join(name).join("mod.rs"), canonical_root));
                if let Some(canon) = target {
                    results.push(ResolvedImportEntry {
                        specifier: format!("mod {name}"),
                        kind: "workspace",
                        resolved_path: Some(rel_display(&canon, canonical_root)),
                        canonical_path: Some(canon.to_string_lossy().into_owned()),
                        type_only: false,
                        start_line,
                        end_line,
                        barrel_hops: 0,
                        symbols: Vec::new(),
                    });
                }
            }
            "use_declaration" => {
                let Some(arg) = child.child_by_field_name("argument") else {
                    continue;
                };
                let mut flattened = Vec::new();
                flatten_rust_use_node(arg, bytes, &[], &mut flattened);
                let mut by_target: HashMap<PathBuf, (String, Vec<ResolvedSymbolTarget>)> = HashMap::new();
                let mut external_seen = HashSet::new();

                for (segs, alias) in flattened {
                    if segs.is_empty() {
                        continue;
                    }
                    let first = segs[0].as_str();
                    let full_spec = segs.join("::");
                    if matches!(first, "std" | "core" | "alloc") {
                        if external_seen.insert(full_spec.clone()) {
                            results.push(ResolvedImportEntry {
                                specifier: full_spec,
                                kind: "builtin",
                                resolved_path: None,
                                canonical_path: None,
                                type_only: false,
                                start_line,
                                end_line,
                                barrel_hops: 0,
                                symbols: Vec::new(),
                            });
                        }
                        continue;
                    }

                    let (base_dir, rest): (Option<PathBuf>, &[String]) = match first {
                        "crate" => (ws.crate_src_dir.clone(), &segs[1..]),
                        "self" => {
                            let b = if is_dir_mod {
                                file_dir.to_path_buf()
                            } else {
                                file_dir.join(file_stem)
                            };
                            (Some(b), &segs[1..])
                        }
                        "super" => {
                            let mut super_count = 0usize;
                            while super_count < segs.len() && segs[super_count] == "super" {
                                super_count += 1;
                            }
                            let mut base = if is_dir_mod {
                                file_dir.to_path_buf()
                            } else {
                                file_dir.to_path_buf()
                            };
                            // For `foo.rs`, one `super::` is `file_dir`; for `foo/mod.rs`, one `super::` is `file_dir.parent()`.
                            let pops = if is_dir_mod { super_count } else { super_count.saturating_sub(1) };
                            for _ in 0..pops {
                                if let Some(p) = base.parent() {
                                    base = p.to_path_buf();
                                }
                            }
                            (Some(base), &segs[super_count..])
                        }
                        other => {
                            let norm = other.replace('-', "_");
                            if let Some(crate_src) = ws.workspace_crates.get(&norm) {
                                (Some(crate_src.clone()), &segs[1..])
                            } else {
                                (None, &segs[..])
                            }
                        }
                    };

                    if let Some(base) = base_dir {
                        if let Some((canon, sym_opt)) = probe_rust_module_file(&base, rest, canonical_root) {
                            if canon == canonical_file {
                                continue;
                            }
                            let entry = by_target
                                .entry(canon.clone())
                                .or_insert_with(|| (full_spec.clone(), Vec::new()));
                            if let Some(sym_name) = sym_opt {
                                let decls = decl_cache
                                    .entry(canon.clone())
                                    .or_insert_with(|| analyze_rust_decls(&canon));
                                let span = decls.get(&sym_name).copied();
                                entry.1.push(ResolvedSymbolTarget {
                                    name: sym_name.clone(),
                                    local_name: alias.unwrap_or(sym_name),
                                    defined_in: rel_display(&canon, canonical_root),
                                    canonical_path: canon.to_string_lossy().into_owned(),
                                    start_line: span.map(|(s, _)| s),
                                    end_line: span.map(|(_, e)| e),
                                    hops: 0,
                                });
                            }
                            continue;
                        }
                    }

                    if !matches!(first, "crate" | "self" | "super") && external_seen.insert(full_spec.clone()) {
                        results.push(ResolvedImportEntry {
                            specifier: full_spec,
                            kind: "external_package",
                            resolved_path: None,
                            canonical_path: None,
                            type_only: false,
                            start_line,
                            end_line,
                            barrel_hops: 0,
                            symbols: Vec::new(),
                        });
                    }
                }

                let mut sorted_targets: Vec<_> = by_target.into_iter().collect();
                sorted_targets.sort_by(|a, b| a.0.cmp(&b.0));
                for (canon, (spec, symbols)) in sorted_targets {
                    results.push(ResolvedImportEntry {
                        specifier: spec,
                        kind: "workspace",
                        resolved_path: Some(rel_display(&canon, canonical_root)),
                        canonical_path: Some(canon.to_string_lossy().into_owned()),
                        type_only: false,
                        start_line,
                        end_line,
                        barrel_hops: 0,
                        symbols,
                    });
                }
            }
            _ => {}
        }
    }
    results
}

// ---------------------------------------------------------------------------
// Python: pyproject.toml / src/ roots + Tree-sitter multi-line imports
// ---------------------------------------------------------------------------

fn discover_python_roots(from_file: &Path, canonical_root: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push = |p: PathBuf| {
        if p.is_dir() {
            let canon = p.canonicalize().unwrap_or(p);
            if !roots.contains(&canon) {
                roots.push(canon);
            }
        }
    };
    if let Some(mut dir) = from_file.parent() {
        loop {
            if dir.join("pyproject.toml").is_file() || dir.join("setup.py").is_file() {
                push(dir.join("src"));
                push(dir.to_path_buf());
            }
            if dir == canonical_root {
                break;
            }
            let Some(parent) = dir.parent() else {
                break;
            };
            if !parent.starts_with(canonical_root) && parent != canonical_root {
                break;
            }
            dir = parent;
        }
    }
    push(canonical_root.join("src"));
    push(canonical_root.to_path_buf());
    roots
}

fn analyze_python_decls(path: &Path) -> HashMap<String, (u32, u32)> {
    let mut decls = HashMap::new();
    let Ok(content) = fs::read_to_string(path) else {
        return decls;
    };
    let Some(tree) = parse_with_lang(&content, Lang::Python) else {
        return decls;
    };
    let bytes = content.as_bytes();
    let root = tree.root_node();
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        let target = if child.kind() == "decorated_definition" {
            child.child_by_field_name("definition").unwrap_or(child)
        } else {
            child
        };
        let s = child.start_position().row as u32 + 1;
        let e = child.end_position().row as u32 + 1;
        match target.kind() {
            "function_definition" | "class_definition" => {
                if let Some(name) = target
                    .child_by_field_name("name")
                    .and_then(|n| n.utf8_text(bytes).ok())
                {
                    decls.entry(name.to_string()).or_insert((s, e));
                }
            }
            "expression_statement" => {
                let mut c2 = target.walk();
                for sub in target.children(&mut c2) {
                    if sub.kind() == "assignment" {
                        if let Some(left) = sub.child_by_field_name("left") {
                            if left.kind() == "identifier" {
                                if let Ok(name) = left.utf8_text(bytes) {
                                    decls.entry(name.to_string()).or_insert((s, e));
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    decls
}

fn probe_python_module(base: &Path, parts: &[&str], canonical_root: &Path) -> Option<PathBuf> {
    let mut path = base.to_path_buf();
    for p in parts {
        path.push(p);
    }
    for ext in ["py", "pyi"] {
        if let Some(canon) = canonical_under_root(&path.with_extension(ext), canonical_root) {
            return Some(canon);
        }
    }
    if let Some(canon) = canonical_under_root(&path.join("__init__.py"), canonical_root) {
        return Some(canon);
    }
    None
}

fn resolve_python_imports(
    canonical_file: &Path,
    content: &str,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let Some(tree) = parse_with_lang(content, Lang::Python) else {
        return Vec::new();
    };
    let py_roots = discover_python_roots(canonical_file, canonical_root);
    let bytes = content.as_bytes();
    let mut decl_cache: HashMap<PathBuf, HashMap<String, (u32, u32)>> = HashMap::new();
    let mut results = Vec::new();
    let file_dir = canonical_file.parent().unwrap_or(canonical_root);

    let root = tree.root_node();
    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        let start_line = child.start_position().row as u32 + 1;
        let end_line = child.end_position().row as u32 + 1;
        match child.kind() {
            "import_statement" => {
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    let mod_name = match sub.kind() {
                        "dotted_name" => sub.utf8_text(bytes).ok().map(str::to_string),
                        "aliased_import" => sub
                            .child_by_field_name("name")
                            .and_then(|n| n.utf8_text(bytes).ok())
                            .map(str::to_string),
                        _ => None,
                    };
                    let Some(mod_name) = mod_name else { continue };
                    let parts: Vec<&str> = mod_name.split('.').filter(|s| !s.is_empty()).collect();
                    let mut found = None;
                    for r in &py_roots {
                        if let Some(c) = probe_python_module(r, &parts, canonical_root) {
                            found = Some(c);
                            break;
                        }
                    }
                    if let Some(canon) = found {
                        if canon != canonical_file {
                            results.push(ResolvedImportEntry {
                                specifier: mod_name,
                                kind: "workspace",
                                resolved_path: Some(rel_display(&canon, canonical_root)),
                                canonical_path: Some(canon.to_string_lossy().into_owned()),
                                type_only: false,
                                start_line,
                                end_line,
                                barrel_hops: 0,
                                symbols: Vec::new(),
                            });
                        }
                    } else {
                        results.push(ResolvedImportEntry {
                            specifier: mod_name,
                            kind: "external_package",
                            resolved_path: None,
                            canonical_path: None,
                            type_only: false,
                            start_line,
                            end_line,
                            barrel_hops: 0,
                            symbols: Vec::new(),
                        });
                    }
                }
            }
            "import_from_statement" => {
                let mod_node = child.child_by_field_name("module_name");
                let mod_raw = mod_node
                    .and_then(|n| n.utf8_text(bytes).ok())
                    .unwrap_or("")
                    .trim();
                let dots = mod_raw.chars().take_while(|&c| c == '.').count();
                let mod_rest = &mod_raw[dots..];
                let mod_parts: Vec<&str> = mod_rest.split('.').filter(|s| !s.is_empty()).collect();

                let mut imported: Vec<(String, String)> = Vec::new();
                let mut c2 = child.walk();
                for name_node in child.children_by_field_name("name", &mut c2) {
                    match name_node.kind() {
                        "dotted_name" | "identifier" => {
                            if let Ok(n) = name_node.utf8_text(bytes) {
                                imported.push((n.to_string(), n.to_string()));
                            }
                        }
                        "aliased_import" => {
                            let orig = name_node
                                .child_by_field_name("name")
                                .and_then(|n| n.utf8_text(bytes).ok());
                            let alias = name_node
                                .child_by_field_name("alias")
                                .and_then(|n| n.utf8_text(bytes).ok());
                            if let Some(o) = orig {
                                imported.push((o.to_string(), alias.unwrap_or(o).to_string()));
                            }
                        }
                        _ => {}
                    }
                }

                let search_bases: Vec<PathBuf> = if dots > 0 {
                    let mut b = file_dir.to_path_buf();
                    for _ in 1..dots {
                        if let Some(p) = b.parent() {
                            b = p.to_path_buf();
                        }
                    }
                    vec![b]
                } else {
                    py_roots.clone()
                };

                if !mod_parts.is_empty() {
                    let mut base_target: Option<PathBuf> = None;
                    for b in &search_bases {
                        if let Some(c) = probe_python_module(b, &mod_parts, canonical_root) {
                            base_target = Some(c);
                            break;
                        }
                    }
                    if let Some(target_canon) = base_target {
                        let mut by_file: HashMap<PathBuf, Vec<ResolvedSymbolTarget>> = HashMap::new();
                        let mut handled_submods = false;
                        for (orig, local) in &imported {
                            // Check if `from pkg import submod` refers to a child module file `pkg/submod.py`.
                            let mut sub_parts = mod_parts.clone();
                            sub_parts.push(orig.as_str());
                            let mut sub_canon = None;
                            for b in &search_bases {
                                if let Some(c) = probe_python_module(b, &sub_parts, canonical_root) {
                                    sub_canon = Some(c);
                                    break;
                                }
                            }
                            if let Some(sc) = sub_canon {
                                if sc != canonical_file {
                                    handled_submods = true;
                                    by_file.entry(sc).or_default();
                                    continue;
                                }
                            }
                            let decls = decl_cache
                                .entry(target_canon.clone())
                                .or_insert_with(|| analyze_python_decls(&target_canon));
                            let span = decls.get(orig).copied();
                            by_file
                                .entry(target_canon.clone())
                                .or_default()
                                .push(ResolvedSymbolTarget {
                                    name: orig.clone(),
                                    local_name: local.clone(),
                                    defined_in: rel_display(&target_canon, canonical_root),
                                    canonical_path: target_canon.to_string_lossy().into_owned(),
                                    start_line: span.map(|(s, _)| s),
                                    end_line: span.map(|(_, e)| e),
                                    hops: 0,
                                });
                        }
                        if by_file.is_empty() && !handled_submods && target_canon != canonical_file {
                            by_file.insert(target_canon, Vec::new());
                        }
                        let mut sorted: Vec<_> = by_file.into_iter().collect();
                        sorted.sort_by(|a, b| a.0.cmp(&b.0));
                        for (canon, syms) in sorted {
                            if canon == canonical_file {
                                continue;
                            }
                            results.push(ResolvedImportEntry {
                                specifier: mod_raw.to_string(),
                                kind: "workspace",
                                resolved_path: Some(rel_display(&canon, canonical_root)),
                                canonical_path: Some(canon.to_string_lossy().into_owned()),
                                type_only: false,
                                start_line,
                                end_line,
                                barrel_hops: 0,
                                symbols: syms,
                            });
                        }
                    } else if dots == 0 {
                        results.push(ResolvedImportEntry {
                            specifier: mod_raw.to_string(),
                            kind: "external_package",
                            resolved_path: None,
                            canonical_path: None,
                            type_only: false,
                            start_line,
                            end_line,
                            barrel_hops: 0,
                            symbols: Vec::new(),
                        });
                    }
                } else if dots > 0 {
                    // `from . import foo, bar`
                    for (orig, _) in &imported {
                        for b in &search_bases {
                            if let Some(canon) = probe_python_module(b, &[orig.as_str()], canonical_root) {
                                if canon != canonical_file {
                                    results.push(ResolvedImportEntry {
                                        specifier: format!("{mod_raw}{orig}"),
                                        kind: "workspace",
                                        resolved_path: Some(rel_display(&canon, canonical_root)),
                                        canonical_path: Some(canon.to_string_lossy().into_owned()),
                                        type_only: false,
                                        start_line,
                                        end_line,
                                        barrel_hops: 0,
                                        symbols: Vec::new(),
                                    });
                                }
                                break;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    results
}

// ---------------------------------------------------------------------------
// C / C++: `#include "..."` + `include/` + `compile_commands.json` `-I`
// ---------------------------------------------------------------------------

fn discover_cpp_include_dirs(from_file: &Path, canonical_root: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut push = |p: PathBuf| {
        if p.is_dir() {
            let canon = p.canonicalize().unwrap_or(p);
            if canon.starts_with(canonical_root) && !dirs.contains(&canon) {
                dirs.push(canon);
            }
        }
    };
    if let Some(p) = from_file.parent() {
        push(p.to_path_buf());
        let mut cur = p;
        loop {
            push(cur.join("include"));
            if cur == canonical_root {
                break;
            }
            let Some(parent) = cur.parent() else { break };
            if !parent.starts_with(canonical_root) && parent != canonical_root {
                break;
            }
            cur = parent;
        }
    }
    push(canonical_root.join("include"));
    push(canonical_root.join("src"));

    // Parse `-I` / `-isystem` from `compile_commands.json` if present.
    for cc_path in [
        canonical_root.join("compile_commands.json"),
        canonical_root.join("build").join("compile_commands.json"),
    ] {
        let Ok(raw) = fs::read_to_string(&cc_path) else {
            continue;
        };
        if raw.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(entries) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) else {
            continue;
        };
        for ent in entries.iter().take(200) {
            let base_dir = ent
                .get("directory")
                .and_then(|d| d.as_str())
                .map(PathBuf::from)
                .unwrap_or_else(|| canonical_root.to_path_buf());
            let mut tokens: Vec<String> = Vec::new();
            if let Some(args) = ent.get("arguments").and_then(|a| a.as_array()) {
                for a in args {
                    if let Some(s) = a.as_str() {
                        tokens.push(s.to_string());
                    }
                }
            } else if let Some(cmd) = ent.get("command").and_then(|c| c.as_str()) {
                tokens.extend(cmd.split_whitespace().map(str::to_string));
            }
            let mut i = 0;
            while i < tokens.len() {
                let tok = &tokens[i];
                if let Some(inc) = tok.strip_prefix("-I") {
                    let inc_path = if !inc.is_empty() {
                        Some(inc.to_string())
                    } else if i + 1 < tokens.len() {
                        i += 1;
                        Some(tokens[i].clone())
                    } else {
                        None
                    };
                    if let Some(p) = inc_path {
                        let p_buf = PathBuf::from(&p);
                        let full = if p_buf.is_absolute() {
                            p_buf
                        } else {
                            base_dir.join(p_buf)
                        };
                        push(full);
                    }
                } else if tok == "-isystem" && i + 1 < tokens.len() {
                    i += 1;
                    let p_buf = PathBuf::from(&tokens[i]);
                    let full = if p_buf.is_absolute() {
                        p_buf
                    } else {
                        base_dir.join(p_buf)
                    };
                    push(full);
                }
                i += 1;
            }
        }
        break;
    }

    dirs
}

fn resolve_c_cpp_imports(
    canonical_file: &Path,
    content: &str,
    _lang: Lang,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let include_dirs = discover_cpp_include_dirs(canonical_file, canonical_root);
    let mut results = Vec::new();

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("#include") else {
            continue;
        };
        let rest = rest.trim();
        let (spec, is_angle) = if let Some(inner) = rest.strip_prefix('"') {
            let Some(end) = inner.find('"') else { continue };
            (&inner[..end], false)
        } else if let Some(inner) = rest.strip_prefix('<') {
            let Some(end) = inner.find('>') else { continue };
            (&inner[..end], true)
        } else {
            continue;
        };
        if spec.is_empty() {
            continue;
        }
        let line_no = idx as u32 + 1;
        let mut found = None;
        for dir in &include_dirs {
            if let Some(canon) = canonical_under_root(&dir.join(spec), canonical_root) {
                found = Some(canon);
                break;
            }
        }
        if let Some(canon) = found {
            if canon != canonical_file {
                results.push(ResolvedImportEntry {
                    specifier: spec.to_string(),
                    kind: "workspace",
                    resolved_path: Some(rel_display(&canon, canonical_root)),
                    canonical_path: Some(canon.to_string_lossy().into_owned()),
                    type_only: false,
                    start_line: line_no,
                    end_line: line_no,
                    barrel_hops: 0,
                    symbols: Vec::new(),
                });
            }
        } else {
            results.push(ResolvedImportEntry {
                specifier: spec.to_string(),
                kind: if is_angle { "builtin" } else { "unresolved" },
                resolved_path: None,
                canonical_path: None,
                type_only: false,
                start_line: line_no,
                end_line: line_no,
                barrel_hops: 0,
                symbols: Vec::new(),
            });
        }
    }
    results
}

// ---------------------------------------------------------------------------
// JVM (Java / Kotlin / Scala): `package` + `import` + `src/main/{java,kotlin,scala}`
// ---------------------------------------------------------------------------

fn discover_jvm_source_roots(
    from_file: &Path,
    content: &str,
    canonical_root: &Path,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut push = |p: PathBuf| {
        if p.is_dir() {
            let canon = p.canonicalize().unwrap_or(p);
            if canon.starts_with(canonical_root) && !roots.contains(&canon) {
                roots.push(canon);
            }
        }
    };

    // Infer source root from current file's `package a.b.c` declaration.
    for line in content.lines().take(40) {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("package ") {
            let pkg = rest
                .trim()
                .trim_end_matches(';')
                .split_whitespace()
                .next()
                .unwrap_or("");
            let segs: Vec<&str> = pkg.split('.').filter(|s| !s.is_empty()).collect();
            if !segs.is_empty() {
                if let Some(mut cur) = from_file.parent().map(Path::to_path_buf) {
                    let mut matched_all = true;
                    for seg in segs.iter().rev() {
                        if cur.file_name().and_then(|n| n.to_str()) == Some(*seg) {
                            if let Some(p) = cur.parent() {
                                cur = p.to_path_buf();
                            }
                        } else {
                            matched_all = false;
                            break;
                        }
                    }
                    if matched_all {
                        push(cur);
                    }
                }
            }
            break;
        }
    }

    // Standard Maven/Gradle/sbt source roots walking up from file to root.
    if let Some(mut dir) = from_file.parent() {
        loop {
            for rel in [
                "src/main/java",
                "src/main/kotlin",
                "src/main/scala",
                "src/test/java",
                "src/test/kotlin",
                "src/test/scala",
                "src",
            ] {
                push(dir.join(rel));
            }
            if dir == canonical_root {
                break;
            }
            let Some(parent) = dir.parent() else { break };
            if !parent.starts_with(canonical_root) && parent != canonical_root {
                break;
            }
            dir = parent;
        }
    }
    roots
}

fn resolve_jvm_imports(
    canonical_file: &Path,
    content: &str,
    _lang: Lang,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let src_roots = discover_jvm_source_roots(canonical_file, content, canonical_root);
    let mut results = Vec::new();

    for (idx, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        let Some(rest) = trimmed.strip_prefix("import ") else {
            continue;
        };
        let line_no = idx as u32 + 1;
        let clean = rest
            .trim()
            .strip_prefix("static ")
            .unwrap_or(rest.trim())
            .trim()
            .trim_end_matches(';');
        if clean.is_empty() {
            continue;
        }

        // Expand Scala grouped imports `a.b.{Foo, Bar => Baz}` or single `a.b.Foo [as Bar]`.
        let mut expanded: Vec<(String, Option<String>)> = Vec::new();
        if let (Some(open), Some(close)) = (clean.find('{'), clean.rfind('}')) {
            let prefix = clean[..open].trim().trim_end_matches('.');
            for part in clean[open + 1..close].split(',') {
                let item = part.trim();
                if item.is_empty() || item == "_" || item == "*" {
                    continue;
                }
                let orig = item
                    .split("=>")
                    .next()
                    .unwrap_or(item)
                    .split(" as ")
                    .next()
                    .unwrap_or(item)
                    .trim();
                if !orig.is_empty() {
                    expanded.push((format!("{prefix}.{orig}"), Some(orig.to_string())));
                }
            }
        } else {
            let orig = clean.split(" as ").next().unwrap_or(clean).trim();
            if !orig.ends_with(".*") && !orig.ends_with("._") {
                let sym = orig.rsplit('.').next().map(str::to_string);
                expanded.push((orig.to_string(), sym));
            }
        }

        for (fqn, sym_opt) in expanded {
            let parts: Vec<&str> = fqn.split('.').filter(|s| !s.is_empty()).collect();
            if parts.is_empty() {
                continue;
            }
            let mut found = None;
            // Try full path as class file, then parent path (for `import static pkg.Class.member`).
            'outer: for trim_len in [parts.len(), parts.len().saturating_sub(1)] {
                if trim_len == 0 {
                    continue;
                }
                for sr in &src_roots {
                    let mut base = sr.clone();
                    for p in &parts[..trim_len] {
                        base.push(p);
                    }
                    for ext in ["java", "kt", "scala", "kts"] {
                        if let Some(canon) = canonical_under_root(&base.with_extension(ext), canonical_root) {
                            found = Some(canon);
                            break 'outer;
                        }
                    }
                }
            }
            if let Some(canon) = found {
                if canon != canonical_file {
                    let symbols = sym_opt
                        .map(|name| {
                            vec![ResolvedSymbolTarget {
                                name: name.clone(),
                                local_name: name,
                                defined_in: rel_display(&canon, canonical_root),
                                canonical_path: canon.to_string_lossy().into_owned(),
                                start_line: None,
                                end_line: None,
                                hops: 0,
                            }]
                        })
                        .unwrap_or_default();
                    results.push(ResolvedImportEntry {
                        specifier: fqn,
                        kind: "workspace",
                        resolved_path: Some(rel_display(&canon, canonical_root)),
                        canonical_path: Some(canon.to_string_lossy().into_owned()),
                        type_only: false,
                        start_line: line_no,
                        end_line: line_no,
                        barrel_hops: 0,
                        symbols,
                    });
                }
            } else {
                let kind = if fqn.starts_with("java.") || fqn.starts_with("javax.") || fqn.starts_with("kotlin.") || fqn.starts_with("scala.") {
                    "builtin"
                } else {
                    "external_package"
                };
                results.push(ResolvedImportEntry {
                    specifier: fqn,
                    kind,
                    resolved_path: None,
                    canonical_path: None,
                    type_only: false,
                    start_line: line_no,
                    end_line: line_no,
                    barrel_hops: 0,
                    symbols: Vec::new(),
                });
            }
        }
    }
    results
}

fn resolve_non_js_imports(
    canonical_file: &Path,
    content: &str,
    lang: Lang,
    canonical_root: &Path,
) -> Vec<ResolvedImportEntry> {
    let mut results = Vec::new();
    let related = crate::read::imports::resolve_related_files_with_content(canonical_file, content);
    for (idx, line) in content.lines().enumerate() {
        let line_no = idx as u32 + 1;
        if !crate::read::imports::is_import_line(line, lang) {
            continue;
        }
        let source = crate::lang::outline::extract_import_source(line, Some(lang));
        if source.is_empty() {
            continue;
        }
        if crate::read::imports::is_external(&source, lang) {
            results.push(ResolvedImportEntry {
                specifier: source,
                kind: "external_package",
                resolved_path: None,
                canonical_path: None,
                type_only: false,
                start_line: line_no,
                end_line: line_no,
                barrel_hops: 0,
                symbols: Vec::new(),
            });
            continue;
        }
        let matched = related.iter().find(|p| {
            let p_str = p.to_string_lossy();
            let clean = source.trim_start_matches('.').trim_matches('"');
            !clean.is_empty() && p_str.contains(clean)
        });
        if let Some(target) = matched {
            let canonical = target.canonicalize().unwrap_or_else(|_| target.clone());
            results.push(ResolvedImportEntry {
                specifier: source,
                kind: "workspace",
                resolved_path: Some(rel_display(&canonical, canonical_root)),
                canonical_path: Some(canonical.to_string_lossy().into_owned()),
                type_only: false,
                start_line: line_no,
                end_line: line_no,
                barrel_hops: 0,
                symbols: Vec::new(),
            });
        }
    }
    results
}

const MAX_DTS_BARREL_HOPS: usize = 3;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageApiSymbol {
    pub name: String,
    pub kind: String,
    pub defined_in: String,
    pub start_line: u32,
    pub end_line: u32,
    pub hops: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc: Option<String>,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageApiCard {
    pub ok: bool,
    pub package: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_dts: Option<String>,
    pub resolved_symbols: Vec<PackageApiSymbol>,
    pub missing_symbols: Vec<String>,
    pub card: String,
    pub line_count: usize,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn build_dts_oxc_resolver() -> Resolver {
    Resolver::new(ResolveOptions {
        tsconfig: None,
        symlinks: true,
        builtin_modules: true,
        condition_names: vec![
            "types".into(),
            "import".into(),
            "require".into(),
            "node".into(),
            "default".into(),
        ],
        extension_alias: vec![
            (
                ".js".into(),
                vec![".d.ts".into(), ".d.mts".into(), ".d.cts".into(), ".ts".into(), ".js".into()],
            ),
            (
                ".mjs".into(),
                vec![".d.mts".into(), ".d.ts".into(), ".mts".into(), ".mjs".into()],
            ),
            (
                ".cjs".into(),
                vec![".d.cts".into(), ".d.ts".into(), ".cts".into(), ".cjs".into()],
            ),
            (
                ".jsx".into(),
                vec![".d.ts".into(), ".tsx".into(), ".jsx".into()],
            ),
        ],
        extensions: vec![
            ".d.ts".into(),
            ".d.mts".into(),
            ".d.cts".into(),
            ".ts".into(),
            ".tsx".into(),
            ".js".into(),
            ".mjs".into(),
            ".cjs".into(),
            ".json".into(),
        ],
        main_fields: vec![
            "types".into(),
            "typings".into(),
            "module".into(),
            "main".into(),
        ],
        ..ResolveOptions::default()
    })
}

fn is_dts_path(path: &Path) -> bool {
    let s = path.to_string_lossy().to_ascii_lowercase();
    s.ends_with(".d.ts") || s.ends_with(".d.mts") || s.ends_with(".d.cts")
}

fn probe_sibling_dts(path: &Path) -> Option<PathBuf> {
    if is_dts_path(path) && path.is_file() {
        return Some(path.to_path_buf());
    }
    let fname = path.file_name()?.to_str()?;
    let stem = fname
        .strip_suffix(".mjs")
        .or_else(|| fname.strip_suffix(".cjs"))
        .or_else(|| fname.strip_suffix(".jsx"))
        .or_else(|| fname.strip_suffix(".js"))
        .or_else(|| fname.strip_suffix(".mts"))
        .or_else(|| fname.strip_suffix(".cts"))
        .or_else(|| fname.strip_suffix(".tsx"))
        .or_else(|| fname.strip_suffix(".ts"))
        .unwrap_or(fname);
    let parent = path.parent()?;
    for ext in [".d.ts", ".d.mts", ".d.cts"] {
        let cand = parent.join(format!("{stem}{ext}"));
        if cand.is_file() {
            return Some(cand);
        }
    }
    None
}

fn find_nearest_package_json(start_path: &Path) -> Option<(PathBuf, serde_json::Value)> {
    let mut cur = if start_path.is_dir() {
        start_path
    } else {
        start_path.parent()?
    };
    for _ in 0..8 {
        let pkg_json = cur.join("package.json");
        if pkg_json.is_file() {
            if let Ok(raw) = fs::read_to_string(&pkg_json) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    return Some((cur.to_path_buf(), val));
                }
            }
        }
        cur = cur.parent()?;
    }
    None
}

fn types_package_specifier(specifier: &str) -> Option<String> {
    let (pkg, subpath) = split_bare_package_specifier(specifier)?;
    if pkg.starts_with("@types/") {
        return None;
    }
    let mangled = if let Some(rest) = pkg.strip_prefix('@') {
        rest.replace('/', "__")
    } else {
        pkg
    };
    if subpath.is_empty() {
        Some(format!("@types/{mangled}"))
    } else {
        Some(format!("@types/{mangled}/{subpath}"))
    }
}

fn has_node_modules_component(path: &Path) -> bool {
    path.components()
        .any(|c| c.as_os_str() == "node_modules")
}

fn is_contained_dts_path(canon: &Path, pkg_canon: Option<&Path>) -> bool {
    if !is_dts_path(canon) || !canon.is_file() {
        return false;
    }
    if has_node_modules_component(canon) {
        return true;
    }
    if let Some(pkg) = pkg_canon {
        if canon.starts_with(pkg) {
            return true;
        }
    }
    false
}

fn resolve_external_dts_entry(
    dts_resolver: &Resolver,
    from_dir: &Path,
    specifier: &str,
) -> Option<(PathBuf, Option<String>, Option<String>)> {
    let try_resolve = |spec: &str| -> Option<PathBuf> {
        let res = dts_resolver.resolve(from_dir, spec).ok()?;
        let res_pkg_canon = res
            .package_json()
            .map(|pj| pj.directory().to_path_buf())
            .map(|d| d.canonicalize().unwrap_or_else(|_| normalize_path(&d)));
        let raw = res.into_path_buf();
        let canon = raw.canonicalize().unwrap_or_else(|_| normalize_path(&raw));
        if is_contained_dts_path(&canon, res_pkg_canon.as_deref()) {
            return Some(canon);
        }
        if let Some(sib) = probe_sibling_dts(&canon) {
            let sib_canon = sib.canonicalize().unwrap_or_else(|_| normalize_path(&sib));
            if is_contained_dts_path(&sib_canon, res_pkg_canon.as_deref()) {
                return Some(sib_canon);
            }
        }
        // If bare package root resolved to JS entry, check nearest package.json `types`/`typings`.
        let has_subpath = split_bare_package_specifier(spec)
            .map(|(_, sub)| !sub.is_empty())
            .unwrap_or(false);
        if !has_subpath {
            if let Some((pkg_dir, pkg_json)) = find_nearest_package_json(&canon) {
                let pkg_canon = pkg_dir
                    .canonicalize()
                    .unwrap_or_else(|_| normalize_path(&pkg_dir));
                for field in ["types", "typings"] {
                    if let Some(rel) = pkg_json.get(field).and_then(serde_json::Value::as_str) {
                        let cand = pkg_dir.join(rel.trim_start_matches("./"));
                        if cand.is_file() {
                            let cand_canon =
                                cand.canonicalize().unwrap_or_else(|_| normalize_path(&cand));
                            if is_contained_dts_path(&cand_canon, Some(&pkg_canon)) {
                                return Some(cand_canon);
                            }
                        }
                        if let Some(sib) = probe_sibling_dts(&cand) {
                            let sib_canon =
                                sib.canonicalize().unwrap_or_else(|_| normalize_path(&sib));
                            if is_contained_dts_path(&sib_canon, Some(&pkg_canon)) {
                                return Some(sib_canon);
                            }
                        }
                    }
                }
            }
        }
        None
    };

    let entry = try_resolve(specifier)
        .or_else(|| types_package_specifier(specifier).and_then(|t| try_resolve(&t)))?;
    let (pkg_name, pkg_version) = find_nearest_package_json(&entry)
        .map(|(_, v)| {
            (
                v.get("name").and_then(serde_json::Value::as_str).map(String::from),
                v.get("version").and_then(serde_json::Value::as_str).map(String::from),
            )
        })
        .unwrap_or((None, None));
    Some((entry, pkg_name, pkg_version))
}

fn resolve_dts_relative_hop(
    dts_resolver: &Resolver,
    from_dts: &Path,
    specifier: &str,
) -> Option<PathBuf> {
    let parent = from_dts.parent()?;
    let pkg_canon = find_nearest_package_json(from_dts)
        .map(|(d, _)| d.canonicalize().unwrap_or_else(|_| normalize_path(&d)));
    if let Ok(res) = dts_resolver.resolve(parent, specifier) {
        let raw = res.into_path_buf();
        let canon = raw.canonicalize().unwrap_or_else(|_| normalize_path(&raw));
        if is_contained_dts_path(&canon, pkg_canon.as_deref()) {
            return Some(canon);
        }
        if let Some(sib) = probe_sibling_dts(&canon) {
            let sib_canon = sib.canonicalize().unwrap_or_else(|_| normalize_path(&sib));
            if is_contained_dts_path(&sib_canon, pkg_canon.as_deref()) {
                return Some(sib_canon);
            }
        }
    }
    if specifier.starts_with('.') {
        let base = parent.join(specifier);
        if let Some(sib) = probe_sibling_dts(&base) {
            let sib_canon = sib.canonicalize().unwrap_or_else(|_| normalize_path(&sib));
            if is_contained_dts_path(&sib_canon, pkg_canon.as_deref()) {
                return Some(sib_canon);
            }
        }
        for idx in ["index.d.ts", "index.d.mts", "index.d.cts"] {
            let cand = base.join(idx);
            if cand.is_file() {
                let cand_canon = cand.canonicalize().unwrap_or_else(|_| normalize_path(&cand));
                if is_contained_dts_path(&cand_canon, pkg_canon.as_deref()) {
                    return Some(cand_canon);
                }
            }
        }
    }
    None
}

fn parse_dts_cached(path: &Path, cache: &OutlineCache) -> Option<Arc<ParsedFile>> {
    if let Some(parsed) = cache.get_or_parse(path) {
        return Some(parsed);
    }
    let meta = fs::metadata(path).ok()?;
    let len = meta.len() as usize;
    if len == 0 || len > MAX_PARSED_FILE_BYTES {
        return None;
    }
    let mtime = meta.modified().ok()?;
    let content = fs::read_to_string(path).ok()?;
    cache.get_or_parse_source(path, mtime, Arc::new(content))
}

#[derive(Debug, Clone)]
struct DtsDeclItem {
    kind: &'static str,
    start_line: u32,
    end_line: u32,
    doc: Option<String>,
    signature: String,
}

struct ParsedDtsModule {
    /// Top-level declarations keyed by local declaration name (supports overloads / merged decls).
    declarations: HashMap<String, Vec<DtsDeclItem>>,
    /// Ordered export names for package overview cards.
    export_order: Vec<String>,
    /// Local export aliases (`export { foo$1 as foo, bar }` -> `exported -> local`).
    local_exports: HashMap<String, String>,
    /// Re-exports to chase (`export { ... } from`, `export * from`, `export * as ns from`).
    re_exports: Vec<AstReExport>,
}

fn extract_jsdoc_one_liner(node: tree_sitter::Node, content: &str) -> Option<String> {
    let bytes = content.as_bytes();
    // Walk backwards from `node` to immediately preceding comment sibling (skipping blank lines).
    let mut prev = node.prev_sibling();
    while let Some(p) = prev {
        if p.kind() == "comment" {
            let gap_lines = node.start_position().row.saturating_sub(p.end_position().row);
            if gap_lines > 2 {
                return None;
            }
            let raw = p.utf8_text(bytes).ok()?.trim();
            if !raw.starts_with("/**") {
                return None;
            }
            let inner = raw
                .trim_start_matches("/**")
                .trim_end_matches("*/");
            for raw_line in inner.lines() {
                let line = raw_line.trim().trim_start_matches('*').trim();
                if line.is_empty() || line.starts_with('@') || line.starts_with("```") {
                    continue;
                }
                let collapsed: String = line.split_whitespace().collect::<Vec<_>>().join(" ");
                if !collapsed.is_empty() {
                    if collapsed.len() > 118 {
                        let mut end = 115;
                        while !collapsed.is_char_boundary(end) && end > 0 {
                            end -= 1;
                        }
                        return Some(format!("{}...", &collapsed[..end]));
                    }
                    return Some(collapsed);
                }
            }
            return None;
        }
        if !p.is_named() {
            prev = p.prev_sibling();
            continue;
        }
        break;
    }
    None
}

fn compact_dts_signature(raw: &str, kind: &str) -> String {
    let trimmed = raw.trim();
    // Strip embedded JSDoc block comments inside interface/class bodies so API cards stay compact.
    let mut clean_lines: Vec<String> = Vec::new();
    let mut in_block_comment = false;
    for line in trimmed.lines() {
        let t = line.trim();
        if in_block_comment {
            if t.contains("*/") {
                in_block_comment = false;
            }
            continue;
        }
        if t.starts_with("/*") {
            if !t.contains("*/") {
                in_block_comment = true;
            }
            continue;
        }
        if t.is_empty() || t.starts_with("//") {
            continue;
        }
        clean_lines.push(line.trim_end().to_string());
    }
    if clean_lines.is_empty() {
        return String::new();
    }
    match kind {
        "function" | "const" => {
            if clean_lines.len() <= 4 {
                clean_lines.join("\n")
            } else {
                let mut out = clean_lines[..3].join("\n");
                out.push_str(&format!("\n  // ... (+{} lines)", clean_lines.len() - 3));
                out
            }
        }
        "interface" | "class" | "enum" | "namespace" => {
            if clean_lines.len() <= 8 {
                clean_lines.join("\n")
            } else {
                let mut out = Vec::with_capacity(8);
                out.push(clean_lines[0].clone());
                for l in clean_lines.iter().skip(1).take(5) {
                    out.push(l.clone());
                }
                let omitted = clean_lines.len().saturating_sub(7);
                out.push(format!("  // ... (+{omitted} more lines)"));
                if let Some(last) = clean_lines.last() {
                    if last.trim() == "}" || last.trim() == "};" {
                        out.push(last.clone());
                    } else {
                        out.push("}".into());
                    }
                }
                out.join("\n")
            }
        }
        _ => {
            if clean_lines.len() <= 6 {
                clean_lines.join("\n")
            } else {
                let mut out = clean_lines[..5].join("\n");
                out.push_str(&format!("\n  // ... (+{} lines)", clean_lines.len() - 5));
                out
            }
        }
    }
}

fn record_dts_decl_node(
    outer_node: tree_sitter::Node,
    decl_node: tree_sitter::Node,
    content: &str,
    is_exported: bool,
    declarations: &mut HashMap<String, Vec<DtsDeclItem>>,
    export_order: &mut Vec<String>,
) {
    let bytes = content.as_bytes();
    if decl_node.kind() == "ambient_declaration" {
        let mut c = decl_node.walk();
        for ch in decl_node.named_children(&mut c) {
            record_dts_decl_node(outer_node, ch, content, is_exported, declarations, export_order);
        }
        return;
    }
    let start_line = outer_node.start_position().row as u32 + 1;
    let end_line = outer_node.end_position().row as u32 + 1;
    let doc = extract_jsdoc_one_liner(outer_node, content);
    let raw_text = outer_node.utf8_text(bytes).unwrap_or("");

    let push_item = |name: String,
                     kind: &'static str,
                     declarations: &mut HashMap<String, Vec<DtsDeclItem>>,
                     export_order: &mut Vec<String>| {
        if name.is_empty() {
            return;
        }
        let sig = compact_dts_signature(raw_text, kind);
        if sig.is_empty() {
            return;
        }
        if is_exported && !export_order.iter().any(|x| x == &name) {
            export_order.push(name.clone());
        }
        declarations.entry(name.clone()).or_default().push(DtsDeclItem {
            kind,
            start_line,
            end_line,
            doc: doc.clone(),
            signature: sig,
        });
    };

    match decl_node.kind() {
        "function_signature" | "function_declaration" | "generator_function_declaration" => {
            if let Some(name) = decl_node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                push_item(name.trim().to_string(), "function", declarations, export_order);
            }
        }
        "interface_declaration" => {
            if let Some(name) = decl_node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                push_item(name.trim().to_string(), "interface", declarations, export_order);
            }
        }
        "type_alias_declaration" => {
            if let Some(name) = decl_node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                push_item(name.trim().to_string(), "type", declarations, export_order);
            }
        }
        "class_declaration" | "abstract_class_declaration" => {
            if let Some(name) = decl_node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                push_item(name.trim().to_string(), "class", declarations, export_order);
            }
        }
        "enum_declaration" => {
            if let Some(name) = decl_node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                push_item(name.trim().to_string(), "enum", declarations, export_order);
            }
        }
        "module" | "internal_module" => {
            if let Some(name) = decl_node
                .child_by_field_name("name")
                .and_then(|n| n.utf8_text(bytes).ok())
            {
                let clean = unquote_string(name.trim());
                let final_name = if clean.is_empty() {
                    name.trim().to_string()
                } else {
                    clean
                };
                push_item(final_name, "namespace", declarations, export_order);
            }
        }
        "lexical_declaration" | "variable_declaration" => {
            let mut c = decl_node.walk();
            for ch in decl_node.named_children(&mut c) {
                if ch.kind() == "variable_declarator" {
                    if let Some(name_node) = ch.child_by_field_name("name") {
                        if name_node.kind() == "identifier" {
                            if let Ok(name) = name_node.utf8_text(bytes) {
                                push_item(name.trim().to_string(), "const", declarations, export_order);
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn analyze_dts_module(path: &Path, cache: &OutlineCache) -> Option<ParsedDtsModule> {
    let parsed = parse_dts_cached(path, cache)?;
    let content = parsed.content.as_str();
    let bytes = content.as_bytes();
    let root = parsed.tree.root_node();

    let mut declarations: HashMap<String, Vec<DtsDeclItem>> = HashMap::new();
    let mut export_order: Vec<String> = Vec::new();
    let mut local_exports: HashMap<String, String> = HashMap::new();
    let mut re_exports: Vec<AstReExport> = Vec::new();

    let mut cursor = root.walk();
    for child in root.children(&mut cursor) {
        match child.kind() {
            "export_statement" => {
                if let Some(source_node) = child.child_by_field_name("source") {
                    if let Ok(raw_spec) = source_node.utf8_text(bytes) {
                        let specifier = unquote_string(raw_spec);
                        if !specifier.is_empty() {
                            let mut has_clause = false;
                            let mut c2 = child.walk();
                            for sub in child.children(&mut c2) {
                                match sub.kind() {
                                    "export_clause" => {
                                        has_clause = true;
                                        let mut c3 = sub.walk();
                                        for spec in sub.children(&mut c3) {
                                            if spec.kind() != "export_specifier" {
                                                continue;
                                            }
                                            let Some(orig) = spec
                                                .child_by_field_name("name")
                                                .and_then(|n| n.utf8_text(bytes).ok())
                                            else {
                                                continue;
                                            };
                                            let exported = spec
                                                .child_by_field_name("alias")
                                                .and_then(|n| n.utf8_text(bytes).ok())
                                                .unwrap_or(orig);
                                            re_exports.push(AstReExport {
                                                specifier: specifier.clone(),
                                                kind: ReExportKind::Named {
                                                    exported: exported.trim().into(),
                                                    original: orig.trim().into(),
                                                },
                                            });
                                        }
                                    }
                                    "namespace_export" => {
                                        has_clause = true;
                                        let mut c3 = sub.walk();
                                        let alias = sub
                                            .children(&mut c3)
                                            .find(|n| n.kind() == "identifier")
                                            .and_then(|n| n.utf8_text(bytes).ok());
                                        if let Some(alias) = alias {
                                            re_exports.push(AstReExport {
                                                specifier: specifier.clone(),
                                                kind: ReExportKind::Namespace {
                                                    exported: alias.trim().into(),
                                                },
                                            });
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            if !has_clause {
                                re_exports.push(AstReExport {
                                    specifier,
                                    kind: ReExportKind::Star,
                                });
                            }
                        }
                    }
                } else {
                    // Local export declaration OR Rollup/tsdown `export { Foo$1 as Foo, bar };`
                    let stmt_text = child.utf8_text(bytes).unwrap_or("");
                    if stmt_text.trim_start().starts_with("export default") {
                        let mut c2 = child.walk();
                        for sub in child.named_children(&mut c2) {
                            if sub.kind() == "identifier" {
                                if let Ok(local_id) = sub.utf8_text(bytes) {
                                    local_exports.insert("default".into(), local_id.trim().into());
                                    if !export_order.iter().any(|x| x == "default") {
                                        export_order.push("default".into());
                                    }
                                }
                            } else {
                                record_dts_decl_node(
                                    child,
                                    sub,
                                    content,
                                    true,
                                    &mut declarations,
                                    &mut export_order,
                                );
                            }
                        }
                    }
                    if let Some(decl) = child.child_by_field_name("declaration") {
                        record_dts_decl_node(
                            child,
                            decl,
                            content,
                            true,
                            &mut declarations,
                            &mut export_order,
                        );
                    } else {
                        let mut c2 = child.walk();
                        for sub in child.children(&mut c2) {
                            if sub.kind() == "export_clause" {
                                let mut c3 = sub.walk();
                                for spec in sub.children(&mut c3) {
                                    if spec.kind() != "export_specifier" {
                                        continue;
                                    }
                                    let Some(orig) = spec
                                        .child_by_field_name("name")
                                        .and_then(|n| n.utf8_text(bytes).ok())
                                    else {
                                        continue;
                                    };
                                    let exported = spec
                                        .child_by_field_name("alias")
                                        .and_then(|n| n.utf8_text(bytes).ok())
                                        .unwrap_or(orig);
                                    let exp_str = exported.trim().to_string();
                                    let orig_str = orig.trim().to_string();
                                    if !exp_str.is_empty() && !orig_str.is_empty() {
                                        local_exports.insert(exp_str.clone(), orig_str);
                                        if !export_order.iter().any(|x| x == &exp_str) {
                                            export_order.push(exp_str);
                                        }
                                    }
                                }
                            } else if sub.is_named() {
                                record_dts_decl_node(
                                    child,
                                    sub,
                                    content,
                                    true,
                                    &mut declarations,
                                    &mut export_order,
                                );
                            }
                        }
                    }
                }
            }
            _ => {
                record_dts_decl_node(
                    child,
                    child,
                    content,
                    false,
                    &mut declarations,
                    &mut export_order,
                );
            }
        }
    }

    Some(ParsedDtsModule {
        declarations,
        export_order,
        local_exports,
        re_exports,
    })
}

fn chase_dts_symbol(
    dts_resolver: &Resolver,
    target_path: &Path,
    symbol_name: &str,
    cache: &OutlineCache,
    mod_cache: &mut HashMap<PathBuf, Option<ParsedDtsModule>>,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
) -> Option<(PathBuf, Vec<DtsDeclItem>, usize)> {
    let parsed_opt = mod_cache
        .entry(target_path.to_path_buf())
        .or_insert_with(|| analyze_dts_module(target_path, cache));
    let parsed = parsed_opt.as_ref()?;

    // 1. Check Rollup/tsdown local export alias (`export { useQueryState$1 as useQueryState }`)
    if let Some(local_name) = parsed.local_exports.get(symbol_name) {
        if let Some(items) = parsed.declarations.get(local_name) {
            return Some((target_path.to_path_buf(), items.clone(), depth));
        }
    }
    // 2. Direct declaration in this module
    if let Some(items) = parsed.declarations.get(symbol_name) {
        return Some((target_path.to_path_buf(), items.clone(), depth));
    }
    if depth >= MAX_DTS_BARREL_HOPS {
        return None;
    }

    let re_exports = parsed.re_exports.clone();
    // Pass 1: explicit named or namespace re-exports
    for re_exp in &re_exports {
        match &re_exp.kind {
            ReExportKind::Named { exported, original } if exported == symbol_name => {
                if let Some(next_path) =
                    resolve_dts_relative_hop(dts_resolver, target_path, &re_exp.specifier)
                {
                    if visited.insert(next_path.clone()) {
                        if let Some(hit) = chase_dts_symbol(
                            dts_resolver,
                            &next_path,
                            original,
                            cache,
                            mod_cache,
                            visited,
                            depth + 1,
                        ) {
                            return Some(hit);
                        }
                    }
                }
            }
            ReExportKind::Namespace { exported } if exported == symbol_name => {
                if let Some(next_path) =
                    resolve_dts_relative_hop(dts_resolver, target_path, &re_exp.specifier)
                {
                    let stub = DtsDeclItem {
                        kind: "namespace",
                        start_line: 1,
                        end_line: 1,
                        doc: None,
                        signature: format!(
                            "export * as {exported} from '{}';",
                            re_exp.specifier
                        ),
                    };
                    return Some((next_path, vec![stub], depth + 1));
                }
            }
            _ => {}
        }
    }

    // Pass 2: wildcard `export * from "./sub"`
    for re_exp in &re_exports {
        if !matches!(re_exp.kind, ReExportKind::Star) {
            continue;
        }
        if let Some(next_path) =
            resolve_dts_relative_hop(dts_resolver, target_path, &re_exp.specifier)
        {
            if visited.insert(next_path.clone()) {
                if let Some(hit) = chase_dts_symbol(
                    dts_resolver,
                    &next_path,
                    symbol_name,
                    cache,
                    mod_cache,
                    visited,
                    depth + 1,
                ) {
                    return Some(hit);
                }
            }
        }
    }

    None
}

fn build_api_symbol_from_decls(
    requested_name: &str,
    def_path: &Path,
    decls: &[DtsDeclItem],
    hops: usize,
    canonical_root: &Path,
) -> PackageApiSymbol {
    let first = &decls[0];
    let doc = decls.iter().find_map(|d| d.doc.clone());
    let start_line = decls.iter().map(|d| d.start_line).min().unwrap_or(1);
    let end_line = decls.iter().map(|d| d.end_line).max().unwrap_or(start_line);
    let max_overloads = 3usize;
    let mut sig_parts: Vec<String> = decls
        .iter()
        .take(max_overloads)
        .map(|d| d.signature.clone())
        .collect();
    if decls.len() > max_overloads {
        sig_parts.push(format!(
            "// (+{} more overload(s))",
            decls.len() - max_overloads
        ));
    }
    PackageApiSymbol {
        name: requested_name.to_string(),
        kind: first.kind.to_string(),
        defined_in: display_dts_path(def_path, canonical_root),
        start_line,
        end_line,
        hops,
        doc,
        signature: sig_parts.join("\n"),
    }
}

/// Display a resolved `.d.ts` path cleanly relative to `canonical_root` or starting at
/// `node_modules/...` when `node_modules` is symlinked outside a worktree root.
fn display_dts_path(path: &Path, canonical_root: &Path) -> String {
    if let Ok(rel) = path.strip_prefix(canonical_root) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    let norm = path.to_string_lossy().replace('\\', "/");
    if let Some(idx) = norm.rfind("/node_modules/") {
        return norm[idx + 1..].to_string();
    }
    norm
}

impl ModuleResolver {
    /// Resolve an external `node_modules` package (or `@scope/pkg/subpath`) `.d.ts` declaration
    /// entry, chase up to 3 barrel re-export hops via `OutlineCache`, and return a compact
    /// (`<= max_lines`, default `<= 60`) exported signature + 1-line JSDoc API card.
    pub(crate) fn resolve_package_api(
        &self,
        specifier: &str,
        requested_symbols: &[String],
        from_file: Option<&Path>,
        project_root: &Path,
        cache: &OutlineCache,
        max_lines: usize,
    ) -> Result<PackageApiCard, String> {
        let started = Instant::now();
        let canonical_root = project_root
            .canonicalize()
            .unwrap_or_else(|_| normalize_path(project_root));
        let from_dir = match from_file {
            Some(p) if p.is_file() => p.parent().unwrap_or(&canonical_root).to_path_buf(),
            Some(p) if p.is_dir() => p.to_path_buf(),
            Some(p) => p.parent().unwrap_or(&canonical_root).to_path_buf(),
            None => canonical_root.clone(),
        };
        let dts_resolver = self.get_dts(&canonical_root);

        let Some((entry_dts, pkg_name, pkg_version)) =
            resolve_external_dts_entry(&dts_resolver, &from_dir, specifier)
        else {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            return Ok(PackageApiCard {
                ok: false,
                package: specifier.to_string(),
                version: None,
                entry_dts: None,
                resolved_symbols: Vec::new(),
                missing_symbols: requested_symbols.to_vec(),
                card: format!(
                    "[pkg: {specifier}] No .d.ts declaration found in node_modules."
                ),
                line_count: 1,
                elapsed_ms,
                reason: Some("declaration_not_found".into()),
            });
        };

        let mut mod_cache: HashMap<PathBuf, Option<ParsedDtsModule>> = HashMap::new();
        let mut resolved_symbols: Vec<PackageApiSymbol> = Vec::new();
        let mut missing_symbols: Vec<String> = Vec::new();

        if !requested_symbols.is_empty() {
            for sym in requested_symbols {
                let mut visited = HashSet::new();
                visited.insert(entry_dts.clone());
                if let Some((def_path, decls, hops)) = chase_dts_symbol(
                    &dts_resolver,
                    &entry_dts,
                    sym,
                    cache,
                    &mut mod_cache,
                    &mut visited,
                    0,
                ) {
                    resolved_symbols.push(build_api_symbol_from_decls(
                        sym,
                        &def_path,
                        &decls,
                        hops,
                        &canonical_root,
                    ));
                } else {
                    missing_symbols.push(sym.clone());
                }
            }
        } else {
            // Overview mode: pick top exported symbols from entry .d.ts (chasing 1 barrel hop if barrel-only).
            let mut overview_names: Vec<String> = Vec::new();
            if let Some(entry_mod) = mod_cache
                .entry(entry_dts.clone())
                .or_insert_with(|| analyze_dts_module(&entry_dts, cache))
                .as_ref()
            {
                for name in &entry_mod.export_order {
                    if !overview_names.iter().any(|x| x == name) {
                        overview_names.push(name.clone());
                    }
                    if overview_names.len() >= 12 {
                        break;
                    }
                }
                if overview_names.len() < 12 {
                    for re_exp in &entry_mod.re_exports {
                        match &re_exp.kind {
                            ReExportKind::Named { exported, .. }
                            | ReExportKind::Namespace { exported } => {
                                if !overview_names.iter().any(|x| x == exported) {
                                    overview_names.push(exported.clone());
                                }
                            }
                            ReExportKind::Star => {}
                        }
                        if overview_names.len() >= 12 {
                            break;
                        }
                    }
                }
            }
            for sym in &overview_names {
                let mut visited = HashSet::new();
                visited.insert(entry_dts.clone());
                if let Some((def_path, decls, hops)) = chase_dts_symbol(
                    &dts_resolver,
                    &entry_dts,
                    sym,
                    cache,
                    &mut mod_cache,
                    &mut visited,
                    0,
                ) {
                    resolved_symbols.push(build_api_symbol_from_decls(
                        sym,
                        &def_path,
                        &decls,
                        hops,
                        &canonical_root,
                    ));
                }
            }
        }

        let entry_rel = display_dts_path(&entry_dts, &canonical_root);
        let label = match (&pkg_name, &pkg_version) {
            (Some(n), Some(v)) if n == specifier || specifier.starts_with(&format!("{n}/")) => {
                format!("{specifier}@{v}")
            }
            (_, Some(v)) => format!("{specifier}@{v}"),
            _ => specifier.to_string(),
        };

        let mut lines: Vec<String> = vec![format!("[pkg: {label} | {entry_rel}]")];
        for sym in &resolved_symbols {
            let sig_lines: Vec<&str> = sym.signature.lines().collect();
            let remaining = max_lines.saturating_sub(lines.len());
            // Never leave an orphaned single-line opening brace (`export declare class Foo {`) at the cap.
            if remaining == 0 || (sig_lines.len() > 1 && remaining < 2) {
                break;
            }
            if let Some(ref doc) = sym.doc {
                let doc_min_after = if sig_lines.len() > 1 { 2 } else { 1 };
                if lines.len() + 1 + doc_min_after <= max_lines {
                    lines.push(format!("// {doc}"));
                }
            }
            let left = max_lines.saturating_sub(lines.len());
            if sig_lines.len() <= left {
                for sig_line in sig_lines {
                    lines.push(sig_line.to_string());
                }
            } else if left >= 2 {
                for sig_line in sig_lines.iter().take(left - 1) {
                    lines.push((*sig_line).to_string());
                }
                let closed = sig_lines.last().is_some_and(|l| l.trim() == "}" || l.trim() == "};");
                lines.push(if closed {
                    "  // ... (truncated) }".into()
                } else {
                    "  // ... (truncated)".into()
                });
                break;
            } else {
                break;
            }
        }
        if !missing_symbols.is_empty() && lines.len() < max_lines {
            lines.push(format!(
                "// not found in .d.ts: {}",
                missing_symbols.join(", ")
            ));
        }
        if lines.len() > max_lines {
            lines.truncate(max_lines);
        }
        let line_count = lines.len();
        let card = lines.join("\n");
        let elapsed_ms = started.elapsed().as_millis() as u64;

        Ok(PackageApiCard {
            ok: !resolved_symbols.is_empty(),
            package: specifier.to_string(),
            version: pkg_version,
            entry_dts: Some(entry_rel),
            resolved_symbols,
            missing_symbols,
            card,
            line_count,
            elapsed_ms,
            reason: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn resolves_tsconfig_paths_extends_and_3_hop_barrel_with_cycle_guard() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();

        fs::create_dir_all(root.join("packages/core/src/deep")).unwrap();
        fs::create_dir_all(root.join("apps/web/src")).unwrap();
        fs::create_dir_all(root.join("node_modules/@scope")).unwrap();

        // Base tsconfig with path alias + child extending it
        fs::write(
            root.join("tsconfig.base.json"),
            r#"{"compilerOptions":{"baseUrl":".","paths":{"@core/*":["packages/core/src/*"]}}}"#,
        )
        .unwrap();
        fs::write(
            root.join("apps/web/tsconfig.json"),
            r#"{"extends":"../../tsconfig.base.json"}"#,
        )
        .unwrap();

        // Workspace package with package.json exports and symlink under node_modules/@scope/core
        fs::write(
            root.join("packages/core/package.json"),
            r#"{"name":"@scope/core","exports":{".":{"typescript":"./src/index.ts","default":"./dist/index.js"}}}"#,
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            root.join("packages/core"),
            root.join("node_modules/@scope/core"),
        )
        .unwrap();

        // Real external package under node_modules
        fs::create_dir_all(root.join("node_modules/ext-lib")).unwrap();
        fs::write(
            root.join("node_modules/ext-lib/package.json"),
            r#"{"name":"ext-lib","main":"index.js"}"#,
        )
        .unwrap();
        fs::write(
            root.join("node_modules/ext-lib/index.js"),
            "module.exports = {};\n",
        )
        .unwrap();

        // 3-hop barrel chain with a cycle back to index.ts!
        fs::write(
            root.join("packages/core/src/index.ts"),
            "export * from './mid1.js';\n",
        )
        .unwrap();
        fs::write(
            root.join("packages/core/src/mid1.ts"),
            "export * from './index.js';\nexport { Widget as PublicWidget } from './mid2.js';\n",
        )
        .unwrap();
        fs::write(
            root.join("packages/core/src/mid2.ts"),
            "export { Widget } from './deep/widget.js';\n",
        )
        .unwrap();
        fs::write(
            root.join("packages/core/src/deep/widget.ts"),
            "export interface Widget {\n  id: string;\n}\n",
        )
        .unwrap();

        let consumer = root.join("apps/web/src/app.ts");
        fs::write(
            &consumer,
            "import type { PublicWidget } from '@scope/core';\nimport { Widget } from '@core/index';\nimport ext from 'ext-lib';\n",
        )
        .unwrap();

        let resolver = ModuleResolver::new(&root);
        let imports = resolver
            .resolve_file_imports(&consumer, &root, false)
            .expect("resolve imports");
        assert_eq!(imports.len(), 3);

        // 1. @scope/core workspace symlink -> chased 3 hops to packages/core/src/deep/widget.ts
        let pkg_imp = &imports[0];
        assert_eq!(pkg_imp.specifier, "@scope/core");
        assert_eq!(pkg_imp.kind, "workspace");
        assert_eq!(
            pkg_imp.resolved_path.as_deref(),
            Some("packages/core/src/deep/widget.ts")
        );
        assert_eq!(pkg_imp.barrel_hops, 3);
        assert_eq!(pkg_imp.symbols[0].name, "PublicWidget");
        assert_eq!(pkg_imp.symbols[0].start_line, Some(1));

        // 2. @core/index via tsconfig extends + paths -> chased to deep/widget.ts
        let alias_imp = &imports[1];
        assert_eq!(alias_imp.specifier, "@core/index");
        assert_eq!(alias_imp.kind, "workspace");

        // 3. ext-lib -> external_package
        let ext_imp = &imports[2];
        assert_eq!(ext_imp.specifier, "ext-lib");
        assert_eq!(ext_imp.kind, "external_package");
    }

    #[test]
    fn probes_dist_output_back_to_src_typescript_source() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("packages/ui/dist")).unwrap();
        fs::create_dir_all(root.join("packages/ui/src")).unwrap();
        fs::create_dir_all(root.join("apps/web/src")).unwrap();
        fs::create_dir_all(root.join("node_modules/@ws")).unwrap();

        fs::write(
            root.join("packages/ui/package.json"),
            r#"{"name":"@ws/ui","main":"./dist/button.js","types":"./dist/button.d.ts"}"#,
        )
        .unwrap();
        fs::write(
            root.join("packages/ui/dist/button.js"),
            "export const Button = () => null;\n",
        )
        .unwrap();
        fs::write(
            root.join("packages/ui/dist/button.d.ts"),
            "export declare const Button: () => null;\n",
        )
        .unwrap();
        fs::write(
            root.join("packages/ui/src/button.tsx"),
            "export const Button = () => <button />;\n",
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            root.join("packages/ui"),
            root.join("node_modules/@ws/ui"),
        )
        .unwrap();

        let consumer = root.join("apps/web/src/page.tsx");
        fs::write(&consumer, "import { Button } from '@ws/ui';\n").unwrap();

        let resolver = ModuleResolver::new(&root);
        let imports = resolver
            .resolve_file_imports(&consumer, &root, false)
            .expect("resolve dist->src");
        assert_eq!(imports.len(), 1);
        assert_eq!(imports[0].kind, "workspace");
        assert_eq!(
            imports[0].resolved_path.as_deref(),
            Some("packages/ui/src/button.tsx")
        );
    }

    #[test]
    fn resolves_go_multi_file_package_symbols_and_same_pkg_siblings() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("internal/storage")).unwrap();
        fs::create_dir_all(root.join("internal/server/evaluation")).unwrap();

        fs::write(root.join("go.mod"), "module go.flipt.io/flipt\n\ngo 1.22\n").unwrap();
        // Alphabetically BEFORE storage.go!
        fs::write(
            root.join("internal/storage/list.go"),
            "package storage\n\nfunc ListFlags() []string { return nil }\n",
        )
        .unwrap();
        fs::write(
            root.join("internal/storage/storage.go"),
            "package storage\n\ntype Store interface {\n\tGetFlag(key string) string\n}\n",
        )
        .unwrap();
        fs::write(
            root.join("internal/server/evaluation/helpers.go"),
            "package evaluation\n\nfunc defaultTimeout() int { return 5 }\n",
        )
        .unwrap();
        let srv = root.join("internal/server/evaluation/server.go");
        fs::write(
            &srv,
            r#"package evaluation

import (
	"errors"
	st "go.flipt.io/flipt/internal/storage"
)

type Server struct {
	store st.Store
}

func New(s st.Store) (*Server, error) {
	if s == nil {
		return nil, errors.New("nil store")
	}
	_ = defaultTimeout()
	return &Server{store: s}, nil
}
"#,
        )
        .unwrap();

        let resolver = ModuleResolver::new(&root);
        let imports = resolver.resolve_file_imports(&srv, &root, false).unwrap();

        let std_err = imports.iter().find(|i| i.specifier == "errors").expect("errors builtin");
        assert_eq!(std_err.kind, "builtin");

        let storage_imp = imports
            .iter()
            .find(|i| i.specifier == "go.flipt.io/flipt/internal/storage")
            .expect("storage workspace import");
        assert_eq!(storage_imp.kind, "workspace");
        assert_eq!(
            storage_imp.resolved_path.as_deref(),
            Some("internal/storage/storage.go"),
            "must resolve st.Store to storage.go, NOT alphabetically-first list.go"
        );
        assert!(storage_imp.symbols.iter().any(|s| s.name == "Store" && s.defined_in == "internal/storage/storage.go"));

        let sib = imports
            .iter()
            .find(|i| i.resolved_path.as_deref() == Some("internal/server/evaluation/helpers.go"))
            .expect("same-package sibling helpers.go");
        assert!(sib.symbols.iter().any(|s| s.name == "defaultTimeout"));
    }

    #[test]
    fn resolves_rust_workspace_cargo_toml_and_grouped_use() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("crates/core-lib/src")).unwrap();
        fs::create_dir_all(root.join("crates/app/src/util")).unwrap();

        fs::write(
            root.join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/*\"]\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/core-lib/Cargo.toml"),
            "[package]\nname = \"core-lib\"\nversion = \"0.1.0\"\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/core-lib/src/lib.rs"),
            "pub mod engine;\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/core-lib/src/engine.rs"),
            "pub struct Runner;\npub fn boot() {}\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/app/Cargo.toml"),
            "[package]\nname = \"app\"\nversion = \"0.1.0\"\n",
        )
        .unwrap();
        fs::write(
            root.join("crates/app/src/util/mod.rs"),
            "pub fn helper() {}\n",
        )
        .unwrap();
        let main_rs = root.join("crates/app/src/main.rs");
        fs::write(
            &main_rs,
            "mod util;\nuse core_lib::engine::{Runner, boot as start_engine};\nuse crate::util::helper;\nuse std::collections::HashMap;\n",
        )
        .unwrap();

        let resolver = ModuleResolver::new(&root);
        let imports = resolver.resolve_file_imports(&main_rs, &root, false).unwrap();

        let eng = imports
            .iter()
            .find(|i| i.resolved_path.as_deref() == Some("crates/core-lib/src/engine.rs"))
            .unwrap_or_else(|| panic!("workspace crate core_lib::engine not found in: {imports:#?}"));
        assert!(eng.symbols.iter().any(|s| s.name == "Runner" && s.start_line == Some(1)));
        assert!(eng.symbols.iter().any(|s| s.name == "boot" && s.local_name == "start_engine"));
        assert!(imports.iter().any(|i| i.resolved_path.as_deref() == Some("crates/app/src/util/mod.rs")));
        assert!(imports.iter().any(|i| i.kind == "builtin" && i.specifier.starts_with("std::")));
    }

    #[test]
    fn resolves_python_pyproject_src_multiline_and_relative_imports() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src/myapp/models")).unwrap();
        fs::write(root.join("pyproject.toml"), "[project]\nname = \"myapp\"\n").unwrap();
        fs::write(root.join("src/myapp/__init__.py"), "").unwrap();
        fs::write(root.join("src/myapp/models/__init__.py"), "").unwrap();
        fs::write(
            root.join("src/myapp/models/user.py"),
            "class User:\n    pass\n\ndef load_user():\n    return User()\n",
        )
        .unwrap();
        fs::write(root.join("src/myapp/helpers.py"), "def fmt():\n    return ''\n").unwrap();
        let svc = root.join("src/myapp/service.py");
        fs::write(
            &svc,
            "from myapp.models.user import (\n    User,\n    load_user as fetch_user,\n)\nfrom .helpers import fmt\n",
        )
        .unwrap();

        let resolver = ModuleResolver::new(&root);
        let imports = resolver.resolve_file_imports(&svc, &root, false).unwrap();
        let user_imp = imports
            .iter()
            .find(|i| i.resolved_path.as_deref() == Some("src/myapp/models/user.py"))
            .expect("src/myapp/models/user.py");
        assert!(user_imp.symbols.iter().any(|s| s.name == "User" && s.start_line == Some(1)));
        assert!(user_imp.symbols.iter().any(|s| s.name == "load_user" && s.local_name == "fetch_user"));
        assert!(imports.iter().any(|i| i.resolved_path.as_deref() == Some("src/myapp/helpers.py")));
    }

    #[test]
    fn resolves_cpp_includes_and_java_source_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("include/engine")).unwrap();
        fs::create_dir_all(root.join("custom_inc")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("include/engine/core.h"), "void init();\n").unwrap();
        fs::write(root.join("custom_inc/ext.hpp"), "struct Ext {};\n").unwrap();
        fs::write(
            root.join("compile_commands.json"),
            format!(
                r#"[{{"directory":"{}","command":"clang++ -Icustom_inc -c src/main.cpp","file":"src/main.cpp"}}]"#,
                root.display()
            ),
        )
        .unwrap();
        let cpp = root.join("src/main.cpp");
        fs::write(
            &cpp,
            "#include <vector>\n#include \"engine/core.h\"\n#include \"ext.hpp\"\n",
        )
        .unwrap();

        let resolver = ModuleResolver::new(&root);
        let cpp_imports = resolver.resolve_file_imports(&cpp, &root, false).unwrap();
        assert!(cpp_imports.iter().any(|i| i.resolved_path.as_deref() == Some("include/engine/core.h")));
        assert!(cpp_imports.iter().any(|i| i.resolved_path.as_deref() == Some("custom_inc/ext.hpp")));
        assert!(cpp_imports.iter().any(|i| i.kind == "builtin" && i.specifier == "vector"));

        // Java source roots
        fs::create_dir_all(root.join("svc/src/main/java/com/acme/api")).unwrap();
        fs::create_dir_all(root.join("svc/src/main/java/com/acme/model")).unwrap();
        fs::write(
            root.join("svc/src/main/java/com/acme/model/Flag.java"),
            "package com.acme.model;\npublic class Flag {}\n",
        )
        .unwrap();
        let handler = root.join("svc/src/main/java/com/acme/api/Handler.java");
        fs::write(
            &handler,
            "package com.acme.api;\nimport com.acme.model.Flag;\nimport java.util.List;\npublic class Handler {}\n",
        )
        .unwrap();
        let java_imports = resolver.resolve_file_imports(&handler, &root, false).unwrap();
        assert!(java_imports.iter().any(|i| i.resolved_path.as_deref() == Some("svc/src/main/java/com/acme/model/Flag.java")));
        assert!(java_imports.iter().any(|i| i.kind == "builtin" && i.specifier == "java.util.List"));
    }

    #[test]
    fn resolves_external_dts_package_api_card_across_3_barrel_hops_and_rollup_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();

        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules/nuqs/dist/hooks")).unwrap();
        fs::create_dir_all(root.join("node_modules/@acme/sdk/dist")).unwrap();

        // 1) Barrel-chained package `nuqs` (3 hops: index.d.ts -> barrel.d.ts -> hooks/useQueryState.d.ts)
        fs::write(
            root.join("node_modules/nuqs/package.json"),
            r#"{"name":"nuqs","version":"2.4.1","exports":{".":{"types":"./dist/index.d.ts","import":"./dist/index.mjs"}}}"#,
        )
        .unwrap();
        fs::write(
            root.join("node_modules/nuqs/dist/index.d.ts"),
            "export * from './barrel';\n",
        )
        .unwrap();
        fs::write(
            root.join("node_modules/nuqs/dist/barrel.d.ts"),
            "export { useQueryState, type Options } from './hooks/useQueryState';\n",
        )
        .unwrap();
        fs::write(
            root.join("node_modules/nuqs/dist/hooks/useQueryState.d.ts"),
            r#"
/**
 * React state hook synchronized with a URL query string key.
 * @param key Query parameter name
 */
export declare function useQueryState(key: string): [string | null, (v: string | null) => Promise<URLSearchParams>];
export declare function useQueryState<T>(key: string, options: Options<T>): [T, (v: T) => Promise<URLSearchParams>];
/** Parser configuration options. */
export interface Options<T> {
  defaultValue?: T;
  shallow?: boolean;
}
"#,
        )
        .unwrap();

        // 2) Scoped subpath package with Rollup mangled local export aliases (`export { foo$1 as foo }`)
        fs::write(
            root.join("node_modules/@acme/sdk/package.json"),
            r#"{"name":"@acme/sdk","version":"1.2.0","exports":{"./client":{"types":"./dist/client.d.mts","import":"./dist/client.mjs"}}}"#,
        )
        .unwrap();
        fs::write(
            root.join("node_modules/@acme/sdk/dist/client.d.mts"),
            r#"
/** Create a configured SDK client instance. */
declare function createClient$1(opts: { apiKey: string }): { fetch: () => Promise<void> };
export { createClient$1 as createClient };
"#,
        )
        .unwrap();

        let app_file = root.join("src/App.tsx");
        fs::write(&app_file, "import { useQueryState } from 'nuqs';\n").unwrap();

        let resolver = ModuleResolver::new(&root);
        let cache = OutlineCache::new();

        let nuqs_card = resolver
            .resolve_package_api(
                "nuqs",
                &["useQueryState".into(), "Options".into()],
                Some(&app_file),
                &root,
                &cache,
                60,
            )
            .unwrap();
        assert!(nuqs_card.ok, "nuqs card should succeed: {:?}", nuqs_card);
        assert_eq!(nuqs_card.version.as_deref(), Some("2.4.1"));
        assert_eq!(nuqs_card.resolved_symbols.len(), 2);
        assert_eq!(nuqs_card.resolved_symbols[0].hops, 2);
        assert!(nuqs_card.resolved_symbols[0]
            .doc
            .as_deref()
            .unwrap_or("")
            .contains("synchronized with a URL query string"));
        assert!(nuqs_card.card.contains("useQueryState"));
        assert!(nuqs_card.line_count <= 60);

        let scoped_card = resolver
            .resolve_package_api(
                "@acme/sdk/client",
                &["createClient".into()],
                Some(&app_file),
                &root,
                &cache,
                60,
            )
            .unwrap();
        assert!(scoped_card.ok, "scoped card should succeed: {:?}", scoped_card);
        assert_eq!(scoped_card.resolved_symbols.len(), 1);
        assert!(scoped_card.card.contains("createClient"));
        assert!(scoped_card.resolved_symbols[0]
            .doc
            .as_deref()
            .unwrap_or("")
            .contains("Create a configured SDK client"));
    }
}
